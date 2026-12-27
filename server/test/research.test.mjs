import assert from "node:assert/strict";
import test from "node:test";
import { validResearchRequest } from "../research.mjs";

const conversation_url = "https://gemini.google.com/u/1/app/test";
test("research actions have disjoint inputs and reject ambiguous or untrusted destinations", () => {
  assert.ok(validResearchRequest({ action: "plan", topic: "Study browser reliability" }));
  assert.ok(validResearchRequest({ action: "status", conversation_url }));
  assert.ok(validResearchRequest({ action: "status", conversation_url, refresh: true }));
  assert.ok(validResearchRequest({ action: "status", conversation_url, refresh: false }));
  assert.ok(validResearchRequest({ action: "report", conversation_url }));
  assert.ok(validResearchRequest({ action: "confirm", conversation_url, plan_id: crypto.randomUUID(), approved: true }));
  for (const invalid of [
    {}, { action: "plan", topic: "  " }, { action: "plan", topic: "a".repeat(4001) },
    { action: "plan", topic: "x", conversation_url }, { action: "plan", topic: "x", approved: true },
    { action: "plan", topic: "x", refresh: true },
    { action: "plan", topic: "token ghp_" + "x".repeat(35) },
    { action: "status", conversation_url, topic: "wrong" },
    { action: "status", conversation_url, refresh: "true" },
    { action: "report", conversation_url, refresh: true },
    { action: "confirm", conversation_url, approved: true },
    { action: "confirm", conversation_url, plan_id: crypto.randomUUID(), approved: true, refresh: true },
    { action: "confirm", conversation_url, plan_id: crypto.randomUUID(), approved: "true" },
    ...["/download", "", "/id?next=evil", "/id#part"].map(suffix =>
      ({ action: "status", conversation_url: "https://gemini.google.com/app" + suffix })),
  ]) assert.equal(validResearchRequest(invalid), false);
});
