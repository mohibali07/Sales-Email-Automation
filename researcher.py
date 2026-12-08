"""Website scraper (httpx + BeautifulSoup) and Techmire School Outreach Kit Email 1 drafter."""

from __future__ import annotations

import json
import logging
import re
import ssl
import time
from dataclasses import dataclass, field
from typing import Literal
from urllib.parse import urljoin, urlparse

import httpx
from bs4 import BeautifulSoup
from google import genai
from google.genai import types
from pydantic import BaseModel, Field

from config import Settings
from sheets_client import LeadRow

logger = logging.getLogger(__name__)

PECR_OPT_OUT_LINE = (
    'If you\'d rather not hear from us, just reply "no thanks" and we won\'t email again.'
)

# Exact 3 December A/B/C test subject lines (rotated evenly across leads)
SUBJECT_TEMPLATES: tuple[tuple[str, str], ...] = (
    ("1 - Quick observation", "{school_name}'s website: a quick observation"),
    ("2 - Free website check", "Free website check for {school_name}"),
    ("3 - Admissions page", "Question about {school_name}'s admissions page"),
)

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)

PORTAL_KEYWORDS = [
    "parentpay",
    "parentmail",
    "arbor",
    "sims parent",
    "bromcom",
    "mychildatschool",
    "mcas",
    "classcharts",
    "satchel one",
    "show my homework",
    "edulink",
    "scholarpack",
    "scopay",
    "schoolgateway",
    "school gateway",
    "parent portal",
    "student portal",
    "pupil portal",
    "staff portal",
    "vle",
    "google classroom",
    "seesaw",
    "tapestry",
    "classdojo",
    "parents evening",
]

BASIC_HOST_SIGNALS = [
    "blogs.glowscotland.org.uk",
    "glowscotland.org.uk",
    ".gov.uk",
    "wordpress.com",
    "blogspot.",
    "wixsite.com",
    "weebly.com",
    "sites.google.com",
]

_ADMISSIONS_KEYWORDS = ("admission", "admissions", "enrol", "enrolment", "joining", "apply")
_ACCESSIBILITY_KEYWORDS = (
    "accessibility statement",
    "accessibility-statement",
    "accessibility_statement",
    "site accessibility",
    "web accessibility",
)
_URL_LIKE_RE = re.compile(r"(?:https?://|www\.)\S+|\b[a-z0-9-]+\.(?:co\.uk|org\.uk|sch\.uk|gov\.uk|ac\.uk|com|net|org)\b", re.IGNORECASE)


class SiteObservationDraft(BaseModel):
    """Structured Gemini output grounded strictly in the live website scrape."""

    recommended_offer: Literal["Website", "Gradewise AI", "IMS"] = Field(
        description="The single best-fit Techmire Solutions offer for this school."
    )
    site_observation: str = Field(
        description=(
            "One specific, true observation clause (10-26 words) that completes the sentence: "
            "'I was looking at {School Name}'s website and noticed {site_observation}.' "
            "Must contain NO URLs/domains, NO square brackets, and NO trailing full stop."
        )
    )
    research_summary: str = Field(
        description="1-2 concise sentences summarising website findings for internal tracking."
    )


@dataclass
class ResearchDraft:
    """Final assembled Email 1 draft and metadata ready to write to Sheet1."""

    recommended_offer: str
    research_notes: str
    draft_subject: str
    draft_body: str
    subject_line_used: str = ""


@dataclass
class ScrapeSummary:
    """Normalized summary of a school's live website scrape."""

    raw_url: str
    final_url: str = ""
    reachable: bool = False
    status_code: int | None = None
    response_time_ms: int | None = None
    scheme: str = ""
    http_only: bool = False
    ssl_error: bool = False
    is_basic_or_council_site: bool = False
    has_mobile_viewport: bool | None = None
    has_accessibility_statement: bool | None = None
    accessibility_detail: str = "Unchecked (no reachable site)"
    has_admissions_link: bool = False
    has_pdf_admissions_form: bool = False
    title: str = ""
    meta_description: str = ""
    headings: list[str] = field(default_factory=list)
    detected_portals: list[str] = field(default_factory=list)
    copyright_years: list[str] = field(default_factory=list)
    text_excerpt: str = ""
    error_summary: str = ""

    def to_prompt_block(self) -> str:
        lines = [
            f"- Submitted URL: {self.raw_url or '(Blank)'}",
            f"- Reachable: {'Yes' if self.reachable else 'No'}",
        ]
        if self.final_url:
            lines.append(f"- Final URL: {self.final_url}")
        if self.status_code is not None:
            lines.append(f"- HTTP Status: {self.status_code}")
        if self.response_time_ms is not None:
            speed_note = " (slow)" if self.response_time_ms >= 2500 else ""
            lines.append(f"- Response Time: {self.response_time_ms}ms{speed_note}")
        if self.http_only:
            lines.append("- Protocol Issue: HTTP Only (no working HTTPS)")
        if self.ssl_error:
            lines.append("- SSL Issue: HTTPS certificate/TLS error encountered")
        if self.is_basic_or_council_site:
            lines.append("- Platform Signal: Hosted on a council directory (.gov.uk), Glow blog, or basic free builder")
        if self.has_mobile_viewport is not None:
            lines.append(f"- Mobile Viewport Tag: {'Present' if self.has_mobile_viewport else 'Missing'}")
        lines.append(f"- Accessibility Statement: {self.accessibility_detail}")
        if self.reachable:
            lines.append(
                f"- Admissions Journey Signals: Admissions link={'Found' if self.has_admissions_link else 'Not clearly linked on homepage'}, "
                f"PDF admissions form={'Yes' if self.has_pdf_admissions_form else 'No'}"
            )
        if self.title:
            lines.append(f"- Page Title: {self.title}")
        if self.meta_description:
            lines.append(f"- Meta Description: {self.meta_description}")
        if self.headings:
            lines.append(f"- Key Headings: {' | '.join(self.headings[:8])}")
        if self.detected_portals:
            lines.append(f"- Detected Portals/Systems: {', '.join(self.detected_portals)}")
        else:
            lines.append("- Detected Portals/Systems: None clearly visible on homepage")
        if self.copyright_years:
            lines.append(f"- Footer/Copyright Years Found: {', '.join(self.copyright_years)}")
        if self.error_summary:
            lines.append(f"- Scrape Error/Note: {self.error_summary}")
        if self.text_excerpt:
            lines.append(f"- Homepage Text Excerpt:\n{self.text_excerpt}")
        return "\n".join(lines)


def _normalize_candidate_urls(raw_url: str) -> list[str]:
    cleaned = raw_url.strip()
    if not cleaned or cleaned.lower() in {"n/a", "na", "none", "-", "blank"}:
        return []
    if cleaned.startswith(("http://", "https://")):
        parsed = urlparse(cleaned)
        if parsed.scheme == "https":
            return [cleaned, cleaned.replace("https://", "http://", 1)]
        return [cleaned.replace("http://", "https://", 1), cleaned]
    return [f"https://{cleaned}", f"http://{cleaned}"]


def _is_basic_host(url: str) -> bool:
    lower = url.lower()
    return any(signal in lower for signal in BASIC_HOST_SIGNALS)


def _probe_accessibility_paths(
    final_url: str,
    headers: dict[str, str],
    verify: bool = True,
) -> str | None:
    """Probe common UK school accessibility statement paths when not linked on homepage."""
    parsed = urlparse(final_url)
    if not parsed.scheme or not parsed.netloc:
        return None
    origin = f"{parsed.scheme}://{parsed.netloc}"
    probe_timeout = httpx.Timeout(timeout=4.0, connect=3.0)

    try:
        with httpx.Client(
            timeout=probe_timeout,
            follow_redirects=True,
            headers=headers,
            verify=verify,
        ) as client:
            for path in ("/accessibility-statement", "/accessibility"):
                target = urljoin(origin, path)
                try:
                    resp = client.get(target)
                except httpx.HTTPError:
                    continue
                if 200 <= resp.status_code < 300:
                    text_lower = resp.text[:4000].lower()
                    if "accessibility" in text_lower and "404" not in text_lower and "not found" not in text_lower:
                        return path
    except Exception:
        return None
    return None


def _extract_html_signals(html: str, summary: ScrapeSummary) -> None:
    soup = BeautifulSoup(html, "html.parser")

    if soup.title and soup.title.string:
        summary.title = " ".join(soup.title.string.split())[:200]

    meta_desc = soup.find("meta", attrs={"name": re.compile(r"^description$", re.I)})
    if meta_desc and meta_desc.get("content"):
        summary.meta_description = " ".join(str(meta_desc["content"]).split())[:300]

    viewport = soup.find("meta", attrs={"name": re.compile(r"^viewport$", re.I)})
    summary.has_mobile_viewport = viewport is not None

    headings: list[str] = []
    for tag in soup.find_all(["h1", "h2"]):
        text = " ".join(tag.get_text(" ", strip=True).split())
        if text and len(text) <= 140 and text not in headings:
            headings.append(text)
        if len(headings) >= 10:
            break
    summary.headings = headings

    # Inspect links for accessibility statements, admissions/PDF forms, and portals
    link_blob_parts: list[str] = []
    found_accessibility_link = False
    for a in soup.find_all("a", href=True):
        link_text = " ".join(a.get_text(" ", strip=True).split())
        href = str(a["href"]).strip()
        combined = f"{link_text} {href}".lower()
        link_blob_parts.append(link_text)
        link_blob_parts.append(href)

        if any(kw in combined for kw in _ACCESSIBILITY_KEYWORDS) or (
            "accessibility" in link_text.lower() and not href.startswith("#")
        ):
            found_accessibility_link = True

        if any(kw in combined for kw in _ADMISSIONS_KEYWORDS):
            summary.has_admissions_link = True
            if ".pdf" in href.lower() or "pdf" in link_text.lower():
                summary.has_pdf_admissions_form = True

    raw_page_text = soup.get_text(" ", strip=True)
    full_signal_text = (" ".join(link_blob_parts) + " " + raw_page_text).lower()

    if found_accessibility_link or "accessibility statement" in full_signal_text:
        summary.has_accessibility_statement = True
        summary.accessibility_detail = "Found (linked on homepage)"
    else:
        summary.has_accessibility_statement = False
        summary.accessibility_detail = "Missing (not linked on homepage)"

    detected = [kw for kw in PORTAL_KEYWORDS if kw in full_signal_text]
    summary.detected_portals = sorted(set(detected))

    years = re.findall(r"(?:©|copyright)\s*(?:20\d{2}\s*[-–]\s*)?(20\d{2})", full_signal_text, re.I)
    if years:
        summary.copyright_years = sorted(set(years))

    for noisy in soup(["script", "style", "noscript", "svg", "iframe", "canvas"]):
        noisy.decompose()

    visible_text = " ".join(soup.get_text(" ", strip=True).split())
    summary.text_excerpt = visible_text[:2500]


def scrape_website(raw_url: str, timeout: int = 10) -> ScrapeSummary:
    """Scrape a school website with graceful HTTP, redirect, timeout, SSL, and accessibility checks."""
    summary = ScrapeSummary(raw_url=raw_url.strip())
    candidates = _normalize_candidate_urls(raw_url)
    if not candidates:
        summary.error_summary = "No website URL provided."
        summary.accessibility_detail = "Unchecked (no website URL)"
        return summary

    if _is_basic_host(raw_url):
        summary.is_basic_or_council_site = True

    timeout_cfg = httpx.Timeout(timeout=float(timeout), connect=float(timeout))
    headers = {
        "User-Agent": USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-GB,en;q=0.9",
    }

    errors: list[str] = []
    response: httpx.Response | None = None
    used_verify = True

    for candidate in candidates:
        started = time.perf_counter()
        try:
            with httpx.Client(
                timeout=timeout_cfg,
                follow_redirects=True,
                headers=headers,
                verify=True,
            ) as client:
                resp = client.get(candidate)
                summary.response_time_ms = int((time.perf_counter() - started) * 1000)
                response = resp
                used_verify = True
                break
        except (ssl.SSLError, httpx.ConnectError) as exc:
            msg = str(exc)
            if "ssl" in msg.lower() or "certificate" in msg.lower() or isinstance(exc, ssl.SSLError):
                summary.ssl_error = True
                errors.append(f"SSL error on {candidate}: {msg[:120]}")
                if candidate.startswith("https://"):
                    try:
                        t2 = time.perf_counter()
                        with httpx.Client(
                            timeout=timeout_cfg,
                            follow_redirects=True,
                            headers=headers,
                            verify=False,
                        ) as insecure_client:
                            response = insecure_client.get(candidate)
                            summary.response_time_ms = int((time.perf_counter() - t2) * 1000)
                            used_verify = False
                            break
                    except httpx.HTTPError as inner_exc:
                        errors.append(f"Fallback insecure fetch failed: {str(inner_exc)[:120]}")
            else:
                errors.append(f"Connection error on {candidate}: {msg[:120]}")
        except httpx.TimeoutException:
            errors.append(f"Timeout ({timeout}s) on {candidate}")
        except httpx.TooManyRedirects:
            errors.append(f"Too many redirects on {candidate}")
        except httpx.HTTPError as exc:
            errors.append(f"HTTP error on {candidate}: {str(exc)[:120]}")

    if response is None:
        summary.reachable = False
        summary.error_summary = "; ".join(errors) or "Website unreachable."
        summary.accessibility_detail = "Unchecked (site unreachable)"
        return summary

    final_url = str(response.url)
    summary.final_url = final_url
    summary.status_code = response.status_code
    summary.scheme = urlparse(final_url).scheme.lower()
    summary.http_only = summary.scheme == "http"
    if _is_basic_host(final_url):
        summary.is_basic_or_council_site = True

    if 200 <= response.status_code < 400:
        summary.reachable = True
        content_type = response.headers.get("content-type", "").lower()
        if "html" in content_type or not content_type:
            _extract_html_signals(response.text, summary)
            if summary.has_accessibility_statement is False and not summary.is_basic_or_council_site:
                probed_path = _probe_accessibility_paths(final_url, headers=headers, verify=used_verify)
                if probed_path:
                    summary.has_accessibility_statement = True
                    summary.accessibility_detail = f"Found ({probed_path})"
                else:
                    summary.accessibility_detail = "Missing (not found on homepage or /accessibility-statement)"
        else:
            summary.error_summary = f"Non-HTML response ({content_type})"
            summary.accessibility_detail = "Unchecked (non-HTML page)"
    else:
        summary.reachable = False
        summary.error_summary = f"Returned HTTP {response.status_code}"
        summary.accessibility_detail = f"Unchecked (HTTP {response.status_code})"

    if errors and not summary.error_summary:
        summary.error_summary = "; ".join(errors)

    return summary


# ---------------------------------------------------------------------------
# Playbook Subject Rotation & Email 1 Assembly
# ---------------------------------------------------------------------------
def select_subject_variant(row_number: int, school_name: str) -> tuple[str, str]:
    """Rotate evenly across the 3 December A/B/C subject templates by sheet row."""
    idx = (max(row_number, 2) - 2) % len(SUBJECT_TEMPLATES)
    template_label, template = SUBJECT_TEMPLATES[idx]
    clean_school = school_name.strip().replace("[", "").replace("]", "")
    return template_label, template.format(school_name=clean_school)


def _clean_observation_clause(raw_obs: str) -> str:
    """Sanitize Gemini's observation clause so Line 1 reads cleanly with zero links/brackets."""
    obs = " ".join(raw_obs.replace("**", "").replace("__", "").replace("`", "").split())
    # Strip accidental leading repetitions
    obs = re.sub(
        r"^(?:i was looking at .+?(?:and\s+)?noticed\s+|i noticed\s+|noticed\s+|that\s+)",
        "",
        obs,
        flags=re.IGNORECASE,
    ).strip()
    # Remove any brackets or URLs/domains so the email never exceeds 1 link (signature)
    obs = obs.replace("[", "").replace("]", "")
    obs = _URL_LIKE_RE.sub("the listed link", obs)
    obs = re.sub(r"\s{2,}", " ", obs).strip(" .;,:")
    # Lowercase first letter unless it starts with an acronym (HTTP, SSL, PDF, UK, etc.)
    if obs and obs[0].isupper() and not (len(obs) >= 2 and obs[1].isupper()):
        first_word = obs.split(" ", 1)[0]
        if first_word not in {"North", "South", "East", "West", "Scottish", "Glasgow", "Edinburgh", "Falkirk", "Glow", "Google"}:
            obs = obs[0].lower() + obs[1:]
    return obs


def build_email1_body(
    lead: LeadRow,
    observation: str,
    sender_name: str,
) -> str:
    """Assemble the exact Techmire School Outreach Kit Email 1 (plain text, max 1 link)."""
    greeting = lead.email1_greeting
    school_name = lead.school_name.strip().replace("[", "").replace("]", "")
    clean_obs = _clean_observation_clause(observation)
    clean_sender = sender_name.strip() or "Mohib"

    if not clean_obs:
        clean_obs = "there are a few quick usability and accessibility wins on the homepage"

    return (
        f"{greeting}\n\n"
        f"I was looking at {school_name}'s website and noticed {clean_obs}.\n\n"
        "We help UK schools with websites, admissions and admin systems. "
        "I'd be happy to put together a free one-page health check of your site "
        "covering speed, accessibility, mobile and the admissions journey, "
        "with three practical fixes. No cost and no obligation.\n\n"
        "Would that be useful?\n\n"
        f"{clean_sender}\n"
        "Techmire Solutions | techmiresolutions.com\n\n"
        f"{PECR_OPT_OUT_LINE}"
    )


def build_research_notes(
    subject_line_used: str,
    scrape: ScrapeSummary,
    research_summary: str,
) -> str:
    """Build structured AI Research Notes storing subject template and accessibility check."""
    admissions_pdf = (
        "Yes" if scrape.has_pdf_admissions_form else ("No" if scrape.reachable else "Unchecked")
    )
    clean_summary = " ".join(research_summary.replace("[", "(").replace("]", ")").split())
    return (
        f"Subject Line: {subject_line_used} | "
        f"Accessibility Statement: {scrape.accessibility_detail} | "
        f"PDF Admissions: {admissions_pdf} | "
        f"Notes: {clean_summary}"
    )


OBSERVATION_SYSTEM_PROMPT = """You are analysing a UK school's website scrape for Techmire Solutions.

Your task is to return structured JSON with:
1. `recommended_offer`: Pick EXACTLY ONE of "Website", "Gradewise AI", or "IMS":
   - "Website": Site is blank, unreachable, returns HTTP 4xx/5xx, HTTP-only, SSL error, basic council/Glow blog, or missing mobile viewport/accessibility basics.
   - "Gradewise AI": Secondary/High schools or Academies with a solid working website.
   - "IMS": Larger or multi-department schools with a working website lacking a visible parent/student portal.
2. `site_observation`: ONE concrete, true, concise plain-English observation clause (10-26 words) that seamlessly completes:
   "I was looking at {School Name}'s website and noticed {site_observation}."
   Strict rules for `site_observation`:
   - Grounded 100% in the provided scrape facts (e.g., HTTP 403/404 access error, missing accessibility statement on the homepage, downloadable PDF admissions form, basic council directory page, unsecured HTTP-only connection, missing mobile viewport tag, slow load time, or outdated copyright/layout). Never invent facts.
   - Plain British English, calm and factual (never harsh, never salesy).
   - NO URLs or domain names (no http://, https://, www., .gov.uk, .co.uk, etc.).
   - NO square brackets `[` or `]`.
   - Do NOT repeat "I was looking at..." or "I noticed"; output ONLY the clause after "noticed", with no trailing full stop.
3. `research_summary`: 1-2 factual sentences summarising the site status, accessibility statement, admissions journey, and best offer fit.
"""


def _is_retryable_gemini_error(exc: Exception) -> bool:
    code = getattr(exc, "code", None)
    if code in {429, 500, 502, 503, 504}:
        return True
    msg = str(exc).upper()
    return any(tok in msg for tok in ("503", "429", "UNAVAILABLE", "RESOURCE_EXHAUSTED", "OVERLOADED"))


def _is_model_not_found_error(exc: Exception) -> bool:
    code = getattr(exc, "code", None)
    if code == 404:
        return True
    msg = str(exc).upper()
    return "404" in msg and "NOT_FOUND" in msg


class OutreachResearcher:
    """Combines website scraping with Gemini observation drafting, retries, and model fallback."""

    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.settings.validate_for_gemini()
        self._client = genai.Client(api_key=self.settings.gemini_api_key)
        self.last_used_model: str = settings.gemini_model

    def _call_structured_gemini(
        self,
        system_prompt: str,
        user_prompt: str,
        schema_cls: type[BaseModel],
        temperature: float = 0.3,
        max_attempts_per_model: int = 3,
    ) -> BaseModel:
        models_to_try = [self.settings.gemini_model]
        fallback = self.settings.gemini_fallback_model.strip()
        if fallback and fallback not in models_to_try:
            models_to_try.append(fallback)

        last_exc: Exception | None = None
        for model_idx, model_name in enumerate(models_to_try):
            delay = 2.0
            for attempt in range(1, max_attempts_per_model + 1):
                try:
                    response = self._client.models.generate_content(
                        model=model_name,
                        contents=user_prompt,
                        config=types.GenerateContentConfig(
                            system_instruction=system_prompt,
                            temperature=temperature,
                            response_mime_type="application/json",
                            response_schema=schema_cls,
                        ),
                    )
                    self.last_used_model = model_name
                    raw_text = (response.text or "").strip()
                    if not raw_text:
                        raise RuntimeError(f"Gemini ({model_name}) returned an empty response.")
                    try:
                        return schema_cls.model_validate_json(raw_text)
                    except Exception:
                        cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", raw_text, flags=re.I | re.S)
                        return schema_cls.model_validate(json.loads(cleaned))
                except Exception as exc:
                    last_exc = exc
                    if _is_model_not_found_error(exc) and model_idx + 1 < len(models_to_try):
                        logger.warning(
                            "Model %s returned 404 NOT_FOUND; falling back to %s.",
                            model_name,
                            models_to_try[model_idx + 1],
                        )
                        break
                    if _is_retryable_gemini_error(exc):
                        if attempt < max_attempts_per_model:
                            logger.warning(
                                "Transient Gemini error on %s (attempt %d/%d); retrying in %.1fs...",
                                model_name,
                                attempt,
                                max_attempts_per_model,
                                delay,
                            )
                            time.sleep(delay)
                            delay *= 2
                            continue
                        if model_idx + 1 < len(models_to_try):
                            logger.warning(
                                "Model %s unavailable after %d attempts; falling back to %s.",
                                model_name,
                                max_attempts_per_model,
                                models_to_try[model_idx + 1],
                            )
                            break
                    raise

        assert last_exc is not None
        raise last_exc

    def research_and_draft(self, lead: LeadRow) -> tuple[ScrapeSummary, ResearchDraft]:
        """Scrape the lead's website and build the exact Outreach Kit Email 1 draft."""
        scrape = scrape_website(
            lead.website_address,
            timeout=self.settings.scrape_timeout_seconds,
        )

        subject_line_used, draft_subject = select_subject_variant(
            lead.row_number, lead.school_name
        )
        dept_summary = (
            ", ".join(f"{k} ({v})" for k, v in lead.department_details.items())
            if lead.department_details
            else "Not specified"
        )

        user_prompt = f"""Analyse this UK school lead and return the JSON fields.

### School Metadata
- School Name: {lead.school_name}
- Local Authority (LA Name): {lead.la_name or 'Unknown'}
- Recipient Type: {lead.recipient_type or 'Other'}
- Existing Website Audit Tag: {lead.website_audit or 'Unspecified'}
- Departments Active: {', '.join(lead.departments) if lead.departments else 'Unspecified'}
- Department Raw Details: {dept_summary}
- Multi-Department School: {'Yes' if lead.is_multi_department else 'No'}

### Live Website Scrape Summary
{scrape.to_prompt_block()}

Remember:
- `site_observation` must cleanly complete: "I was looking at {lead.school_name}'s website and noticed {{site_observation}}."
- Include ONLY verified facts from above, ZERO URLs/domains, ZERO square brackets, and NO trailing full stop.
"""

        analysis = self._call_structured_gemini(
            system_prompt=OBSERVATION_SYSTEM_PROMPT,
            user_prompt=user_prompt,
            schema_cls=SiteObservationDraft,
            temperature=0.25,
        )
        assert isinstance(analysis, SiteObservationDraft)

        draft_body = build_email1_body(
            lead=lead,
            observation=analysis.site_observation,
            sender_name=self.settings.sender_name,
        )
        research_notes = build_research_notes(
            subject_line_used=subject_line_used,
            scrape=scrape,
            research_summary=analysis.research_summary,
        )

        return scrape, ResearchDraft(
            recommended_offer=analysis.recommended_offer,
            research_notes=research_notes,
            draft_subject=draft_subject,
            draft_body=draft_body,
            subject_line_used=subject_line_used,
        )
