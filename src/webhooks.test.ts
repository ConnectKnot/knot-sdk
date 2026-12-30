import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { test } from "node:test";
import { KnotDevelopmentClient, KnotWebhookError, verifyKnotWebhook } from "./index.js";

const secret = `whsec_${randomBytes(32).toString("base64")}`;
const now = new Date("2026-12-27T21:00:00Z");
const event = { id: "evt_1", type: "record.replaced", created_at: now.toISOString(), connection_id: "c1", data: { record_id: "a", replaced_by_id: "b", cause: "automatic", own_write: false } };

function signed(options: { body?: string; at?: Date; secrets?: string[]; id?: string } = {}) {
  const body = options.body ?? JSON.stringify(event);
  const id = options.id ?? "evt_1";
  const timestamp = Math.floor((options.at ?? now).getTime() / 1000);
  const signature = (options.secrets ?? [secret]).map((s) =>
    `v1,${createHmac("sha256", Buffer.from(s.slice(6), "base64")).update(`${id}.${timestamp}.${body}`).digest("base64")}`).join(" ");
  return { body, headers: { "Webhook-Id": id, "webhook-timestamp": String(timestamp), "webhook-signature": signature } };
}
const refused = (code: string, run: () => unknown) =>
  assert.throws(run, (err: unknown) => err instanceof KnotWebhookError && err.code === code);

test("a genuine webhook returns its typed event", () => {
  const verified = verifyKnotWebhook({ ...signed(), secret, now });
  assert.equal(verified.type, "record.replaced");
  if (verified.type === "record.replaced") assert.equal(verified.data.replaced_by_id, "b");
  const { body, headers } = signed();
  assert.equal(verifyKnotWebhook({ body: Buffer.from(body), headers: new Headers(headers), secret, now }).id, "evt_1");
});

test("the published Standard Webhooks example verifies", () => {
  const body = '{"test": 2432232314}';
  const headers = { "webhook-id": "msg_p5jXN8AQM9LWM0D4loKWxJek", "webhook-timestamp": "1614265330", "webhook-signature": "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=" };
  // The signature passes, so the only complaint left is that this isn't a Knot event.
  refused("invalid_payload", () => verifyKnotWebhook({ body, headers, secret: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", now: new Date(1614265330_000) }));
});

test("changed, replayed, unsigned and wrongly signed webhooks are refused", () => {
  const good = signed();
  refused("invalid_signature", () => verifyKnotWebhook({ ...good, body: good.body.replace('"b"', '"x"'), secret, now }));
  refused("invalid_signature", () => verifyKnotWebhook({ ...good, headers: { ...good.headers, "Webhook-Id": "evt_2" }, secret, now }));
  refused("invalid_signature", () => verifyKnotWebhook({ ...good, secret: `whsec_${randomBytes(32).toString("base64")}`, now }));
  refused("invalid_signature", () => verifyKnotWebhook({ ...good, secret: "", now }));
  refused("invalid_signature", () => verifyKnotWebhook({ ...good, secret: [], now }));
  refused("missing_headers", () => verifyKnotWebhook({ body: good.body, headers: {}, secret, now }));
  for (const minutes of [-6, 6]) refused("timestamp_out_of_range", () => verifyKnotWebhook({ ...signed({ at: new Date(now.getTime() + minutes * 60_000) }), secret, now }));
  refused("timestamp_out_of_range", () => verifyKnotWebhook({ ...good, headers: { ...good.headers, "webhook-timestamp": "NaN" }, secret, now }));
  refused("invalid_payload", () => verifyKnotWebhook({ ...signed({ id: "evt_other" }), secret, now }));
});

test("either secret works while one is being replaced", () => {
  const next = `whsec_${randomBytes(32).toString("base64")}`;
  const both = signed({ secrets: [next, secret] });
  assert.equal(verifyKnotWebhook({ ...both, secret, now }).id, "evt_1");
  assert.equal(verifyKnotWebhook({ ...both, secret: next, now }).id, "evt_1");
});

test("the client answers clarifications and manages endpoints", async () => {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const client = new KnotDevelopmentClient({
    secret: `knot_development_${"a".repeat(43)}`, baseUrl: "https://knot.example/api",
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ method: init?.method ?? "GET", path: new URL(String(url)).pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify({ data: { outcome: "accepted" }, request_id: "r1" }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch,
  });
  await client.answerClarification("c1", "q1", { decision: "replace", record_id: "a" });
  await client.createWebhookEndpoint({ url: "https://app.example/hook", event_types: ["clarification.needed"] });
  await client.updateWebhookEndpoint("e1", { status: "active" });
  await client.rotateWebhookSecret("e1");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path.replace("/api/partner/v1/development", "")}`), [
    "POST /connections/c1/clarifications/q1/decision", "POST /webhook-endpoints", "PATCH /webhook-endpoints/e1", "POST /webhook-endpoints/e1/rotate-secret",
  ]);
  assert.deepEqual(calls[0]!.body, { decision: "replace", record_id: "a" });
});
