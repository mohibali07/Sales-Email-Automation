import * as cheerio from "cheerio";
import { GoogleGenAI } from "@google/genai";
import { getAppConfig } from "./config";
import { LeadRow } from "./sheets";

export const SUBJECT_TEMPLATES: Array<[string, string]> = [
  ["1 - Quick observation", "{school_name}'s website: a quick observation"],
  ["2 - Free website check", "Free website check for {school_name}"],
  ["3 - Admissions page", "Question about {school_name}'s admissions page"],
];

export const PECR_OPT_OUT_LINE =
  'If you\'d rather not hear from us, just reply "no thanks" and we won\'t email again.';

const BASIC_HOSTS = [
  "blogs.glowscotland.org.uk",
  "glowscotland.org.uk",
  ".gov.uk",
  "wordpress.com",
  "blogspot.",
  "wixsite.com",
  "weebly.com",
  "sites.google.com",
];

export interface ScrapeSummary {
  rawUrl: string;
  finalUrl: string;
  reachable: boolean;
  statusCode: number | null;
  httpOnly: boolean;
  isBasicHost: boolean;
  hasMobileViewport: boolean | null;
  hasAccessibilityStatement: boolean | null;
  hasAdmissionsLink: boolean;
  hasPdfAdmissionsForm: boolean;
  title: string;
  headings: string[];
  textExcerpt: string;
  errorSummary: string;
}

export interface ResearchDraft {
  recommendedOffer: "Website" | "Gradewise AI" | "IMS";
  researchNotes: string;
  draftSubject: string;
  draftBody: string;
  subjectLineUsed: string;
  usedAi: boolean;
}

function normalizeCandidateUrls(rawUrl: string): string[] {
  const cleaned = rawUrl.trim();
  if (!cleaned || ["n/a", "na", "none", "-", "blank"].includes(cleaned.toLowerCase())) {
    return [];
  }
  if (cleaned.startsWith("https://")) {
    return [cleaned, cleaned.replace("https://", "http://")];
  }
  if (cleaned.startsWith("http://")) {
    return [cleaned.replace("http://", "https://"), cleaned];
  }
  return [`https://${cleaned}`, `http://${cleaned}`];
}

export async function scrapeWebsite(rawUrl: string, timeoutMs = 10000): Promise<ScrapeSummary> {
  const summary: ScrapeSummary = {
    rawUrl: rawUrl.trim(),
    finalUrl: "",
    reachable: false,
    statusCode: null,
    httpOnly: false,
    isBasicHost: BASIC_HOSTS.some((h) => rawUrl.toLowerCase().includes(h)),
    hasMobileViewport: null,
    hasAccessibilityStatement: null,
    hasAdmissionsLink: false,
    hasPdfAdmissionsForm: false,
    title: "",
    headings: [],
    textExcerpt: "",
    errorSummary: "",
  };

  const candidates = normalizeCandidateUrls(rawUrl);
  if (candidates.length === 0) {
    summary.errorSummary = "No website URL provided.";
    return summary;
  }

  for (const url of candidates) {
    try {
      const resp = await fetch(url, {
        method: "GET",
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        },
      });
      summary.statusCode = resp.status;
      summary.finalUrl = resp.url || url;
      summary.httpOnly = summary.finalUrl.startsWith("http://");

      if (resp.status >= 400) {
        summary.errorSummary = `HTTP ${resp.status}`;
        continue;
      }

      const html = await resp.text();
      summary.reachable = true;
      const $ = cheerio.load(html);
      summary.title = $("title").first().text().replace(/\s+/g, " ").trim().slice(0, 180);
      summary.hasMobileViewport = $('meta[name="viewport" i]').length > 0;

      const headings: string[] = [];
      $("h1, h2").each((_, el) => {
        const txt = $(el).text().replace(/\s+/g, " ").trim();
        if (txt && txt.length <= 140 && !headings.includes(txt) && headings.length < 8) {
          headings.push(txt);
        }
      });
      summary.headings = headings;

      let accFound = false;
      $("a[href]").each((_, el) => {
        const href = String($(el).attr("href") || "").toLowerCase();
        const text = $(el).text().toLowerCase();
        const combined = `${text} ${href}`;
        if (combined.includes("accessibility")) accFound = true;
        if (/(admission|enrol|joining|apply)/.test(combined)) {
          summary.hasAdmissionsLink = true;
          if (href.includes(".pdf") || text.includes("pdf")) {
            summary.hasPdfAdmissionsForm = true;
          }
        }
      });
      summary.hasAccessibilityStatement = accFound || html.toLowerCase().includes("accessibility statement");

      $("script, style, noscript, svg, iframe").remove();
      summary.textExcerpt = $("body").text().replace(/\s+/g, " ").trim().slice(0, 1800);
      return summary;
    } catch (err: unknown) {
      summary.errorSummary = err instanceof Error ? err.message.slice(0, 120) : "Fetch error";
    }
  }

  return summary;
}

export function selectSubjectVariant(rowNumber: number, schoolName: string): [string, string] {
  const [label, template] = SUBJECT_TEMPLATES[(rowNumber - 2) % SUBJECT_TEMPLATES.length];
  return [label, template.replace("{school_name}", schoolName.trim())];
}

function sanitizeObservation(raw: string): string {
  let clean = raw
    .replace(/[\[\]]/g, "")
    .replace(/(?:https?:\/\/|www\.)\S+/gi, "")
    .replace(/\b[a-z0-9-]+\.(?:co\.uk|org\.uk|sch\.uk|gov\.uk|ac\.uk|com|net|org)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!?]+$/, "");

  clean = clean.replace(/^that\s+/i, "").trim();
  if (!clean) {
    clean = "a few key parent and admissions pages could be clearer on mobile";
  }
  return clean;
}

// Smart Zero-AI path for dead, missing, or HTTP-error websites
function deterministicDeadSiteObservation(scrape: ScrapeSummary): {
  offer: "Website";
  observation: string;
  summary: string;
} {
  if (!scrape.rawUrl) {
    return {
      offer: "Website",
      observation: "there isn't an active school website linked on your public listing yet",
      summary: "No website URL listed; recommended Website refresh.",
    };
  }
  if (scrape.statusCode && scrape.statusCode >= 400) {
    return {
      offer: "Website",
      observation: `the listed website link currently returns an HTTP ${scrape.statusCode} page error`,
      summary: `Listed site returned HTTP ${scrape.statusCode}; recommended Website fix.`,
    };
  }
  return {
    offer: "Website",
    observation: "the listed website link was unreachable when parents try to open it",
    summary: `Website unreachable (${scrape.errorSummary || "timeout"}); recommended Website fix.`,
  };
}

interface AiSiteAnalysis {
  recommended_offer: "Website" | "Gradewise AI" | "IMS";
  site_observation: string;
  research_summary: string;
}

async function callGeminiObservation(
  apiKey: string,
  model: string,
  systemPrompt: string,
  userPrompt: string
): Promise<AiSiteAnalysis> {
  const ai = new GoogleGenAI({ apiKey });
  const resp = await ai.models.generateContent({
    model,
    contents: userPrompt,
    config: {
      systemInstruction: systemPrompt,
      temperature: 0.25,
      responseMimeType: "application/json",
    },
  });
  const text = (resp.text || "").trim().replace(/^```(?:json)?\s*|\s*```$/gi, "");
  return JSON.parse(text) as AiSiteAnalysis;
}

async function callGroqObservation(
  apiKey: string,
  model: string,
  systemPrompt: string,
  userPrompt: string
): Promise<AiSiteAnalysis> {
  const resp = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      temperature: 0.25,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    }),
  });
  if (!resp.ok) {
    throw new Error(`Groq API HTTP ${resp.status}: ${await resp.text()}`);
  }
  const json = (await resp.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = json.choices?.[0]?.message?.content || "{}";
  return JSON.parse(content) as AiSiteAnalysis;
}

export async function researchAndDraftLead(params: {
  lead: LeadRow;
  senderName: string;
  userGeminiKey?: string;
  userGroqKey?: string;
}): Promise<{ scrape: ScrapeSummary; draft: ResearchDraft }> {
  const cfg = getAppConfig();
  const scrape = await scrapeWebsite(params.lead.websiteAddress, cfg.scrapeTimeoutMs);
  const [subjectLineUsed, draftSubject] = selectSubjectVariant(
    params.lead.rowNumber,
    params.lead.schoolName
  );

  let offer: "Website" | "Gradewise AI" | "IMS" = "Website";
  let observation = "";
  let researchSummary = "";
  let usedAi = false;

  if (!scrape.reachable) {
    // Smart Zero-AI path for missing/dead/error websites
    const det = deterministicDeadSiteObservation(scrape);
    offer = det.offer;
    observation = det.observation;
    researchSummary = det.summary;
  } else {
    const geminiKey = (params.userGeminiKey || cfg.geminiApiKey).trim();
    const groqKey = (params.userGroqKey || cfg.groqApiKey).trim();

    if (!geminiKey && !groqKey) {
      throw new Error("No Gemini or Groq API key configured (add one in My Settings or .env).");
    }

    const systemPrompt = `You analyse a UK school's live website scrape for Techmire Solutions.
Return JSON ONLY with keys:
- "recommended_offer": one of "Website", "Gradewise AI", "IMS"
- "site_observation": ONE specific, true plain-English clause (10-25 words) completing:
  "I was looking at {School Name}'s website and noticed {site_observation}."
  NO URLs/domains, NO square brackets [ ], NO trailing period.
- "research_summary": 1-2 concise factual sentences.`;

    const userPrompt = `School: ${params.lead.schoolName}
Reachable: Yes (HTTP ${scrape.statusCode})
HTTP Only: ${scrape.httpOnly}
Basic/Council Host: ${scrape.isBasicHost}
Mobile Viewport Tag: ${scrape.hasMobileViewport ? "Present" : "Missing"}
Accessibility Statement: ${scrape.hasAccessibilityStatement ? "Found" : "Missing"}
Admissions Link: ${scrape.hasAdmissionsLink ? "Found" : "Not clear"}
PDF Admissions Form: ${scrape.hasPdfAdmissionsForm ? "Yes" : "No"}
Title: ${scrape.title}
Headings: ${scrape.headings.join(" | ")}
Excerpt: ${scrape.textExcerpt.slice(0, 1200)}`;

    let analysis: AiSiteAnalysis | null = null;
    if (geminiKey) {
      try {
        analysis = await callGeminiObservation(geminiKey, cfg.geminiModel, systemPrompt, userPrompt);
        usedAi = true;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (groqKey && (msg.includes("429") || msg.includes("RESOURCE_EXHAUSTED") || msg.includes("503"))) {
          analysis = await callGroqObservation(groqKey, cfg.groqModel, systemPrompt, userPrompt);
          usedAi = true;
        } else {
          throw err;
        }
      }
    } else if (groqKey) {
      analysis = await callGroqObservation(groqKey, cfg.groqModel, systemPrompt, userPrompt);
      usedAi = true;
    }

    if (analysis) {
      offer = ["Website", "Gradewise AI", "IMS"].includes(analysis.recommended_offer)
        ? analysis.recommended_offer
        : "Website";
      observation = sanitizeObservation(analysis.site_observation || "");
      researchSummary = String(analysis.research_summary || "").replace(/[\[\]]/g, "").trim();
    }
  }

  const greeting = params.lead.firstName ? `Hi ${params.lead.firstName},` : "Dear Headteacher,";
  const cleanSender = params.senderName.trim() || "Techmire Team";
  const draftBody = [
    greeting,
    "",
    `I was looking at ${params.lead.schoolName.trim()}'s website and noticed ${observation}.`,
    "",
    "We help UK schools simplify parent-facing websites, mobile admissions, and accessibility compliance. Happy to put together a free 1-page website health check with practical fixes you can share with your team—would you like me to send that over?",
    "",
    cleanSender,
    "Techmire Solutions | techmiresolutions.com",
    PECR_OPT_OUT_LINE,
  ].join("\n");

  const researchNotes = `Offer: ${offer} | Subject: ${subjectLineUsed} | Accessibility: ${
    scrape.hasAccessibilityStatement === null
      ? "Unchecked"
      : scrape.hasAccessibilityStatement
      ? "Found"
      : "Missing"
  } | PDF Admissions: ${scrape.hasPdfAdmissionsForm ? "Yes" : "No"} | Notes: ${researchSummary}`;

  return {
    scrape,
    draft: {
      recommendedOffer: offer,
      researchNotes,
      draftSubject,
      draftBody,
      subjectLineUsed,
      usedAi,
    },
  };
}
