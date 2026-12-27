import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { installIdeHooks } from "./hooks.js";

function withSettings(content: string, run: (dir: string, file: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "knot-hooks-"));
  try {
    const file = join(dir, ".claude", "settings.local.json");
    mkdirSync(join(dir, ".claude"));
    writeFileSync(file, content);
    run(dir, file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("Claude hook install keeps the user's hooks and does not duplicate Knot's", () => {
  const own = { matcher: "", hooks: [{ type: "command", command: "echo mine" }] };
  withSettings(JSON.stringify({ model: "x", hooks: { SessionStart: [own] } }), (dir, file) => {
    installIdeHooks({ tool: "claude", dir, mcpUrl: "https://one.test/mcp" });
    installIdeHooks({ tool: "claude", dir, mcpUrl: "https://two.test/mcp" });
    const saved = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(saved.model, "x");
    assert.equal(saved.hooks.SessionStart.length, 2);
    assert.deepEqual(saved.hooks.SessionStart[0], own);
    assert.match(saved.hooks.SessionStart[1].hooks[0].command, /two\.test/);
    assert.equal(saved.hooks.Stop.length, 1);
  });
});

test("Claude hook install leaves an unreadable settings file unchanged", () => {
  const broken = '{"model":"x", // comment\n}';
  withSettings(broken, (dir, file) => {
    assert.throws(() => installIdeHooks({ tool: "claude", dir, mcpUrl: "https://one.test/mcp" }), /not valid JSON/);
    assert.equal(readFileSync(file, "utf8"), broken);
  });
});

test("Copilot install keeps the user's instructions and refreshes Knot's section", () => {
  const dir = mkdtempSync(join(tmpdir(), "knot-hooks-"));
  try {
    const file = join(dir, ".github", "copilot-instructions.md");
    mkdirSync(join(dir, ".github"));
    writeFileSync(file, "# Our rules\n\nUse tabs.\n");
    installIdeHooks({ tool: "copilot", dir, mcpUrl: "https://one.test/mcp" });
    const first = readFileSync(file, "utf8");
    installIdeHooks({ tool: "copilot", dir, mcpUrl: "https://one.test/mcp" });
    assert.ok(first.startsWith("# Our rules\n\nUse tabs.\n"));
    assert.match(first, /Knot Continuity Instructions/);
    assert.equal(readFileSync(file, "utf8"), first);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Copilot install leaves an unreadable MCP config unchanged", () => {
  const dir = mkdtempSync(join(tmpdir(), "knot-hooks-"));
  try {
    const file = join(dir, ".vscode", "mcp.json");
    mkdirSync(join(dir, ".vscode"));
    writeFileSync(file, "{ // comment");
    assert.throws(() => installIdeHooks({ tool: "copilot", dir, mcpUrl: "https://one.test/mcp" }), /not valid JSON/);
    assert.equal(readFileSync(file, "utf8"), "{ // comment");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
