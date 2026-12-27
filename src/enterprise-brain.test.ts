import assert from "node:assert/strict";
import { test } from "node:test";
import { KnotClient } from "./index";

test("EnterpriseBrain & Quickstart Track B snippets instantiate cleanly and call /v1 endpoints with VPC URLs and dynamic credentials", async () => {
  const calls: Array<{ url: string; method: string; auth: string | null; domain: string | null; body: any }> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({
      url,
      method: init?.method ?? "GET",
      auth: headers.get("authorization"),
      domain: headers.get("x-knot-domain"),
      body,
    });

    if (url.endsWith("/context/upsert")) {
      return new Response(
        JSON.stringify({
          request_id: "req-up-1",
          data: {
            id: "doc_9f82a",
            receipt_id: "doc_9f82a",
            subject_id: body.subjectId ?? body.namespace,
            event_seq: 12,
            status: "accepted",
            lineage_role: "active_governing",
            subject_key: body.entityKey ?? "checkout-retry-policy",
            supersedes_id: "doc_3b19c",
            superseded_by_id: null,
            extracted_spines: ["ENG-4821", "PR-914"],
            deduplicated_messages: 1,
            cursor: "cur_12_sig",
          },
        }),
        { status: 200 },
      );
    }

    if (url.endsWith("/context/retrieve")) {
      return new Response(
        JSON.stringify({
          request_id: "req-q-1",
          data: {
            subject_id: body.subjectId ?? body.namespace,
            namespace: body.namespace ?? body.subjectId,
            mode: body.mode ?? "one-shot",
            as_of: body.asOf ?? null,
            active_state: [{ id: "doc_9f82a", content: "SMS-only updates", domain: "servicing" }],
            active_governing: [{ id: "doc_9f82a", content: "max 3 retries", domain: "servicing" }],
            historical_prior: [],
            changed_since_last_read: [{ version: "v2", channel: "voice_agent", delta: "SMS-only set" }],
            contested_observations: [],
            compiled_context: "[ACTIVE GOVERNING RECORD] ...",
            next_cursor: "cur_13_sig",
          },
        }),
        { status: 200 },
      );
    }

    if (url.includes("/subjects/") && url.includes("/lineage")) {
      return new Response(
        JSON.stringify({
          request_id: "req-lin-1",
          data: { subject_id: "tok_sub_89412", entity_key: "trip:tyo-12:flight_out", versions: [] },
        }),
        { status: 200 },
      );
    }

    if (url.endsWith("/events/ingest")) {
      return new Response(
        JSON.stringify({
          request_id: "req-ing-1",
          data: {
            id: "doc_inc_4092",
            status: "accepted",
            lineage_role: "active_governing",
            subject_key: "incident-4092-checkout-retry-storm",
            supersedes_id: null,
            superseded_by_id: null,
            extracted_spines: ["INC-4092", "ENG-4821", "PR-914"],
            deduplicated_messages: 14,
            replayed: false,
          },
        }),
        { status: 200 },
      );
    }

    if (url.endsWith("/key") && init?.method === "DELETE") {
      return new Response(
        JSON.stringify({ request_id: "req-erase-1", data: { erased: true, subject_id: "tok_sub_89412" } }),
        { status: 200 },
      );
    }

    return new Response("{}", { status: 404 });
  };

  // Exact snippet from /enterprise-brain (arbitrary HTTPS VPC /v1 URL + credential + domain)
  let tokenCounter = 0;
  const ebClient = new KnotClient({
    baseUrl: "https://knot.internal.corp/v1",
    credential: async () => `jwt_tok_${++tokenCounter}`,
    domain: "servicing",
    fetch: mockFetch,
  });

  const commitRes = await ebClient.commit({
    subjectId: "tok_sub_89412",
    eventId: "evt_call_90182",
    category: "case.constraint",
    content: "Customer requested SMS-only updates after Tier-2 escalation.",
    supersedes: ["K1:4f9a"],
    provenance: { channel: "voice_agent", actor: "agent_v4", occurredAt: "2026-11-20T18:12:00Z" },
  });
  assert.equal(commitRes.status, "accepted");
  assert.equal(calls[0]!.url, "https://knot.internal.corp/v1/context/upsert");
  assert.equal(calls[0]!.auth, "Bearer jwt_tok_1");
  assert.equal(calls[0]!.domain, "servicing");

  const queryRes = await ebClient.query({
    subjectId: "tok_sub_89412",
    query: "active case decisions",
    scopes: ["servicing", "billing", "preferences"],
    sinceCursor: "cur_chat_1804",
    asOf: "2026-11-20T18:15:00Z",
  });
  assert.equal(queryRes.changed_since_last_read.length, 1);
  assert.equal(calls[1]!.url, "https://knot.internal.corp/v1/context/retrieve");
  assert.equal(calls[1]!.auth, "Bearer jwt_tok_2");

  const linRes = await ebClient.getLineage("tok_sub_89412", { entityKey: "trip:tyo-12:flight_out" });
  assert.equal(linRes.entity_key, "trip:tyo-12:flight_out");
  assert.equal(
    calls[2]!.url,
    "https://knot.internal.corp/v1/subjects/tok_sub_89412/lineage?entityKey=trip%3Atyo-12%3Aflight_out",
  );

  // Exact snippet from /quickstart Track B (apiKey + namespace + mode + ingestWebhook)
  const qsClient = new KnotClient({
    apiKey: "knot_svc_default_abc123",
    baseUrl: "https://knot.internal.corp/v1",
    fetch: mockFetch,
  });

  const receipt = await qsClient.commit({
    namespace: "prod-checkout-service",
    source: "adr",
    kind: "decision",
    observedAt: "2026-10-25T18:30:00Z",
    content: "Checkout retry policy updated: max 3 retries with jittered exponential backoff (cap 8s).",
    sweepMode: "deep",
  });
  assert.equal(receipt.lineage_role, "active_governing");

  const state = await qsClient.query({
    namespace: "prod-checkout-service",
    query: "current retry policy",
    mode: "one-shot",
  });
  assert.ok(state.compiled_context.includes("[ACTIVE GOVERNING RECORD]"));

  const ingestReceipt = await qsClient.ingestWebhook({
    namespace: "prod-checkout-service",
    provider: "pagerduty",
    eventType: "incident.resolved",
    observedAt: "2026-10-25T19:05:00Z",
    threadId: "C07KNOTINC-172988",
    payload: {
      incident_key: "INC-4092",
      title: "Checkout retry storm mitigated via PR-914 (ENG-4821)",
    },
  });
  assert.deepEqual(ingestReceipt.extracted_spines, ["INC-4092", "ENG-4821", "PR-914"]);

  const eraseRes = await ebClient.eraseSubjectKey("tok_sub_89412");
  assert.equal(eraseRes.erased, true);
});
