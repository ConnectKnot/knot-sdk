import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Mem0CompatClient, ZepCompatClient } from "./compat.js";
import { installIdeHooks, renderClaudeCodeHooksConfig, renderCursorRuleMdc } from "./hooks.js";
import { KnotClient } from "./index.js";

describe("Compat adapters & IDE Turn-0 hooks", () => {
  it("routes Mem0CompatClient add/search/deleteAll cleanly to EnterpriseBrain API", async () => {
    const requests: Array<{ url: string; method: string; body?: any }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ url, method, body });

      if (url.endsWith("/context/upsert")) {
        return new Response(
          JSON.stringify({
            request_id: "r1",
            data: { id: "c1", receipt_id: "c1", subject_id: body.subjectId, status: "accepted", lineage_role: "active_governing", subject_key: "memory:default", supersedes_id: null, superseded_by_id: null, extracted_spines: [] },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/context/retrieve")) {
        return new Response(
          JSON.stringify({
            request_id: "r2",
            data: {
              subject_id: body.subjectId,
              namespace: "default",
              mode: "one-shot",
              as_of: null,
              active_state: [{ id: "c1", domain: "servicing", content: "SMS callback preferred", version: "v2", score: 0.99 }],
              active_governing: [],
              historical_prior: [],
              changed_since_last_read: [],
              contested_observations: [],
              compiled_context: "SMS callback preferred",
              next_cursor: "cur_1_abc",
            },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ request_id: "r3", data: { erased: true, subject_id: "usr_42", elapsed_ms: 4 } }),
        { status: 200 },
      );
    };

    const knot = new KnotClient({ baseUrl: "https://knot.internal.corp/v1", credential: "tok_test", domain: "servicing", fetch: mockFetch });
    const mem0 = new Mem0CompatClient(knot);
    const zep = new ZepCompatClient(knot);

    const added = await mem0.add([{ role: "user", content: "Prefer SMS alerts." }], { user_id: "usr_42" });
    assert.equal(added.lineage_role, "active_governing");

    const searched = await mem0.search("callback preference", { user_id: "usr_42" });
    assert.equal(searched.results[0]?.memory, "SMS callback preferred");

    const sessionRes = await zep.getMemory("usr_42", { query: "callback" });
    assert.equal(sessionRes.next_cursor, "cur_1_abc");

    const erased = await mem0.deleteAll({ user_id: "usr_42" });
    assert.equal(erased.erased, true);
    assert.equal(requests.some((r) => r.method === "DELETE" && r.url.endsWith("/subjects/usr_42/key")), true);
  });

  it("renders and installs Turn-0 Claude Code hooks and Cursor rules safely", () => {
    const claudeCfg = renderClaudeCodeHooksConfig({ mcpUrl: "http://127.0.0.1:8080/mcp", token: "knot_mcp_abc" });
    const hooks = claudeCfg.hooks as Record<string, unknown>;
    assert.ok(Array.isArray(hooks.SessionStart));
    assert.ok(Array.isArray(hooks.Stop));

    const cursorRule = renderCursorRuleMdc();
    assert.ok(cursorRule.includes("get_shared_understanding"));
    assert.ok(cursorRule.includes("propose_context"));

    const tmp = mkdtempSync(join(tmpdir(), "knot-hooks-test-"));
    try {
      const installed = installIdeHooks({ tool: "claude", dir: tmp, mcpUrl: "http://127.0.0.1:8080/mcp", token: "knot_mcp_abc" });
      const written = JSON.parse(readFileSync(installed.filePath, "utf8")) as { mcpServers: { knot: { url: string } } };
      assert.equal(written.mcpServers.knot.url, "http://127.0.0.1:8080/mcp");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
