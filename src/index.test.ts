import assert from "node:assert/strict";
import { test } from "node:test";
import {
  KnotClient, KnotDevelopmentClient, KnotError,
  compileGitHubPullRequest, compileSeedMarkdown, generatePkcePair,
  parseKnotDropUrl, uploadToKnotDrop, ingestUrlToKnotDrop,
} from "./index";

const secret = `knot_sandbox_${"x".repeat(43)}`;
test("development SDK has a distinct audience, rejects other environment keys and verifies state before exchange", async () => {
  const key = `knot_development_${"y".repeat(43)}`;
  let calls = 0;
  const client = new KnotDevelopmentClient({ secret: key, baseUrl: "https://example.com/api", fetch: async (url, init) => {
    calls++;
    assert.equal(String(url), "https://example.com/api/partner/v1/development/connections/id/context/query");
    assert.equal(init?.redirect, "error");
    return new Response(JSON.stringify({ data: { current: [], history: [], personal_context: [], environment: "development" }, request_id: "safe-id" }));
  } });
  assert.throws(() => new KnotDevelopmentClient({ secret, baseUrl: "https://example.com/api" }));
  assert.throws(() => new KnotClient({ secret: key, baseUrl: "https://example.com/api" }));
  assert.throws(() => client.exchangeConnectCode({ session_id: "id", code: "code", callback_url: "https://example.com/callback", code_verifier: "x".repeat(43), state: "wrong", expected_state: "expected" }));
  assert.equal(calls, 0);
  assert.equal((await client.query("id", { query: "launch" })).environment, "development");
  assert.equal(calls, 1);
});
test("SDK never sends a key to redirects or validates state after a network call", async () => {
  let calls = 0;
  const client = new KnotClient({ secret, baseUrl: "https://example.com/api", fetch: async (_url, init) => {
    calls++;
    assert.equal(init?.redirect, "error");
    return new Response(JSON.stringify({ error: { code: "insufficient_permission", message: "Denied" }, request_id: "safe-id" }), { status: 403 });
  } });
  assert.throws(() => client.exchangeConnectCode({ session_id: "id", code: "code", callback_url: "https://example.com/callback", code_verifier: "x".repeat(43), state: "wrong", expected_state: "expected" }));
  assert.equal(calls, 0);
  await assert.rejects(() => client.query("id", { query: "launch" }), (error: unknown) => error instanceof KnotError && error.code === "insufficient_permission" && error.requestId === "safe-id");
  assert.equal(calls, 1, "permission errors must not retry");
  assert.throws(() => new KnotClient({ secret, baseUrl: "http://example.com/api" }));
  assert.throws(() => new KnotClient({ secret, baseUrl: "https://example.com/wrong-base" }));
});
test("SDK bounded retries preserve input and never claim a timeout saved a contribution", async () => {
  const requests: unknown[] = [];
  const client = new KnotClient({ secret, baseUrl: "https://example.com/api", fetch: async (_url, init) => {
    requests.push(init?.body);
    if (requests.length < 3) throw new Error("Network timeout");
    return new Response(JSON.stringify({ data: { outcome: "accepted", replayed: true }, request_id: "safe-id" }));
  } });
  const input = { idempotency_key: "same-key", kind: "decision" as const, statement: "Synthetic decision" };
  assert.equal((await client.contribute("id", input)).replayed, true);
  assert.equal(requests.length, 3);
  assert.ok(requests.every((request) => request === JSON.stringify(input)));
  let count = 0;
  const unreachable = new KnotClient({ secret, baseUrl: "https://example.com/api", fetch: async () => { count++; throw new Error("Network unavailable"); } });
  await assert.rejects(() => unreachable.contribute("id", input), (error: unknown) => error instanceof KnotError && error.code === "transport_error");
  assert.equal(count, 3);
});

test("production credentials work with default baseUrl and auto-inferred environment", async () => {
  const prodKey = `knot_prod_${"z".repeat(43)}`;
  let capturedUrl = "";
  const client = new KnotClient({
    secret: prodKey,
    fetch: async (url) => {
      capturedUrl = String(url);
      return new Response(JSON.stringify({
        data: { current: [], history: [], personal_context: [], environment: "production" },
        request_id: "prod-req-1",
      }));
    },
  });
  const res = await client.query("conn-123", { query: "tech stack" });
  assert.equal(capturedUrl, "https://production.connectknot.com/api/partner/v1/connections/conn-123/context/query");
  assert.equal(res.environment, "production");
});

test("generatePkcePair creates valid RFC 7636 S256 verifier and challenge", () => {
  const pair = generatePkcePair();
  assert.equal(pair.method, "S256");
  assert.ok(/^[A-Za-z0-9_-]{43,128}$/.test(pair.verifier), "verifier matches PKCE spec");
  assert.ok(/^[A-Za-z0-9_-]{43}$/.test(pair.challenge), "challenge is base64url sha256");
});

test("batchContribute sequentially submits items and changes retrieves history", async () => {
  const itemsSent: string[] = [];
  const client = new KnotClient({
    secret,
    baseUrl: "https://example.com/api",
    fetch: async (url, init) => {
      const urlStr = String(url);
      if (urlStr.includes("/contributions")) {
        const body = JSON.parse(String(init?.body));
        itemsSent.push(body.statement);
        return new Response(JSON.stringify({
          data: { outcome: "accepted", replayed: false },
          request_id: `req-${itemsSent.length}`,
        }));
      }
      if (urlStr.includes("/context/query")) {
        return new Response(JSON.stringify({
          data: {
            current: [],
            history: [{ id: "hist-1", kind: "decision", statement: "Historical item", status: "active", source: "test", created_at: new Date().toISOString(), supersedes_id: null }],
            environment: "sandbox",
          },
          request_id: "req-hist",
        }));
      }
      throw new Error(`Unexpected url: ${urlStr}`);
    },
  });

  const batchResults = await client.batchContribute("conn-abc", [
    { idempotency_key: "k1", kind: "fact", statement: "Fact 1" },
    { idempotency_key: "k2", kind: "decision", statement: "Decision 2" },
  ]);
  assert.equal(batchResults.length, 2);
  assert.deepEqual(itemsSent, ["Fact 1", "Decision 2"]);

  const history = await client.changes("conn-abc");
  assert.equal(history.length, 1);
  assert.equal(history[0].statement, "Historical item");
});

test("compileSeedMarkdown and seedFromMarkdown decompose markdown into classified idempotent contributions", async () => {
  const markdown = [
    "# Architecture Decisions",
    "- Decided to migrate billing webhooks from Stripe v1 to Paddle",
    "- Never store plaintext embeddings without orthogonal rotation",
    "- Prefer concise technical responses with code links",
    "- Primary database runs on Neon Serverless Postgres 16",
  ].join("\n");

  const compiled = compileSeedMarkdown(markdown, { prefix: "Knot Core" });
  assert.equal(compiled.length, 4);
  assert.equal(compiled[0]!.kind, "decision");
  assert.equal(compiled[1]!.kind, "constraint");
  assert.equal(compiled[2]!.kind, "preference");
  assert.equal(compiled[3]!.kind, "project_state");
  assert.ok(compiled.every((item) => item.idempotency_key.startsWith("seed_")));

  const payloads: unknown[] = [];
  const client = new KnotClient({
    secret,
    baseUrl: "https://example.com/api",
    fetch: async (_url, init) => {
      payloads.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({
        data: { outcome: "accepted", replayed: false },
        request_id: "req-seed",
      }));
    },
  });

  const results = await client.seedFromMarkdown("conn-seed", markdown, { prefix: "Knot Core" });
  assert.equal(results.length, 4);
  assert.equal(payloads.length, 4);
});

test("compileGitHubPullRequest and ingestGitHubPullRequest compile merged PRs into decision and constraint atoms", async () => {
  const prInput = {
    repo: "units-studio/knot",
    number: 108,
    title: "Enforce orthogonal rotation on all pgvector embeddings",
    body: [
      "Mitigates Vec2Text inversion attacks across tenant vector stores.",
      "",
      "## Architecture",
      "- Decided to derive per-tenant orthogonal matrices via HKDF-SHA256",
      "- Never persist unrotated embeddings in structured_context_items",
    ].join("\n"),
    mergedAt: "2026-10-20T12:00:00Z",
  };

  const atoms = compileGitHubPullRequest(prInput);
  assert.equal(atoms.length, 3);
  assert.equal(atoms[0]!.kind, "decision");
  assert.ok(atoms[0]!.idempotency_key.startsWith("gh_pr_108_"));
  assert.ok(atoms[0]!.statement.includes("[units-studio/knot PR #108] Decided and merged: Enforce orthogonal rotation"));
  assert.equal(atoms[1]!.kind, "decision");
  assert.equal(atoms[2]!.kind, "constraint");

  const payloads: unknown[] = [];
  const client = new KnotClient({
    secret,
    baseUrl: "https://example.com/api",
    fetch: async (_url, init) => {
      payloads.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({
        data: { outcome: "accepted", replayed: false },
        request_id: "req-pr",
      }));
    },
  });

  const results = await client.ingestGitHubPullRequest("conn-gh", prInput);
  assert.equal(results.length, 3);
  assert.equal(payloads.length, 3);
});

test("multimodal ingestion SDK methods support drops, file uploads, URL ingest, fail-safe errors, receipts, and purge", async () => {
  const parsedDrop = parseKnotDropUrl("https://staging.connectknot.com/drop/d_abc123/kds_secret999");
  assert.deepEqual(parsedDrop, {
    baseUrl: "https://staging.connectknot.com/api",
    dropId: "d_abc123",
    secret: "kds_secret999",
  });

  const seenCalls: Array<{ url: string; method: string; headers: Record<string, string>; bodyType: string }> = [];
  const sampleReceipt = {
    receiptId: "rcp-1",
    sourceId: "src-1",
    dropId: "d_abc123",
    modality: "pdf",
    label: "spec.pdf",
    sha256Hash: "a".repeat(64),
    deduplicated: false,
    shreddedAt: "2026-11-22T00:00:00.000Z",
    shredAuditEventId: "aud-1",
    uploadsRemaining: 4,
    dropStatus: "active",
    coverageSummary: {
      committedCount: 2,
      supersededCount: 0,
      heldBackCount: 0,
      redactedSecretsCount: 0,
      warnings: [],
      unreadableSegments: [],
      shredVerified: true,
    },
    atoms: [],
  };

  const client = new KnotClient({
    apiKey: "oauth-user-token-123",
    baseUrl: "https://staging.connectknot.com/api",
    fetch: async (url, init) => {
      const hdrs = Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
      );
      seenCalls.push({
        url: String(url),
        method: init?.method ?? "GET",
        headers: hdrs,
        bodyType: init?.body instanceof FormData ? "formdata" : typeof init?.body,
      });

      if (String(url).endsWith("/ingest/drops") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            request_id: "r1",
            data: {
              dropId: "d_abc123",
              dropUrl: "https://staging.connectknot.com/drop/d_abc123/kds_secret999",
              apiUploadUrl: "https://staging.connectknot.com/api/ingest/drops/d_abc123/upload",
              apiUrlIngestUrl: "https://staging.connectknot.com/api/ingest/drops/d_abc123/url",
              expiresAt: "2026-11-22T01:00:00.000Z",
              maxUploads: 5,
              uploadsRemaining: 5,
              projectLabel: "Knot",
              entityId: "ent-1",
              sharedKnotId: null,
              curlExample: "curl ...",
              instructions: "Upload here",
            },
          }),
          { status: 201 },
        );
      }

      if (String(url).endsWith("/ingest/url")) {
        return new Response(
          JSON.stringify({
            request_id: "r2",
            slotPreserved: true,
            error: {
              code: "url_auth_required",
              message: "Login wall detected (no upload slot used).",
              nextStep: "Export PDF instead.",
              slotPreserved: true,
            },
          }),
          { status: 422 },
        );
      }

      if (String(url).includes("/ingest/receipts") && init?.method === "GET") {
        return new Response(JSON.stringify({ request_id: "r3", data: { receipts: [] } }), { status: 200 });
      }

      if (String(url).includes("/ingest/receipts/rcp-1") && init?.method === "DELETE") {
        return new Response(
          JSON.stringify({
            request_id: "r4",
            data: {
              receiptId: "rcp-1",
              purged: true,
              alreadyPurged: false,
              retractedItemsCount: 2,
              rejectedProposalsCount: 0,
            },
          }),
          { status: 200 },
        );
      }

      return new Response(JSON.stringify({ request_id: "r5", data: sampleReceipt }), { status: 200 });
    },
  });

  const created = await client.createIngestDrop({
    entityHint: "Knot",
    maxUploads: 5,
    replacesReceiptId: "11111111-1111-1111-1111-111111111111",
  });
  assert.equal(created.dropId, "d_abc123");

  const uploaded = await client.ingestFile({
    file: Buffer.from("# Spec"),
    filename: "spec.md",
    entityHint: "Knot",
    replacesReceiptId: "11111111-1111-1111-1111-111111111111",
  });
  assert.equal(uploaded.receiptId, "rcp-1");
  assert.equal(seenCalls[1]!.bodyType, "formdata");

  await assert.rejects(
    () => client.ingestUrl({ url: "https://private.example.com/doc" }),
    (err: unknown) =>
      err instanceof KnotError &&
      err.code === "url_auth_required" &&
      err.slotPreserved === true &&
      err.nextStep === "Export PDF instead.",
  );

  const receipts = await client.listIngestReceipts({ limit: 10 });
  assert.deepEqual(receipts, []);

  const purged = await client.purgeIngestReceipt("rcp-1");
  assert.equal(purged.purged, true);

  const dropRes = await uploadToKnotDrop({
    dropUrl: "https://staging.connectknot.com/drop/d_abc123/kds_secret999",
    file: Buffer.from("hello"),
    filename: "notes.txt",
    fetcher: async (url, init) => {
      assert.equal(String(url), "https://staging.connectknot.com/api/ingest/drops/d_abc123/upload");
      const h = init?.headers as Record<string, string>;
      assert.equal(h["X-Knot-Drop-Secret"], "kds_secret999");
      return new Response(JSON.stringify({ request_id: "r6", data: sampleReceipt }), { status: 200 });
    },
  });
  assert.equal(dropRes.receiptId, "rcp-1");

  const dropUrlRes = await ingestUrlToKnotDrop({
    dropUrl: "https://staging.connectknot.com/drop/d_abc123/kds_secret999",
    url: "https://docs.example.com/guide",
    fetcher: async (url, init) => {
      assert.equal(String(url), "https://staging.connectknot.com/api/ingest/drops/d_abc123/url");
      const h = init?.headers as Record<string, string>;
      assert.equal(h["X-Knot-Drop-Secret"], "kds_secret999");
      return new Response(JSON.stringify({ request_id: "r7", data: sampleReceipt }), { status: 200 });
    },
  });
  assert.equal(dropUrlRes.receiptId, "rcp-1");
});

test("KnotClient and KnotDevelopmentClient partner room methods target environment-scoped paths without retrying writes", async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const fetcher: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? "GET", body: init?.body ? String(init.body) : undefined });
    const u = String(url);
    if (u.endsWith("/events")) {
      return new Response(JSON.stringify({ request_id: "r1", data: { event: { id: "e1" }, room_status: "running", seq: 2, environment: u.includes("/development/") ? "development" : "sandbox" } }));
    }
    if (u.includes("/rooms/") && init?.method === "GET") {
      return new Response(JSON.stringify({ request_id: "r2", data: { room: { id: "rm-1", events: [], members: [], activeLocks: [] }, environment: u.includes("/development/") ? "development" : "sandbox" } }));
    }
    if (u.endsWith("/rooms") && init?.method === "POST") {
      return new Response(JSON.stringify({ request_id: "r3", data: { room: { id: "rm-1", events: [], members: [], activeLocks: [] }, environment: u.includes("/development/") ? "development" : "sandbox" } }));
    }
    return new Response(JSON.stringify({ request_id: "r4", data: { rooms: [], environment: u.includes("/development/") ? "development" : "sandbox" } }));
  };

  const sbx = new KnotClient({ secret, baseUrl: "https://example.com/api", fetch: fetcher });
  await sbx.listRooms("c1", { status: "active", scope: "personal" });
  await sbx.getRoom("c1", "rm-1", { mode: "delta_from_checkpoint", sinceSeq: 1, limit: 10 });
  await sbx.createRoom("c1", { title: "Sbx", goal: "Goal" });
  await sbx.postRoomEvent("c1", "rm-1", { intent: "ACK", summary: "ok" });

  const dev = new KnotDevelopmentClient({ secret: `knot_development_${"y".repeat(43)}`, baseUrl: "https://example.com/api", fetch: fetcher });
  await dev.listRooms("c2", { sharedKnotId: "sk-1" });
  await dev.getRoom("c2", "rm-2");
  await dev.createRoom("c2", { title: "Dev", goal: "Goal", roomType: "spec" });
  await dev.postRoomEvent("c2", "rm-2", { intent: "CLAIM", summary: "working" });

  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.url}`),
    [
      "GET https://example.com/api/partner/v1/connections/c1/rooms?status=active&scope=personal",
      "GET https://example.com/api/partner/v1/connections/c1/rooms/rm-1?mode=delta_from_checkpoint&sinceSeq=1&limit=10",
      "POST https://example.com/api/partner/v1/connections/c1/rooms",
      "POST https://example.com/api/partner/v1/connections/c1/rooms/rm-1/events",
      "GET https://example.com/api/partner/v1/development/connections/c2/rooms?sharedKnotId=sk-1",
      "GET https://example.com/api/partner/v1/development/connections/c2/rooms/rm-2",
      "POST https://example.com/api/partner/v1/development/connections/c2/rooms",
      "POST https://example.com/api/partner/v1/development/connections/c2/rooms/rm-2/events",
    ],
  );
  let writeAttempts = 0;
  const failing = new KnotDevelopmentClient({
    secret: `knot_development_${"y".repeat(43)}`,
    baseUrl: "https://example.com/api",
    fetch: async () => { writeAttempts++; throw new Error("down"); },
  });
  await assert.rejects(() => failing.postRoomEvent("c2", "rm-2", { intent: "ACK", summary: "x" }), { code: "transport_error" });
  assert.equal(writeAttempts, 1);
});




