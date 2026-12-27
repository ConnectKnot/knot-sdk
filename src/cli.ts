#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { installIdeHooks, renderClaudeCodeHooksConfig, renderCursorRuleMdc, renderWindsurfRuleMd, type SupportedIdeTool } from "./hooks.js";

function parseFlags(argv: string[]): { positional: string[]; flags: Record<string, string> } {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = "true";
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function collectLocalMarkdownFiles(rootDir: string, maxFiles = 15): Array<{ path: string; content: string }> {
  const out: Array<{ path: string; content: string }> = [];
  const readmePath = join(rootDir, "README.md");
  if (existsSync(readmePath) && statSync(readmePath).isFile()) {
    out.push({ path: "README.md", content: readFileSync(readmePath, "utf8").slice(0, 60_000) });
  }

  const walkDirs = [join(rootDir, "docs"), join(rootDir, "adr")];
  for (const base of walkDirs) {
    if (!existsSync(base) || out.length >= maxFiles) continue;
    const queue = [base];
    while (queue.length > 0 && out.length < maxFiles) {
      const current = queue.shift()!;
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        if (out.length >= maxFiles) break;
        const full = join(current, entry.name);
        if (entry.isDirectory()) {
          queue.push(full);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
          out.push({
            path: relative(rootDir, full),
            content: readFileSync(full, "utf8").slice(0, 40_000),
          });
        }
      }
    }
  }
  return out;
}

function collectMergedPullCommits(rootDir: string, days: number, maxItems = 40): Array<{ number: number; title: string; body: string; mergedAt?: string }> {
  try {
    const raw = execFileSync(
      "git",
      ["log", "--merges", `--since=${days} days ago`, `-n`, String(maxItems), "--format=%H%x1f%cI%x1f%s%x1f%b%x1e"],
      { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    const records = raw.split("\x1e").filter((r) => r.trim().length > 0);
    return records.map((rec, idx) => {
      const [hash, dateIso, subject, body] = rec.split("\x1f");
      const prMatch = `${subject ?? ""} ${body ?? ""}`.match(/#(\d+)/);
      return {
        number: prMatch ? Number(prMatch[1]) : idx + 1,
        title: (subject ?? hash ?? "Merge commit").trim(),
        body: (body ?? "").trim(),
        mergedAt: dateIso?.trim() || undefined,
      };
    });
  } catch {
    return [];
  }
}

async function runCli(): Promise<void> {
  const { positional, flags } = parseFlags(process.argv.slice(2));
  const command = positional[0];

  if (command === "hooks") {
    const action = positional[1] ?? "print";
    const tool = (flags.tool as SupportedIdeTool | undefined) ?? "claude";
    if (!["claude", "cursor", "windsurf"].includes(tool)) {
      console.error("Unsupported --tool. Use claude, cursor, or windsurf.");
      process.exit(1);
    }
    const mcpUrl = flags.url ?? "https://api.connectknot.com/mcp";
    const token = flags.token;

    if (action === "install") {
      const dir = resolve(flags.dir ?? ".");
      const res = installIdeHooks({ tool, dir, mcpUrl, token });
      console.log(`Installed ${tool} Turn-0 hook at ${res.filePath}`);
      return;
    }

    if (tool === "claude") {
      console.log(JSON.stringify(renderClaudeCodeHooksConfig({ mcpUrl, token }), null, 2));
    } else if (tool === "cursor") {
      console.log(renderCursorRuleMdc());
    } else {
      console.log(renderWindsurfRuleMd());
    }
    return;
  }

  if (command === "backfill") {
    const dir = resolve(flags.dir ?? ".");
    const rawUrl = (flags.url ?? "").replace(/\/+$/, "");
    const token = flags.token ?? "";
    const orgId = flags.org;
    const subjectId = flags.subject;
    const domain = flags.domain;
    const days = Number(flags.days ?? 90);

    if (!rawUrl || !token) {
      console.error("Usage: knot-ai backfill --dir . --url <origin> --token <token> (--org <orgId> | --subject <subjectId>)");
      process.exit(1);
    }
    if (!orgId && !subjectId) {
      console.error("Provide either --org <orgId> (Organizations mode) or --subject <subjectId> (EnterpriseBrain mode).");
      process.exit(1);
    }

    const files = collectLocalMarkdownFiles(dir);
    const pullRequests = collectMergedPullCommits(dir, Number.isFinite(days) ? days : 90);

    const endpoint = orgId
      ? `${rawUrl}/api/orgs/${encodeURIComponent(orgId)}/connectors/backfill`
      : `${rawUrl}/v1/backfill/markdown_bundle`;

    const resp = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        ...(domain ? { "X-Knot-Domain": domain } : {}),
      },
      body: JSON.stringify({
        provider: "markdown_bundle",
        days,
        ...(subjectId ? { subjectId } : {}),
        ...(domain ? { domain } : {}),
        files,
        pullRequests,
      }),
    });

    const payload = (await resp.json()) as unknown;
    if (!resp.ok) {
      console.error(JSON.stringify(payload, null, 2));
      process.exit(1);
    }
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  console.log(`knot-ai CLI (@knot-ai/sdk)
Commands:
  hooks print|install --tool <claude|cursor|windsurf> [--dir .] [--url <mcpUrl>] [--token <token>]
  backfill --dir . --url <origin> --token <token> [--org <orgId> | --subject <subjectId>] [--days 90]`);
}

runCli().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
