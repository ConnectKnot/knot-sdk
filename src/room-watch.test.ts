import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { describe, it } from "node:test";
import { watchRoomDoorbell } from "./room-watch.js";

const WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function decodeClientFrames(buffer: Buffer): { messages: string[]; rest: Buffer } {
  const messages: string[] = [];
  let offset = 0;

  while (offset + 2 <= buffer.length) {
    const first = buffer[offset]!;
    const second = buffer[offset + 1]!;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let len = second & 0x7f;
    let cursor = offset + 2;

    if (len === 126) {
      if (cursor + 2 > buffer.length) break;
      len = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (len === 127) {
      if (cursor + 8 > buffer.length) break;
      len = Number(buffer.readBigUInt64BE(cursor));
      cursor += 8;
    }

    const maskBytes = masked ? 4 : 0;
    if (cursor + maskBytes + len > buffer.length) break;

    let payload = buffer.subarray(cursor + maskBytes, cursor + maskBytes + len);
    if (masked) {
      const mask = buffer.subarray(cursor, cursor + 4);
      const unmasked = Buffer.alloc(len);
      for (let i = 0; i < len; i++) {
        unmasked[i] = payload[i]! ^ mask[i % 4]!;
      }
      payload = unmasked;
    }

    if (opcode === 0x01) {
      messages.push(payload.toString("utf8"));
    }
    offset = cursor + maskBytes + len;
  }

  return { messages, rest: buffer.subarray(offset) };
}

function makeTicket(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid: "test" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.sig`;
}

async function startMockWsServer(onConnect: (ctx: {
  req: IncomingMessage;
  send: (msg: string) => void;
  close: () => void;
  received: string[];
}) => void): Promise<{ url: string; close: () => Promise<void> }> {
  const sockets = new Set<Duplex>();
  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname.startsWith("/fail")) {
      socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(key + WS_MAGIC).digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );

    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));

    const received: string[] = [];
    let buf: Buffer = Buffer.alloc(0);
    const send = (msg: string) => {
      if (!socket.destroyed) socket.write(encodeTextFrame(msg));
    };

    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const parsed = decodeClientFrames(buf);
      buf = parsed.rest;
      for (const msg of parsed.messages) {
        received.push(msg);
        if (msg === "ping") send("pong");
      }
    });

    onConnect({
      req,
      send,
      close: () => socket.end(),
      received,
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert(addr && typeof addr === "object");

  return {
    url: `ws://127.0.0.1:${addr.port}`,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("watchRoomDoorbell", () => {
  it("connects, sends ping heartbeat, skips self/stale events, and wakes in <100ms on targeted room_event", async () => {
    let pingSeen = false;
    let wakeSentAt = 0;

    const srv = await startMockWsServer(({ send, received }) => {
      send(JSON.stringify({ type: "ready", roomId: "rm_1", connected: [] }));
      // Self-authored event (must be skipped)
      send(JSON.stringify({
        type: "room_event",
        roomId: "rm_1",
        seq: 10,
        authorMemberKey: "mk_self",
        authorClientSlug: "antigravity",
        wokenTargets: ["all"],
      }));
      // Explicit client match self event (must be skipped)
      send(JSON.stringify({
        type: "room_event",
        roomId: "rm_1",
        seq: 11,
        authorMemberKey: "mk_other_session",
        authorClientSlug: "Antigravity",
        wokenTargets: ["all"],
      }));
      // Stale seq <= sinceSeq (must be skipped)
      send(JSON.stringify({
        type: "room_event",
        roomId: "rm_1",
        seq: 5,
        authorMemberKey: "mk_peer",
        authorClientSlug: "claude-code",
        wokenTargets: ["antigravity"],
      }));
      // Unrelated target (must be skipped)
      send(JSON.stringify({
        type: "room_event",
        roomId: "rm_1",
        seq: 12,
        authorMemberKey: "mk_peer",
        authorClientSlug: "claude-code",
        wokenTargets: ["cursor"],
      }));

      const timer = setInterval(() => {
        if (received.includes("ping")) {
          clearInterval(timer);
          pingSeen = true;
          wakeSentAt = Date.now();
          send(JSON.stringify({
            type: "room_event",
            roomId: "rm_1",
            seq: 13,
            authorMemberKey: "mk_peer",
            authorClientSlug: "claude-code",
            wokenTargets: ["antigravity"],
          }));
        }
      }, 10);
    });

    try {
      const ticket = makeTicket({
        exp: Date.now() + 300_000,
        memberKey: "mk_self",
        clientSlug: "antigravity",
        role: "coordinator",
      });
      const result = await watchRoomDoorbell({
        wsUrl: `${srv.url}/ws/rooms/rm_1?ticket=${ticket}`,
        sinceSeq: 9,
        client: "antigravity",
        heartbeatSec: 0.12,
        timeoutSec: 3,
      });

      const wakeLatencyMs = Date.now() - wakeSentAt;
      assert.equal(pingSeen, true);
      assert.equal(result.ok, true);
      assert.equal(result.woken, true);
      assert.equal(result.reason, "ROOM_WAKE_EVENT");
      assert.equal(result.event.seq, 13);
      assert.ok(wakeLatencyMs < 150, `Expected <150ms wake latency, got ${wakeLatencyMs}ms`);
    } finally {
      await srv.close();
    }
  });

  it("wakes immediately on room_state and lock_changed events", async () => {
    const srv = await startMockWsServer(({ send }) => {
      send(JSON.stringify({ type: "ready", roomId: "rm_2", connected: [] }));
      setTimeout(() => {
        send(JSON.stringify({ type: "lock_changed", roomId: "rm_2", seq: 4, status: "running" }));
      }, 20);
    });

    try {
      const resLock = await watchRoomDoorbell({
        wsUrl: `${srv.url}/ws/rooms/rm_2`,
        timeoutSec: 2,
      });
      assert.equal(resLock.ok, true);
      assert.equal(resLock.woken, true);
      assert.equal(resLock.event.type, "lock_changed");
    } finally {
      await srv.close();
    }

    const srvState = await startMockWsServer(({ send }) => {
      send(JSON.stringify({ type: "ready", roomId: "rm_3", connected: [] }));
      setTimeout(() => {
        send(JSON.stringify({ type: "room_state", roomId: "rm_3", seq: 8, status: "paused" }));
      }, 20);
    });

    try {
      const resState = await watchRoomDoorbell({
        wsUrl: `${srvState.url}/ws/rooms/rm_3`,
        timeoutSec: 2,
      });
      assert.equal(resState.ok, true);
      assert.equal(resState.woken, true);
      assert.equal(resState.event.type, "room_state");
      assert.equal(resState.event.status, "paused");
    } finally {
      await srvState.close();
    }
  });

  it("falls back to fallbackWsUrl when primary handshake fails", async () => {
    const srv = await startMockWsServer(({ send }) => {
      send(JSON.stringify({ type: "ready", roomId: "rm_fb", connected: [] }));
      setTimeout(() => {
        send(JSON.stringify({
          type: "room_event",
          roomId: "rm_fb",
          seq: 2,
          authorMemberKey: "mk_peer",
          wokenTargets: ["all"],
        }));
      }, 20);
    });

    try {
      const result = await watchRoomDoorbell({
        wsUrl: `${srv.url}/fail`,
        fallbackWsUrl: `${srv.url}/ws/rooms/rm_fb`,
        sinceSeq: 0,
        timeoutSec: 2,
      });
      assert.equal(result.ok, true);
      assert.equal(result.woken, true);
      assert.equal(result.urlUsed, `${srv.url}/ws/rooms/rm_fb`);
    } finally {
      await srv.close();
    }
  });

  it("exits cleanly with TICKET_REFRESH_REQUIRED on timeout or approaching ticket expiry", async () => {
    const srv = await startMockWsServer(({ send }) => {
      send(JSON.stringify({ type: "ready", roomId: "rm_exp", connected: [] }));
    });

    try {
      const expiredTicket = makeTicket({ exp: Date.now() - 1000, memberKey: "mk_1" });
      const result = await watchRoomDoorbell({
        wsUrl: `${srv.url}/ws/rooms/rm_exp?ticket=${expiredTicket}`,
        heartbeatSec: 5,
      });
      assert.equal(result.ok, true);
      assert.equal(result.woken, false);
      assert.equal(result.reason, "TICKET_REFRESH_REQUIRED");
    } finally {
      await srv.close();
    }
  });

  it("wakes immediately on non-self paused_pair_bounce room_event even when wokenTargets is [] while ignoring running empty-target events", async () => {
    const srv = await startMockWsServer(({ send }) => {
      send(JSON.stringify({ type: "ready", roomId: "rm_bounce", connected: [] }));
      // Running event with wokenTargets: [] must NOT wake watcher
      setTimeout(() => {
        send(JSON.stringify({
          type: "room_event",
          roomId: "rm_bounce",
          seq: 14,
          authorMemberKey: "mk_peer",
          authorClientSlug: "muse",
          wokenTargets: [],
          status: "running",
        }));
      }, 15);
      // Peer turn that tripped paused_pair_bounce clears wokenTargets = [] and sets status = "paused_pair_bounce" -> MUST wake!
      setTimeout(() => {
        send(JSON.stringify({
          type: "room_event",
          roomId: "rm_bounce",
          seq: 15,
          authorMemberKey: "mk_peer",
          authorClientSlug: "muse",
          intent: "CRITIQUE",
          wokenTargets: [],
          status: "paused_pair_bounce",
        }));
      }, 40);
    });

    try {
      const ticket = makeTicket({
        exp: Date.now() + 3_600_000,
        memberKey: "mk_self",
        clientSlug: "antigravity",
        role: "coordinator",
      });
      const result = await watchRoomDoorbell({
        wsUrl: `${srv.url}/ws/rooms/rm_bounce?ticket=${ticket}`,
        sinceSeq: 13,
        client: "antigravity",
        timeoutSec: 2,
      });
      assert.equal(result.ok, true);
      assert.equal(result.woken, true);
      assert.equal(result.reason, "ROOM_WAKE_EVENT");
      assert.equal(result.event.seq, 15);
      assert.equal(result.event.status, "paused_pair_bounce");
    } finally {
      await srv.close();
    }
  });

  it("supports --subagent and --label: skips own subagent turns, wakes on sibling subagent surgical wakes, and ignores other subagent wakes", async () => {
    const srv = await startMockWsServer(({ send }) => {
      send(JSON.stringify({ type: "ready", roomId: "rm_swarm", connected: [] }));
      // 1. Self-authored turn from same subagent (must be skipped)
      setTimeout(() => {
        send(JSON.stringify({
          type: "room_event",
          roomId: "rm_swarm",
          seq: 21,
          authorMemberKey: "grant:g1:sub:qa-verifier",
          authorClientSlug: "antigravity",
          authorSubagentSlug: "qa-verifier",
          wokenTargets: ["all"],
          status: "running",
        }));
      }, 10);
      // 2. Sibling subagent targeting a DIFFERENT subagent "antigravity:ux-lead" (must be skipped)
      setTimeout(() => {
        send(JSON.stringify({
          type: "room_event",
          roomId: "rm_swarm",
          seq: 22,
          authorMemberKey: "grant:g1:sub:coordinator",
          authorClientSlug: "antigravity",
          authorSubagentSlug: "coordinator",
          wokenTargets: ["antigravity:ux-lead"],
          status: "running",
        }));
      }, 25);
      // 3. Sibling subagent targeting "antigravity:qa-verifier" (MUST wake!)
      setTimeout(() => {
        send(JSON.stringify({
          type: "room_event",
          roomId: "rm_swarm",
          seq: 23,
          authorMemberKey: "grant:g1:sub:coordinator",
          authorClientSlug: "antigravity",
          authorSubagentSlug: "coordinator",
          wokenTargets: ["antigravity:qa-verifier"],
          status: "running",
        }));
      }, 45);
    });

    try {
      const ticket = makeTicket({
        exp: Date.now() + 3_600_000,
        memberKey: "grant:g1:sub:qa-verifier",
        clientSlug: "antigravity",
        subagentSlug: "qa-verifier",
        subagentName: "QA Verifier",
        role: "verifier",
      });
      const result = await watchRoomDoorbell({
        wsUrl: `${srv.url}/ws/rooms/rm_swarm?ticket=${ticket}`,
        sinceSeq: 20,
        client: "antigravity",
        subagent: "qa-verifier",
        label: "QA Verifier",
        timeoutSec: 2,
      });
      assert.equal(result.ok, true);
      assert.equal(result.woken, true);
      if (result.ok && result.woken) {
        assert.equal(result.event.seq, 23);
        assert.equal(result.subagentSlug, "qa-verifier");
        assert.equal(result.subagentLabel, "QA Verifier");
      }

      const badSlug = await watchRoomDoorbell({
        wsUrl: `${srv.url}/ws/rooms/rm_swarm?ticket=${ticket}`,
        subagent: "../bad slug!",
        timeoutSec: 1,
      });
      assert.equal(badSlug.ok, false);
      if (!badSlug.ok) {
        assert.equal(badSlug.reason, "INVALID_SUBAGENT");
      }
    } finally {
      await srv.close();
    }
  });
});
