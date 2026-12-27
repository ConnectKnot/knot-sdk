import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { collectLocalMarkdownFiles, parseFlags } from "./cli.js";
import { Mem0CompatClient, ZepCompatClient } from "./compat.js";
import {
  installIdeHooks,
  renderClaudeCodeHooksConfig,
  renderCopilotInstructionsMd,
  renderCopilotMcpConfig,
  renderCursorRuleMdc,
} from "./hooks.js";
import { KnotClient } from "./index.js";

describe("Compat adapters & IDE Turn-0 hooks", () => {
  it("routes Mem0CompatClient add/search/deleteAll cleanly to EnterpriseBrain API", async () => {
    const requests: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      requests.push({ url, method, body });

      if (url.endsWith("/context/upsert")) {
        return new Response(
          JSON.stringify({
            request_id: "r1",
            data: { id: "c1", receipt_id: "c1", subject_id: body?.subjectId, status: "accepted", lineage_role: "active_governing", subject_key: "memory:default", supersedes_id: null, superseded_by_id: null, extracted_spines: [] },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/context/retrieve")) {
        return new Response(
          JSON.stringify({
            request_id: "r2",
            data: {
              subject_id: body?.subjectId,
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

  it("renders and installs --tool copilot (.vscode/mcp.json + .github/copilot-instructions.md) with zero em-dashes and collects it during backfill", () => {
    const mcpCfg = renderCopilotMcpConfig({ mcpUrl: "https://api.connectknot.com/mcp", token: "knot_tok_123" });
    const servers = mcpCfg.servers as { knot: { type: string; url: string; headers?: { Authorization: string } } };
    assert.equal(servers.knot.type, "http");
    assert.equal(servers.knot.url, "https://api.connectknot.com/mcp");
    assert.equal(servers.knot.headers?.Authorization, "Bearer knot_tok_123");

    const instructions = renderCopilotInstructionsMd();
    assert.ok(instructions.includes("get_shared_understanding"));
    assert.ok(instructions.includes("propose_context"));
    assert.equal(instructions.includes("\u2014"), false, "Copilot instructions must contain zero em-dashes");

    const tmp = mkdtempSync(join(tmpdir(), "knot-copilot-test-"));
    try {
      mkdirSync(join(tmp, ".vscode"), { recursive: true });
      writeFileSync(
        join(tmp, ".vscode", "mcp.json"),
        JSON.stringify({ servers: { existing: { type: "stdio", command: "node" } } }),
        "utf8",
      );
      writeFileSync(join(tmp, "README.md"), "# Demo Repo\n", "utf8");

      const installed = installIdeHooks({
        tool: "copilot",
        dir: tmp,
        mcpUrl: "https://api.connectknot.com/mcp",
        token: "knot_tok_123",
      });
      assert.ok(installed.filePath.endsWith(join(".github", "copilot-instructions.md")));
      assert.ok(installed.mcpConfigPath?.endsWith(join(".vscode", "mcp.json")));
      assert.equal(existsSync(installed.filePath), true);
      assert.equal(existsSync(installed.mcpConfigPath!), true);

      const mergedMcp = JSON.parse(readFileSync(installed.mcpConfigPath!, "utf8")) as {
        servers: Record<string, { url?: string; command?: string }>;
      };
      assert.equal(mergedMcp.servers.existing?.command, "node");
      assert.equal(mergedMcp.servers.knot?.url, "https://api.connectknot.com/mcp");

      const collected = collectLocalMarkdownFiles(tmp);
      assert.deepEqual(
        collected.map((f) => f.path),
        ["README.md", ".github/copilot-instructions.md"],
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("preserves empty string flag arguments in parseFlags and rejects --ws-url \"\" with INVALID_WS_URL", () => {
    const parsed = parseFlags(["room-watch", "--ws-url", "", "--client", "antigravity", "--dry-run"]);
    assert.deepEqual(parsed.positional, ["room-watch"]);
    assert.equal(parsed.flags["ws-url"], "");
    assert.equal(parsed.flags.client, "antigravity");
    assert.equal(parsed.flags["dry-run"], "true");

    const cliDistPath = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
    if (existsSync(cliDistPath)) {
      const proc = spawnSync(process.execPath, [cliDistPath, "room-watch", "--ws-url", ""], {
        encoding: "utf8",
      });
      assert.notEqual(proc.status, 0);
      const errJson = JSON.parse(proc.stderr.trim()) as { reason: string; message: string };
      assert.equal(errJson.reason, "INVALID_WS_URL");
      assert.equal(errJson.message, "Missing --ws-url argument.");
    }
  });
});
