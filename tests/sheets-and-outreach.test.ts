import test from "node:test";
import assert from "node:assert/strict";
import {
  COL_LETTERS,
  extractFirstName,
  isDueForFollowup,
  isReadyForResearch,
  isReadyForSend,
  rowToLead,
} from "../src/lib/sheets";
import { selectSubjectVariant } from "../src/lib/researcher";
import {
  addCalendarDays,
  buildFollowup1Body,
  buildFollowup2Body,
  formatReplySubject,
  mergeThreadIds,
  validateNoPlaceholders,
} from "../src/lib/mailer";

test("COL_LETTERS matches exact A:AB shared Google Sheet schema", () => {
  assert.equal(COL_LETTERS.school_name, "B");
  assert.equal(COL_LETTERS.website_address, "J");
  assert.equal(COL_LETTERS.email_2015, "K");
  assert.equal(COL_LETTERS.assigned_to, "O");
  assert.equal(COL_LETTERS.outreach_status, "P");
  assert.equal(COL_LETTERS.notes, "Q");
  assert.equal(COL_LETTERS.contact_name, "R");
  assert.equal(COL_LETTERS.contact_role, "S");
  assert.equal(COL_LETTERS.contact_email, "T");
  assert.equal(COL_LETTERS.last_contact_date, "U");
  assert.equal(COL_LETTERS.next_action_date, "V");
  assert.equal(COL_LETTERS.subject_line_used, "W");
  assert.equal(COL_LETTERS.call_notes_link, "X");
  assert.equal(COL_LETTERS.draft_subject, "Y");
  assert.equal(COL_LETTERS.draft_body, "Z");
  assert.equal(COL_LETTERS.thread_message_id, "AA");
  assert.equal(COL_LETTERS.reply_snippet, "AB");
});

test("rowToLead prioritizes Contact email (Col T) over Email 2015 (Col K)", () => {
  const row = Array(28).fill("");
  row[1] = "Oakwood Academy";
  row[10] = "old2015@oakwood.sch.uk";
  row[17] = "Dr Sarah Jenkins";
  row[19] = "sarah.jenkins@oakwood.sch.uk";

  const leadWithT = rowToLead(2, row);
  assert.equal(leadWithT.targetEmail, "sarah.jenkins@oakwood.sch.uk");
  assert.equal(leadWithT.firstName, "Sarah");

  row[19] = "";
  const leadFallbackK = rowToLead(3, row);
  assert.equal(leadFallbackK.targetEmail, "old2015@oakwood.sch.uk");
});

test("extractFirstName handles honorifics and plain names", () => {
  assert.equal(extractFirstName("Dr Sarah Jenkins"), "Sarah");
  assert.equal(extractFirstName("Mr Smith"), "Mr Smith");
  assert.equal(extractFirstName("Jane Doe"), "Jane");
  assert.equal(extractFirstName(""), null);
});

test("lead readiness and followup due checks", () => {
  const row = Array(28).fill("");
  row[1] = "St Mary School";
  row[10] = "office@stmary.sch.uk";
  row[15] = "Pending";

  const pendingLead = rowToLead(2, row);
  assert.equal(isReadyForResearch(pendingLead), true);
  assert.equal(isReadyForSend(pendingLead), false);

  row[24] = "Free website check for St Mary School";
  row[25] = "Dear Headteacher,\n\nHello.";
  const draftedLead = rowToLead(2, row);
  assert.equal(isReadyForResearch(draftedLead), false);
  assert.equal(isReadyForSend(draftedLead), true);

  row[15] = "Sent";
  row[21] = "2026-12-09";
  const dueLead = rowToLead(2, row);
  assert.equal(isDueForFollowup(dueLead, "2026-12-09"), true);
  assert.equal(isDueForFollowup(dueLead, "2026-12-08"), false);
});

test("selectSubjectVariant rotates evenly across 3 December A/B/C lines", () => {
  assert.deepEqual(selectSubjectVariant(2, "Oakwood"), [
    "1 - Quick observation",
    "Oakwood's website: a quick observation",
  ]);
  assert.deepEqual(selectSubjectVariant(3, "Oakwood"), [
    "2 - Free website check",
    "Free website check for Oakwood",
  ]);
  assert.deepEqual(selectSubjectVariant(4, "Oakwood"), [
    "3 - Admissions page",
    "Question about Oakwood's admissions page",
  ]);
  assert.equal(selectSubjectVariant(5, "Oakwood")[0], "1 - Quick observation");
});

test("mailer helpers enforce bracket guard, Re: formatting, and threading", () => {
  assert.doesNotThrow(() => validateNoPlaceholders("Hello", "Plain body text"));
  assert.throws(() => validateNoPlaceholders("Hello [School]", "Body"));
  assert.throws(() => validateNoPlaceholders("Hello", "Body [First Name]"));

  assert.equal(formatReplySubject("Free website check"), "Re: Free website check");
  assert.equal(formatReplySubject("Re: Free website check"), "Re: Free website check");
  assert.equal(mergeThreadIds("<a@x.com>", "<b@x.com>"), "<a@x.com> <b@x.com>");
  assert.equal(mergeThreadIds("<a@x.com>", "<a@x.com>"), "<a@x.com>");
  assert.equal(addCalendarDays("2026-12-09", 5), "2026-12-14");

  const row = Array(28).fill("");
  row[1] = "Oakwood";
  row[16] = "Accessibility: Missing | PDF Admissions: No";
  row[17] = "Jane Doe";
  const lead = rowToLead(2, row);
  const fu1 = buildFollowup1Body(lead, "Mir Mohib");
  const fu2 = buildFollowup2Body(lead, "Mir Mohib");
  assert.ok(fu1.startsWith("Hi Jane,"));
  assert.ok(fu1.includes("no accessibility statement"));
  assert.ok(fu2.includes("I won't keep emailing."));
});
