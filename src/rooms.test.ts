import assert from "node:assert/strict";
import { test } from "node:test";
import { KnotError, KnotRoomsClient } from "./index.js";

type Call = { url: string; auth: string; name: string; args: Record<string, unknown> };

function mock(reply: object, status = 200) {
  const calls: Call[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const { params } = JSON.parse(String(init?.body));
    calls.push({ url: String(input), auth: new Headers(init?.headers).get("Authorization") ?? "", name: params.name, args: params.arguments });
    return Response.json(reply, { status });
  };
  return { calls, fetcher };
}
const ok = (value: object) => ({ jsonrpc: "2.0", id: 1, result: { structuredContent: value, isError: false } });

test("each room method calls its tool once with the given arguments", async () => {
  const { calls, fetcher } = mock(ok({ room_id: "r1" }));
  const rooms = new KnotRoomsClient({ token: async () => "tok", endpoint: "https://api.example.test", fetch: fetcher });
  await rooms.create({ title: "T", goal: "G", participants: [{ client_slug: "claude", role: "builder" }] });
  await rooms.read("r1", { since_seq: 0 });
  await rooms.post("r1", { intent: "ACK", summary: "ok" });
  await rooms.wait("r1", { timeout_seconds: 5, subagent_slug: "qa" });
  await rooms.control("r1", { action: "pause", owner_confirmed: true });
  await rooms.invite("r1", { invite_emails: ["a@example.test"], mint_link: false });
  assert.ok(calls.every((c) => c.url === "https://api.example.test/mcp" && c.auth === "Bearer tok"));
  assert.deepEqual(calls.map((c) => [c.name, c.args]), [
    ["knot_room_create", { title: "T", goal: "G", participants: [{ client_slug: "claude", role: "builder" }] }],
    ["knot_room_read", { room_id: "r1", since_seq: 0 }],
    ["knot_room_post", { room_id: "r1", intent: "ACK", summary: "ok" }],
    ["knot_room_wait", { room_id: "r1", timeout_seconds: 5, subagent_slug: "qa" }],
    ["knot_room_control", { room_id: "r1", action: "pause", owner_confirmed: true }],
    ["knot_room_control", { room_id: "r1", action: "invite", invite_emails: ["a@example.test"], mint_link: false }],
  ]);
});

test("a refusal carries the reason and next step", async () => {
  const { fetcher } = mock({
    result: {
      isError: true,
      content: [{ text: "Room is paused." }],
      structuredContent: { reason: "ROOM_PAUSED", next_step: "Ask the owner to resume it." },
    },
  });
  const rooms = new KnotRoomsClient({ token: "tok", fetch: fetcher });
  await assert.rejects(rooms.read("r1"), (e: unknown) =>
    e instanceof KnotError && e.code === "ROOM_PAUSED" && e.message === "Room is paused." && e.nextStep === "Ask the owner to resume it.");
});

test("protocol, sign-in and network failures become KnotError without a retry", async () => {
  const rpc = mock({ error: { code: -32003, message: "Not allowed" } });
  await assert.rejects(new KnotRoomsClient({ token: "t", fetch: rpc.fetcher }).read("r1"), { code: "-32003", message: "Not allowed" });
  assert.equal(rpc.calls.length, 1);
  const auth = mock({ error: "invalid_token", error_description: "Expired" }, 401);
  await assert.rejects(new KnotRoomsClient({ token: "t", fetch: auth.fetcher }).read("r1"), { status: 401, code: "invalid_token", message: "Expired" });
  let tries = 0;
  const down: typeof fetch = async () => { tries += 1; throw new TypeError("down"); };
  await assert.rejects(new KnotRoomsClient({ token: "t", fetch: down }).post("r1", { intent: "ACK", summary: "x" }), { code: "transport_error" });
  assert.equal(tries, 1);
});

test("tokens are never sent over plain HTTP to a remote host", () => {
  assert.throws(() => new KnotRoomsClient({ token: "t", endpoint: "http://example.test/mcp" }), /HTTPS/);
  assert.doesNotThrow(() => new KnotRoomsClient({ token: "t", endpoint: "http://127.0.0.1:8080/mcp" }));
});
