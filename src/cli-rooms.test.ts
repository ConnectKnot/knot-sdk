import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { runRoomCliCommand } from "./cli.js";
import { runRoomFileCommand } from "./cli-room-files.js";

test("knot-ai room list, read, create, and post hit REST routes with expected params and zero em-dashes", async () => {
  const calls: Array<{ url: string; method: string; auth: string; body?: Record<string, unknown> }> = [];
  const fixtureRooms = [
    { id: "r1", code: "RM-1", title: "Active personal", status: "running", sharedKnotId: null, accessRole: "owner", lastSeq: 3 },
    { id: "r2", code: "RM-2", title: "Done shared", status: "completed", sharedKnotId: "sk-1", accessRole: "shared_member", lastSeq: 7 },
    { id: "r3", code: "RM-3", title: "Archived guest", status: "archived", sharedKnotId: null, accessRole: "guest", lastSeq: 1 },
  ];
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      auth: new Headers(init?.headers).get("Authorization") ?? "",
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined,
    });
    if (String(input).includes("/api/rooms?") || String(input).endsWith("/api/rooms")) {
      if ((init?.method ?? "GET") === "POST") {
        return Response.json({ room: { id: "r-new", code: "RM-NEW" } }, { status: 201 });
      }
      return Response.json({ rooms: fixtureRooms, total: 2, starterRoomEligible: false });
    }
    if (String(input).includes("/events")) {
      return Response.json({ event: { seq: 4 }, room_status: "running" }, { status: 201 });
    }
    return Response.json({ room: { id: "r1", events: [] } });
  };

  const out: string[] = [];
  const err: string[] = [];

  assert.equal(
    await runRoomCliCommand({
      action: "list",
      flags: { endpoint: "https://api.example.test", token: "tok", status: "active", scope: "personal" },
      fetchImpl: fetcher,
      stdout: (m) => out.push(m),
      stderr: (m) => err.push(m),
    }),
    0,
  );
  assert.ok(out.join("\n").includes("RM-1"));
  assert.ok(!out.join("\n").includes("RM-2"));
  assert.equal(out.join("\n").includes("\u2014"), false);

  out.length = 0;
  assert.equal(
    await runRoomCliCommand({
      action: "list",
      flags: { endpoint: "https://api.example.test/mcp", token: "tok", "shared-knot": "sk-1", status: "completed", scope: "shared", json: "true" },
      fetchImpl: fetcher,
      stdout: (m) => out.push(m),
      stderr: (m) => err.push(m),
    }),
    0,
  );
  assert.deepEqual(JSON.parse(out.join("\n")).rooms.map((r: { id: string }) => r.id), ["r2"]);
  assert.equal(calls[1]?.url, "https://api.example.test/api/rooms?sharedKnotId=sk-1");

  out.length = 0;
  assert.equal(
    await runRoomCliCommand({
      action: "read",
      positional: ["r1"],
      flags: { endpoint: "https://api.example.test", token: "tok", mode: "delta_from_checkpoint", "since-seq": "2", invite: "kri_123" },
      fetchImpl: fetcher,
      stdout: (m) => out.push(m),
      stderr: (m) => err.push(m),
    }),
    0,
  );
  assert.equal(calls[2]?.url, "https://api.example.test/api/rooms/r1?mode=delta_from_checkpoint&since_seq=2&invite=kri_123");

  out.length = 0;
  assert.equal(
    await runRoomCliCommand({
      action: "create",
      flags: { endpoint: "https://api.example.test", token: "tok", goal: "Align", type: "spec", "shared-knot": "sk-1" },
      fetchImpl: fetcher,
      stdout: (m) => out.push(m),
      stderr: (m) => err.push(m),
    }),
    0,
  );
  assert.deepEqual(calls[3]?.body, { goal: "Align", roomType: "spec", sharedKnotId: "sk-1" });

  out.length = 0;
  assert.equal(
    await runRoomCliCommand({
      action: "list",
      flags: { endpoint: "https://api.example.test", token: "tok", status: "archived", json: "true" },
      fetchImpl: fetcher,
      stdout: (m) => out.push(m),
      stderr: (m) => err.push(m),
    }),
    0,
  );
  assert.deepEqual(JSON.parse(out.join("\n")).rooms.map((r: { id: string }) => r.id), ["r3"]);

  out.length = 0;
  assert.equal(
    await runRoomCliCommand({
      action: "post",
      positional: ["r1"],
      flags: { endpoint: "https://api.example.test", token: "tok", intent: "ACK", summary: "Done", wake: "claude,cursor", invite: "kri_123" },
      fetchImpl: fetcher,
      stdout: (m) => out.push(m),
      stderr: (m) => err.push(m),
    }),
    0,
  );
  assert.deepEqual(calls[5]?.body, { intent: "ACK", summary: "Done", wakeTargets: ["claude", "cursor"], inviteToken: "kri_123" });

  assert.equal(
    await runRoomCliCommand({
      action: "list",
      flags: { endpoint: "https://api.example.test", token: "tok", status: "bogus" },
      fetchImpl: fetcher,
      stdout: (m) => out.push(m),
      stderr: (m) => err.push(m),
    }),
    1,
  );
  assert.equal(err.join("\n").includes("\u2014"), false);
});

test("knot-ai room upload handles batch uploads, files listing, and delete-file", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "knot-sdk-files-"));
  const p1 = path.join(dir, "one.png");
  const p2 = path.join(dir, "two.png");
  fs.writeFileSync(p1, "png-one");
  fs.writeFileSync(p2, "png-two");
  let seq = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = req.url ?? "";
      if (url === "/api/rooms/r1/files") {
        seq += 1;
        const id = `f${seq}`;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          file_id: id,
          upload: { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/put/${id}`, headers: { "content-type": "image/png" } },
        }));
        return;
      }
      if (url.startsWith("/put/")) {
        res.writeHead(200);
        res.end();
        return;
      }
      if (url.endsWith("/complete")) {
        const id = url.split("/")[3]!;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ file: { id, name: `${id}.png`, mimeType: "image/png", kind: "photo", sizeBytes: 7 } }));
        return;
      }
      if (url === "/mcp") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: false, structuredContent: { files: [{ id: "f1" }, { id: "f2" }], files_total: 2 } } }));
        return;
      }
      if (url.endsWith("/delete")) {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ deleted: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => logs.push(args.join(" "));
  try {
    assert.equal(await runRoomFileCommand("upload", ["r1", p1, p2], { endpoint, token: "tok" }), 0);
    const batch = JSON.parse(logs.pop() ?? "{}");
    assert.equal(batch.uploaded, 2);
    assert.equal(batch.files.length, 2);

    assert.equal(await runRoomFileCommand("files", ["r1"], { endpoint, token: "tok" }), 0);
    const listed = JSON.parse(logs.pop() ?? "{}");
    assert.equal(listed.total, 2);

    assert.equal(await runRoomFileCommand("delete-file", ["f1"], { endpoint, token: "tok" }), 0);
    const deleted = JSON.parse(logs.pop() ?? "{}");
    assert.deepEqual(deleted, { file_id: "f1", deleted: true });
  } finally {
    console.log = origLog;
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
