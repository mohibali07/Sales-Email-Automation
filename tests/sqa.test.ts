import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { getAppConfig } from "../src/lib/config";
import { getUserJobRunner } from "../src/lib/jobs";
import { PECR_OPT_OUT_LINE, researchAndDraftLead } from "../src/lib/researcher";
import { rowToLead } from "../src/lib/sheets";

test("Reliability: UserJobRunner isolates runners per user and handles idle stop", () => {
  const r1 = getUserJobRunner(101);
  const r2 = getUserJobRunner(102);
  assert.notEqual(r1, r2);
  assert.equal(r1.status().running, false);
  assert.equal(r1.stop().stopped, false);
});

test("Efficiency & Reliability: Zero-AI deterministic path drafts Email 1 fast without API calls", async () => {
  const row = Array(28).fill("");
  row[1] = "Oakridge Primary";
  row[10] = "office@oakridge.sch.uk";
  row[17] = "Mrs Jane Smith";
  const lead = rowToLead(2, row);

  const start = performance.now();
  const { scrape, draft } = await researchAndDraftLead({
    lead,
    senderName: "Mir Mohib",
  });
  const elapsedMs = performance.now() - start;

  assert.equal(scrape.reachable, false);
  assert.equal(draft.usedAi, false);
  assert.equal(draft.recommendedOffer, "Website");
  assert.ok(!draft.draftBody.includes("[") && !draft.draftBody.includes("]"));
  assert.ok(draft.draftBody.startsWith("Hi Jane,"));
  assert.ok(draft.draftBody.includes(PECR_OPT_OUT_LINE));
  assert.ok(elapsedMs < 50, `Expected <50ms zero-AI execution, got ${elapsedMs.toFixed(1)}ms`);
});

test("Portability: getAppConfig resolves paths cross-platform", () => {
  const cfg = getAppConfig();
  assert.ok(path.isAbsolute(cfg.googleCredentialsPath));
  assert.ok(cfg.timezone.length > 0);
});
