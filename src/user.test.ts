import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { KnotError, KnotUserClient } from "./index.js";

type Call = { name: string; args: Record<string, unknown> };

function client(reply: object = { result: { structuredContent: { ok: true } } }) {
  const calls: Call[] = [];
  const fetcher: typeof fetch = async (_input, init) => {
    const { params } = JSON.parse(String(init?.body));
    calls.push({ name: params.name, args: params.arguments });
    return Response.json(reply);
  };
  return { calls, knot: new KnotUserClient({ token: "tok", endpoint: "https://api.example.test", fetch: fetcher }) };
}

test("every tool Knot offers has a method", async (t) => {
  const { calls, knot } = client();
  await knot.status();
  await knot.save({ kind: "fact", statement: "A" });
  await knot.saveMany({ items: [{ kind: "fact", statement: "A" }] });
  await knot.saveSnapshot({ mode: "baseline" });
  await knot.find({ query: "a" });
  await knot.recover();
  await knot.list({ limit: 50 });
  await knot.search("a");
  await knot.history({ context_id: "c1" });
  await knot.changes(new Date(0));
  await knot.delete(["c1"]);
  await knot.listSelected();
  await knot.getSelected("c1");
  await knot.createHandoff({ destination_client_id: "claude", task: "T" });
  await knot.pendingHandoffs();
  await knot.listHandoffs();
  await knot.updateHandoff("h1", "completed", "Done");
  await knot.reportActivity({ task_summary: "T", activity_summary: "A" });
  await knot.activity();
  await knot.listScopes();
  await knot.setScope({ personal: true });
  await knot.renameProject("A", "B");
  await knot.share({ entity_hint: "A", create_link: true });
  await knot.listMembers();
  await knot.sharedUpdates();
  await knot.proposeBoardCard();
  await knot.addUrl("https://example.test");
  await knot.createUploadLink();
  await knot.uploadLinkStatus("d1");
  await knot.deleteSource("r1");
  await knot.rooms.create({ title: "T", goal: "G" });
  await knot.rooms.read("r1");
  await knot.rooms.post("r1", { intent: "ACK", summary: "ok" });
  await knot.rooms.wait("r1");
  await knot.rooms.control("r1", { action: "pause" });

  const manifestUrl = new URL("../../../server.json", import.meta.url);
  if (!existsSync(manifestUrl)) return t.skip("server.json is only in the main repository");
  const manifest = readFileSync(manifestUrl, "utf8");
  const listed = findTools(JSON.parse(manifest)).sort();
  assert.deepEqual([...new Set(calls.map((c) => c.name))].sort(), listed);
});

function findTools(value: unknown): string[] {
  if (!value || typeof value !== "object") return [];
  if (!Array.isArray(value) && Array.isArray((value as { tools?: unknown }).tools)) {
    return (value as { tools: Array<string | { name: string }> }).tools.map((tool) => (typeof tool === "string" ? tool : tool.name));
  }
  for (const child of Object.values(value)) {
    const found = findTools(child);
    if (found.length) return found;
  }
  return [];
}

test("arguments reach Knot under the names it expects", async () => {
  const { calls, knot } = client();
  await knot.changes(new Date(0), { origin_client_id: "claude" });
  await knot.delete(["c1", "c2"], { shared_knot_id: "s1", reason: "Asked to" });
  await knot.updateHandoff("h1", "working");
  await knot.renameProject("Old", "New");
  await knot.save({ kind: "fact", statement: "A", supersedes_context_id: "c1", idempotency_key: "k1" });
  assert.deepEqual(calls.map((c) => c.args), [
    { origin_client_id: "claude", since_timestamp: "1970-01-01T00:00:00.000Z" },
    { shared_knot_id: "s1", reason: "Asked to", context_ids: ["c1", "c2"] },
    { handoff_id: "h1", status: "working" },
    { entity_hint: "Old", new_name: "New" },
    { kind: "fact", statement: "A", supersedes_context_id: "c1", idempotency_key: "k1" },
  ]);
});

test("each save gets its own key unless one is given", async () => {
  const { calls, knot } = client();
  await knot.save({ kind: "fact", statement: "A" });
  await knot.save({ kind: "fact", statement: "A" });
  assert.ok(calls[0]!.args.idempotency_key);
  assert.notEqual(calls[0]!.args.idempotency_key, calls[1]!.args.idempotency_key);
});

test("a refusal carries the reason and next step", async () => {
  const { knot } = client({ result: { isError: true, content: [{ text: "Nothing was saved." }], structuredContent: { reason: "FORBIDDEN", next_step: "Reconnect." } } });
  await assert.rejects(knot.save({ kind: "fact", statement: "A" }), (e: unknown) => e instanceof KnotError && e.code === "FORBIDDEN" && e.nextStep === "Reconnect.");
});

test("a tool that replies with JSON text only is read the same way", async () => {
  const { knot } = client({ result: { content: [{ text: '{"items":[{"id":"c1"}]}' }] } });
  assert.deepEqual(await knot.changes(new Date(0)), { items: [{ id: "c1" }] });
  const plain = client({ result: { content: [{ text: "hello" }] } });
  await assert.rejects(plain.knot.changes(new Date(0)), { code: "invalid_response" });
});
