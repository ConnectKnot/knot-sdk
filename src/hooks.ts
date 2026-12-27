import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type SupportedIdeTool = "claude" | "cursor" | "windsurf" | "copilot";

export interface HookRenderOptions {
  mcpUrl: string;
  token?: string;
}

export function renderClaudeCodeHooksConfig(options: HookRenderOptions): Record<string, unknown> {
  const mcpUrl = options.mcpUrl.trim();
  const headers = options.token ? { Authorization: `Bearer ${options.token}` } : undefined;

  const sessionStartCmd =
    "node -e \"fetch(process.env.KNOT_MCP_URL,{method:'POST',headers:{'content-type':'application/json','authorization':'Bearer '+(process.env.KNOT_MCP_TOKEN||'')},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_shared_understanding',arguments:{limit:12}}}),signal:AbortSignal.timeout(3000)}).then(r=>r.json()).then(d=>console.log(JSON.stringify(d.result||{}))).catch(()=>process.exit(0))\"";

  return {
    mcpServers: {
      knot: {
        url: mcpUrl,
        ...(headers ? { headers } : {}),
      },
    },
    hooks: {
      SessionStart: [
        {
          matcher: "",
          hooks: [
            {
              type: "command",
              command: `KNOT_MCP_URL=${JSON.stringify(mcpUrl)} KNOT_MCP_TOKEN=${JSON.stringify(options.token ?? "")} ${sessionStartCmd}`,
              timeout: 4,
            },
          ],
        },
      ],
      Stop: [
        {
          matcher: "",
          hooks: [
            {
              type: "command",
              command:
                "printf '[Knot] If this session established a durable decision or constraint, save it via propose_context.\\n'",
              timeout: 2,
            },
          ],
        },
      ],
    },
  };
}

export function renderCursorRuleMdc(): string {
  return `---
description: Sync active architecture decisions and constraints with Knot at turn 0 and after decisions change.
globs:
alwaysApply: true
---

1. Before editing code in a new chat or task, call the Knot MCP tool \`get_shared_understanding\` or \`get_relevant_context\`.
2. When an architectural decision, constraint, or API contract changes, call \`propose_context\` with a stable \`subject_key\` and say how it relates: \`supersedes_context_id\` when it replaces an item, \`coexists: true\` when it stands beside one, \`new_subject: true\` when it replaces nothing.
3. Never commit secrets, passwords, or payment card numbers to Knot context.
`;
}

export function renderWindsurfRuleMd(): string {
  return `# Knot Workspace Continuity

1. At the start of a task, call Knot MCP \`get_shared_understanding\` or \`get_relevant_context\` for active team decisions.
2. When you finalize a decision, save it via \`propose_context\`. To replace an earlier choice, pass its id as \`supersedes_context_id\`; for something new, set \`new_subject: true\`.
3. Never write credentials, API tokens, or raw PII into Knot context.
`;
}

export function renderCopilotMcpConfig(options: HookRenderOptions): Record<string, unknown> {
  const mcpUrl = options.mcpUrl.trim();
  const headers = options.token ? { Authorization: `Bearer ${options.token}` } : undefined;
  return {
    servers: {
      knot: {
        type: "http",
        url: mcpUrl,
        ...(headers ? { headers } : {}),
      },
    },
  };
}

export function renderCopilotInstructionsMd(): string {
  return `# Knot Continuity Instructions

1. At Turn 0 of a new task or chat, call the Knot MCP tool \`get_shared_understanding\` or \`get_relevant_context\` to load active architectural decisions and constraints.
2. When a durable decision, constraint, or API contract changes, save it via \`propose_context\` with a stable \`subject_key\`. Pass \`supersedes_context_id\` when replacing an earlier item, \`coexists: true\` when standing beside one, or \`new_subject: true\` for a new topic.
3. Never write secrets, credentials, API keys, or raw PII into Knot context.
`;
}

/** Keeps the user's own hooks and replaces only entries from an earlier Knot install. */
function mergeClaudeHooks(existing: unknown, generated: unknown): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...((existing as Record<string, unknown> | undefined) ?? {}) };
  for (const [event, entries] of Object.entries(generated as Record<string, unknown[]>)) {
    const current = Array.isArray(merged[event]) ? (merged[event] as unknown[]) : [];
    const kept = current.flatMap((entry) => {
      const hooks = (entry as { hooks?: unknown } | null)?.hooks;
      if (!Array.isArray(hooks)) return [entry];
      const own = hooks.filter((hook) => !isKnotHook(hook));
      if (own.length === hooks.length) return [entry];
      return own.length > 0 ? [{ ...(entry as object), hooks: own }] : [];
    });
    merged[event] = [...kept, ...entries];
  }
  return merged;
}

function isKnotHook(hook: unknown): boolean {
  const command = (hook as { command?: unknown } | null)?.command;
  return typeof command === "string" && (command.startsWith("KNOT_MCP_URL=") || command.startsWith("printf '[Knot] "));
}

function readJsonConfig(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
  } catch {
    throw new Error(`${filePath} is not valid JSON, so it was left unchanged. Fix the file and run the install again.`);
  }
}

const KNOT_BLOCK_START = "<!-- knot:start -->";
const KNOT_BLOCK_END = "<!-- knot:end -->";

/** Adds Knot's section to a Markdown file, or refreshes it, without touching the user's own text. */
function upsertKnotBlock(existing: string, body: string): string {
  const block = `${KNOT_BLOCK_START}\n${body.trim()}\n${KNOT_BLOCK_END}`;
  const start = existing.indexOf(KNOT_BLOCK_START);
  const end = existing.indexOf(KNOT_BLOCK_END, start);
  if (start !== -1 && end !== -1) {
    return existing.slice(0, start) + block + existing.slice(end + KNOT_BLOCK_END.length);
  }
  const own = existing.trim();
  // An earlier Knot version wrote the whole file without markers.
  if (!own || own === body.trim()) return `${block}\n`;
  return `${own}\n\n${block}\n`;
}

export function installIdeHooks(params: {
  tool: SupportedIdeTool;
  dir: string;
  mcpUrl: string;
  token?: string;
}): { filePath: string; content: string; mcpConfigPath?: string } {
  const targetDir = params.dir;

  if (params.tool === "claude") {
    const filePath = join(targetDir, ".claude", "settings.local.json");
    const existing = readJsonConfig(filePath);
    mkdirSync(dirname(filePath), { recursive: true });
    const generated = renderClaudeCodeHooksConfig({ mcpUrl: params.mcpUrl, token: params.token });
    const merged: Record<string, unknown> = {
      ...existing,
      mcpServers: {
        ...((existing.mcpServers as Record<string, unknown> | undefined) ?? {}),
        ...(generated.mcpServers as Record<string, unknown>),
      },
      hooks: mergeClaudeHooks(existing.hooks, generated.hooks),
    };
    const content = `${JSON.stringify(merged, null, 2)}\n`;
    writeFileSync(filePath, content, "utf8");
    return { filePath, content };
  }

  if (params.tool === "cursor") {
    const filePath = join(targetDir, ".cursor", "rules", "knot-continuity.mdc");
    mkdirSync(dirname(filePath), { recursive: true });
    const content = renderCursorRuleMdc();
    writeFileSync(filePath, content, "utf8");
    return { filePath, content };
  }

  if (params.tool === "copilot") {
    const mcpConfigPath = join(targetDir, ".vscode", "mcp.json");
    const existingMcp = readJsonConfig(mcpConfigPath);
    mkdirSync(dirname(mcpConfigPath), { recursive: true });
    const generatedMcp = renderCopilotMcpConfig({ mcpUrl: params.mcpUrl, token: params.token });
    const mergedMcp: Record<string, unknown> = {
      ...existingMcp,
      servers: {
        ...((existingMcp.servers as Record<string, unknown> | undefined) ?? {}),
        ...(generatedMcp.servers as Record<string, unknown>),
      },
    };
    writeFileSync(mcpConfigPath, `${JSON.stringify(mergedMcp, null, 2)}\n`, "utf8");

    const filePath = join(targetDir, ".github", "copilot-instructions.md");
    mkdirSync(dirname(filePath), { recursive: true });
    const content = upsertKnotBlock(
      existsSync(filePath) ? readFileSync(filePath, "utf8") : "",
      renderCopilotInstructionsMd(),
    );
    writeFileSync(filePath, content, "utf8");
    return { filePath, content, mcpConfigPath };
  }

  const filePath = join(targetDir, ".windsurf", "rules", "knot-continuity.md");
  mkdirSync(dirname(filePath), { recursive: true });
  const content = renderWindsurfRuleMd();
  writeFileSync(filePath, content, "utf8");
  return { filePath, content };
}
