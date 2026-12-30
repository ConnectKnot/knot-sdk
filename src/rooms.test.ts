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
  await rooms.invite("r1", { invite_emails: ["a@example.test"], mint_link: false, human_permission: "add_notes" });
  await rooms.updateGuestPermission("r1", "g1", "facilitator", { owner_confirmed: true });
  await rooms.updateSharedPermission("r1", "add_notes", { owner_confirmed: true });
  assert.ok(calls.every((c) => c.url === "https://api.example.test/mcp" && c.auth === "Bearer tok"));
  assert.deepEqual(calls.map((c) => [c.name, c.args]), [
    ["knot_room_create", { title: "T", goal: "G", participants: [{ client_slug: "claude", role: "builder" }] }],
    ["knot_room_read", { room_id: "r1", since_seq: 0 }],
    ["knot_room_post", { room_id: "r1", intent: "ACK", summary: "ok" }],
    ["knot_room_wait", { room_id: "r1", timeout_seconds: 5, subagent_slug: "qa" }],
    ["knot_room_control", { room_id: "r1", action: "pause", owner_confirmed: true }],
    ["knot_room_control", { room_id: "r1", action: "invite", invite_emails: ["a@example.test"], mint_link: false, human_permission: "add_notes" }],
    ["knot_room_control", { room_id: "r1", action: "update_guest_permission", guest_id: "g1", human_permission: "facilitator", owner_confirmed: true }],
    ["knot_room_control", { room_id: "r1", action: "update_shared_permission", human_permission: "add_notes", owner_confirmed: true }],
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

test("rooms.list calls GET /api/rooms with sharedKnotId and filters status and scope client-side", async () => {
  const seen: Array<{ url: string; method: string; auth: string }> = [];
  const fixtureRooms = [
    { id: "r1", code: "R-1", title: "Personal active", goal: "G1", roomType: "spec", status: "running", sharedKnotId: null, entityId: null, isOwner: true, accessRole: "owner", lastSeq: 2, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" },
    { id: "r2", code: "R-2", title: "Shared completed", goal: "G2", roomType: "spec", status: "completed", sharedKnotId: "sk-1", entityId: null, isOwner: true, accessRole: "owner", lastSeq: 5, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" },
    { id: "r3", code: "R-3", title: "Guest archived", goal: "G3", roomType: "spec", status: "archived", sharedKnotId: null, entityId: null, isOwner: false, accessRole: "guest", lastSeq: 1, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" },
  ];
  const rooms = new KnotRoomsClient({
    token: "tok-list",
    endpoint: "https://api.example.test",
    fetch: async (input, init) => {
      seen.push({
        url: String(input),
        method: init?.method ?? "GET",
        auth: new Headers(init?.headers).get("Authorization") ?? "",
      });
      return Response.json({ rooms: fixtureRooms, total: 3, starterRoomEligible: false });
    },
  });

  const activePersonal = await rooms.list({ status: "active", scope: "personal" });
  assert.deepEqual(activePersonal.rooms.map((r) => r.id), ["r1"]);
  assert.equal(activePersonal.total, 1);

  const completedShared = await rooms.list({ status: "completed", scope: "shared", sharedKnotId: "sk-1" });
  assert.deepEqual(completedShared.rooms.map((r) => r.id), ["r2"]);
  assert.equal(seen[1]?.url, "https://api.example.test/api/rooms?sharedKnotId=sk-1");
  assert.equal(seen[1]?.method, "GET");
  assert.equal(seen[1]?.auth, "Bearer tok-list");

  const completedGuest = await rooms.list({ status: "completed", scope: "guest" });
  assert.deepEqual(completedGuest.rooms, []);

  const archivedGuest = await rooms.list({ status: "archived", scope: "guest" });
  assert.deepEqual(archivedGuest.rooms.map((r) => r.id), ["r3"]);
});

test("rooms.attach, listFiles, download, and deleteFile handle room file flows and HTTP error statuses", async () => {
  const seen: Array<{ method: string; url: string; hasAuth: boolean }> = [];
  const bytes = new TextEncoder().encode("fake-png-bytes");
  const rooms = new KnotRoomsClient({
    token: "tok-files",
    endpoint: "https://api.example.test",
    fetch: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const hasAuth = new Headers(init?.headers).has("Authorization");
      seen.push({ method, url, hasAuth });
      if (url === "https://api.example.test/api/rooms/r1/files") {
        return Response.json({
          file_id: "f1",
          upload: { url: "https://r2.example.test/put/f1", headers: { "content-type": "image/png" } },
        });
      }
      if (url === "https://r2.example.test/put/f1") {
        assert.equal(hasAuth, false);
        return new Response("", { status: 200 });
      }
      if (url === "https://api.example.test/api/room-files/f1/complete") {
        return Response.json({
          file: {
            id: "f1", name: "proof.png", mimeType: "image/png", kind: "photo",
            sizeBytes: bytes.length, width: 10, height: 10, hasJpegCopy: true,
            addedBy: "owner", summary: null, canDelete: true, createdAt: "2026-12-29T00:00:00Z",
          },
        });
      }
      if (url === "https://api.example.test/mcp") {
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            isError: false,
            structuredContent: {
              files: [{ id: "f1", type: "image/png", size_bytes: bytes.length, added_by: "owner", added_at: "2026-12-29T00:00:00Z", details: "proof.png" }],
              files_total: 1,
            },
          },
        });
      }
      if (url === "https://api.example.test/api/room-files/f1/link") {
        return Response.json({
          file_id: "f1", name: "proof.png", mime_type: "image/png", size_bytes: bytes.length,
          url: "https://r2.example.test/get/f1",
        });
      }
      if (url === "https://r2.example.test/get/f1") {
        assert.equal(hasAuth, false);
        return new Response(bytes, { status: 200 });
      }
      if (url === "https://api.example.test/api/room-files/f1/delete") {
        return Response.json({ deleted: true });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    },
  });

  const attached = await rooms.attach("r1", { name: "proof.png", data: bytes });
  assert.equal(attached.id, "f1");
  const listed = await rooms.listFiles("r1");
  assert.equal(listed.total, 1);
  assert.equal(listed.files[0]?.id, "f1");
  const downloaded = await rooms.download("f1");
  assert.equal(downloaded.size_bytes, bytes.length);
  const deleted = await rooms.deleteFile("f1");
  assert.deepEqual(deleted, { deleted: true });
  assert.equal(seen.filter((s) => s.url.startsWith("https://r2.example.test")).every((s) => !s.hasAuth), true);

  // Storage refusal surfaces HTTP status without leaking URL
  const failingRooms = new KnotRoomsClient({
    token: "tok-files",
    endpoint: "https://api.example.test",
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith("/files")) {
        return Response.json({ file_id: "f2", upload: { url: "https://r2.example.test/secret-url", headers: {} } });
      }
      if (url.includes("r2.example.test")) return new Response("denied", { status: 403 });
      return Response.json({ deleted: true });
    },
  });
  await assert.rejects(
    failingRooms.attach("r1", { name: "proof.png", data: bytes }),
    (err: unknown) => err instanceof KnotError && err.code === "ROOM_FILE_UPLOAD_FAILED" && err.message.includes("HTTP 403") && !err.message.includes("secret-url"),
  );
});
