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
