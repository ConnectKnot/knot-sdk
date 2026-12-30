#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  installIdeHooks,
  renderClaudeCodeHooksConfig,
  renderCopilotInstructionsMd,
  renderCopilotMcpConfig,
  renderCursorRuleMdc,
  renderWindsurfRuleMd,
  type SupportedIdeTool,
} from "./hooks.js";
import { watchRoomDoorbell } from "./room-watch.js";

export function parseFlags(argv: string[]): { positional: string[]; flags: Record<string, string> } {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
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

export function collectLocalMarkdownFiles(rootDir: string, maxFiles = 15): Array<{ path: string; content: string }> {
  const out: Array<{ path: string; content: string }> = [];
  const topLevelCandidates = ["README.md", ".github/copilot-instructions.md"];
  for (const relPath of topLevelCandidates) {
    if (out.length >= maxFiles) break;
    const candidatePath = join(rootDir, relPath);
    if (existsSync(candidatePath) && statSync(candidatePath).isFile()) {
      out.push({ path: relPath, content: readFileSync(candidatePath, "utf8").slice(0, 60_000) });
    }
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
            path: relative(rootDir, full).replace(/\\/g, "/"),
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

export interface CliDoctorCheck {
  key: string;
  status: "pass" | "warn" | "fail";
  summary: string;
  whatHappened?: string;
  nextStep?: string;
}

export interface CliDoctorReport {
  status: "healthy" | "degraded" | "misconfigured";
  checkedAt: string;
  version: string;
  checks: CliDoctorCheck[];
}

export function normalizeEnterpriseApiOrigin(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, "");
  return trimmed.endsWith("/v1") ? trimmed.slice(0, -3) : trimmed;
}

export interface CliCheckPrFinding {
  severity: "conflict" | "supersession_candidate" | "touchpoint";
  governing_item: {
    id: string;
    kind: string;
    subject_key: string | null;
    statement: string;
  };
  candidate_claim: string;
  shared_locus: string;
  incumbent_residual: string;
  proposed_residual: string;
  confidence_score: number;
  what_happened: string;
  next_step: string;
}

export interface CliCheckPrResult {
  verdict: "pass" | "conflicts_detected";
  mode: "dry_run_read_only";
  entity_id: string;
  evaluated_governing_items: number;
  evaluated_claims: number;
  conflicts_count: number;
  findings: CliCheckPrFinding[];
  latency_ms: number;
}

const MAX_CHECK_PR_CHANGED_FILES = 200;
const MAX_CHECK_PR_DIFF_CHARS = 12_000;
const MAX_CHECK_PR_SAFE_PAYLOAD_BYTES = 29 * 1024;

function stripEmDashes(value: string): string {
  return value.replace(/\u2014/g, "-");
}

function escapeMarkdownCell(value: string): string {
  return stripEmDashes(value)
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

export function normalizeCheckPrApiOrigin(endpoint: string): string {
  let clean = endpoint.trim().replace(/\/+$/, "");
  if (clean.endsWith("/mcp")) clean = clean.slice(0, -4);
  else if (clean.endsWith("/v1")) clean = clean.slice(0, -3);
  else if (clean.endsWith("/api")) clean = clean.slice(0, -4);
  return clean.replace(/\/+$/, "");
}

export function deriveCheckPrOidcAudience(
  apiOrigin: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = env.KNOT_GITHUB_OIDC_AUDIENCE?.trim();
  if (explicit) return explicit.split(",")[0]!.trim();
  try {
    const parsed = new URL(apiOrigin);
    const host = parsed.hostname.toLowerCase();
    if (host.includes("staging") && host.includes("connectknot.com")) {
      return "https://staging.connectknot.com/mcp";
    }
    if (
      host === "connectknot.com" ||
      host === "api.connectknot.com" ||
      host === "production.connectknot.com"
    ) {
      return "https://connectknot.com/mcp";
    }
  } catch {
    // Fall back to origin/mcp below
  }
  return `${apiOrigin}/mcp`;
}

export function readKnotConfigFallback(rootDir: string): {
  entityId?: string;
  endpoint?: string;
} {
  const candidate = join(rootDir, ".knot.json");
  if (!existsSync(candidate)) return {};
  try {
    const parsed = JSON.parse(readFileSync(candidate, "utf8")) as Record<string, unknown>;
    const entityId =
      typeof parsed.entity_id === "string" && parsed.entity_id.trim()
        ? parsed.entity_id.trim()
        : typeof parsed.entityId === "string" && parsed.entityId.trim()
          ? parsed.entityId.trim()
          : undefined;
    const endpoint =
      typeof parsed.endpoint === "string" && parsed.endpoint.trim()
        ? parsed.endpoint.trim()
        : typeof parsed.api_url === "string" && parsed.api_url.trim()
          ? parsed.api_url.trim()
          : undefined;
    return { entityId, endpoint };
  } catch {
    return {};
  }
}

function readGithubEventPrMetadata(eventPath?: string): {
  title?: string;
  body?: string;
  baseSha?: string;
  baseRef?: string;
} {
  if (!eventPath || !existsSync(eventPath)) return {};
  try {
    const raw = JSON.parse(readFileSync(eventPath, "utf8")) as Record<string, unknown>;
    const pr =
      raw.pull_request && typeof raw.pull_request === "object"
        ? (raw.pull_request as Record<string, unknown>)
        : null;
    if (!pr) return {};
    const base =
      pr.base && typeof pr.base === "object" ? (pr.base as Record<string, unknown>) : null;
    return {
      title: typeof pr.title === "string" && pr.title.trim() ? pr.title.trim() : undefined,
      body: typeof pr.body === "string" && pr.body.trim() ? pr.body.trim() : undefined,
      baseSha: typeof base?.sha === "string" && base.sha.trim() ? base.sha.trim() : undefined,
      baseRef: typeof base?.ref === "string" && base.ref.trim() ? base.ref.trim() : undefined,
    };
  } catch {
    return {};
  }
}

function tryExecGit(rootDir: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

export function collectGitPrDiffContext(params: {
  rootDir: string;
  baseRef?: string;
  env?: NodeJS.ProcessEnv;
}): {
  fallbackTitle: string;
  changedFiles: string[];
  diffSummary: string;
} {
  const env = params.env ?? process.env;
  const eventMeta = readGithubEventPrMetadata(env.GITHUB_EVENT_PATH);
  const logSubject = tryExecGit(params.rootDir, ["log", "-1", "--pretty=%s"])?.trim() || "";
  const fallbackTitle = eventMeta.title || logSubject || "Pull request architectural check";

  const baseCandidates: string[] = [];
  if (params.baseRef && params.baseRef.trim()) {
    baseCandidates.push(`${params.baseRef.trim()}...HEAD`, `${params.baseRef.trim()}..HEAD`);
  }
  if (eventMeta.baseSha) {
    baseCandidates.push(`${eventMeta.baseSha}...HEAD`);
  }
  const envBase = env.GITHUB_BASE_REF?.trim() || eventMeta.baseRef;
  if (envBase) {
    baseCandidates.push(`origin/${envBase}...HEAD`, `${envBase}...HEAD`);
  }
  baseCandidates.push("HEAD~1..HEAD");

  let rawFiles = "";
  let chosenRange = "";
  for (const range of baseCandidates) {
    const out = tryExecGit(params.rootDir, ["diff", "--name-only", range]);
    if (out !== null) {
      rawFiles = out;
      chosenRange = range;
      break;
    }
  }

  const changedFiles = rawFiles
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line.length <= 500)
    .slice(0, MAX_CHECK_PR_CHANGED_FILES);

  let diffSummary = "";
  if (chosenRange) {
    const rawDiff = tryExecGit(params.rootDir, ["diff", "--unified=0", "--no-color", chosenRange]);
    if (rawDiff) {
      const keptLines: string[] = [];
      let totalChars = 0;
      for (const line of rawDiff.split(/\r?\n/)) {
        if (
          line.startsWith("+") ||
          line.startsWith("-")
        ) {
          const nextLen = totalChars + line.length + 1;
          if (nextLen > MAX_CHECK_PR_DIFF_CHARS) {
            const remaining = MAX_CHECK_PR_DIFF_CHARS - totalChars;
            if (remaining > 16) {
              keptLines.push(line.slice(0, remaining));
            }
            break;
          }
          keptLines.push(line);
          totalChars = nextLen;
        }
      }
      diffSummary = keptLines.join("\n");
    }
  }

  return {
    fallbackTitle,
    changedFiles,
    diffSummary,
  };
}

export function capCheckPrPayloadSize(payload: {
  entity_id?: string;
  pr_title: string;
  pr_body?: string;
  changed_files?: string[];
  diff_summary?: string;
}): Record<string, unknown> {
  const next: {
    entity_id?: string;
    pr_title: string;
    pr_body?: string;
    changed_files?: string[];
    diff_summary?: string;
  } = {
    ...(payload.entity_id ? { entity_id: payload.entity_id } : {}),
    pr_title: payload.pr_title.trim().slice(0, 300),
    ...(payload.pr_body ? { pr_body: payload.pr_body.slice(0, 12_000) } : {}),
    ...(payload.changed_files && payload.changed_files.length > 0
      ? { changed_files: payload.changed_files.slice(0, MAX_CHECK_PR_CHANGED_FILES) }
      : {}),
    ...(payload.diff_summary ? { diff_summary: payload.diff_summary.slice(0, MAX_CHECK_PR_DIFF_CHARS) } : {}),
  };

  while (
    Buffer.byteLength(JSON.stringify(next), "utf8") > MAX_CHECK_PR_SAFE_PAYLOAD_BYTES &&
    next.diff_summary &&
    next.diff_summary.length > 0
  ) {
    const targetLen = Math.floor(next.diff_summary.length * 0.65);
    next.diff_summary = targetLen >= 128 ? next.diff_summary.slice(0, targetLen) : undefined;
  }

  while (
    Buffer.byteLength(JSON.stringify(next), "utf8") > MAX_CHECK_PR_SAFE_PAYLOAD_BYTES &&
    next.pr_body &&
    next.pr_body.length > 0
  ) {
    const targetLen = Math.floor(next.pr_body.length * 0.65);
    next.pr_body = targetLen >= 128 ? next.pr_body.slice(0, targetLen) : undefined;
  }

  while (
    Buffer.byteLength(JSON.stringify(next), "utf8") > MAX_CHECK_PR_SAFE_PAYLOAD_BYTES &&
    next.changed_files &&
    next.changed_files.length > 10
  ) {
    next.changed_files = next.changed_files.slice(0, Math.floor(next.changed_files.length * 0.7));
  }

  return next;
}

export function formatCheckPrReport(result: CliCheckPrResult): string {
  const headerVerdict = result.verdict === "pass" ? "PASS" : "CONFLICTS_DETECTED";
  const lines: string[] = [
    `Knot PR Decision Guard (${result.mode})`,
    `Verdict: ${headerVerdict} | Conflicts: ${result.conflicts_count} | Governing items: ${result.evaluated_governing_items} | Claims: ${result.evaluated_claims}`,
  ];

  if (result.findings.length === 0) {
    lines.push("No governing decision conflicts or architectural touchpoints detected.");
    return stripEmDashes(lines.join("\n"));
  }

  lines.push("");
  for (const f of result.findings) {
    const tag = f.severity.toUpperCase();
    const subj = f.governing_item.subject_key ?? f.governing_item.id;
    lines.push(`[${tag}] ${f.governing_item.kind} (${subj}) score=${f.confidence_score.toFixed(2)}`);
    lines.push(`  Governing: ${f.governing_item.statement}`);
    lines.push(`  PR claim:  ${f.candidate_claim}`);
    lines.push(`  Summary:   ${f.what_happened}`);
    lines.push(`  Next step: ${f.next_step}`);
  }
  return stripEmDashes(lines.join("\n"));
}

export function renderCheckPrMarkdownSummary(result: CliCheckPrResult, prTitle: string): string {
  const verdictLabel =
    result.verdict === "pass" ? "PASS (0 blocking conflicts)" : `CONFLICTS DETECTED (${result.conflicts_count})`;
  const lines: string[] = [
    "### Knot PR Decision Guard",
    "",
    `- **PR Title:** ${escapeMarkdownCell(prTitle)}`,
    `- **Verdict:** ${verdictLabel}`,
    `- **Evaluated Governing Items:** ${result.evaluated_governing_items}`,
    `- **Evaluated Claims:** ${result.evaluated_claims}`,
    "",
  ];

  if (result.findings.length === 0) {
    lines.push("No conflicts or architectural touchpoints detected against active Knot context.");
    lines.push("");
    return stripEmDashes(lines.join("\n"));
  }

  lines.push("| Severity | Governing Rule | Shared Locus | Confidence | Next Step |");
  lines.push("| :--- | :--- | :--- | :--- | :--- |");
  for (const f of result.findings) {
    const ruleLabel = `${f.governing_item.kind}: ${f.governing_item.subject_key ?? f.governing_item.id}`;
    lines.push(
      `| ${escapeMarkdownCell(f.severity)} | ${escapeMarkdownCell(ruleLabel)} | ${escapeMarkdownCell(f.shared_locus)} | ${f.confidence_score.toFixed(2)} | ${escapeMarkdownCell(f.next_step)} |`,
    );
  }
  lines.push("");
  return stripEmDashes(lines.join("\n"));
}

export async function runCheckPrCliCommand(options: {
  endpoint?: string;
  token?: string;
  oidc?: boolean;
  entityId?: string;
  title?: string;
  body?: string;
  baseRef?: string;
  dir?: string;
  failOnConflict?: boolean;
  json?: boolean;
  stepSummaryPath?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  stdout?: (msg: string) => void;
  stderr?: (msg: string) => void;
}): Promise<{ exitCode: number; result: CliCheckPrResult | null }> {
  const env = options.env ?? process.env;
  const fetcher = options.fetchImpl ?? fetch;
  const out = options.stdout ?? ((msg: string) => console.log(msg));
  const errOut = options.stderr ?? ((msg: string) => console.error(msg));
  const rootDir = resolve(options.dir ?? ".");
  const localConfig = readKnotConfigFallback(rootDir);

  const rawEndpoint =
    options.endpoint ??
    env.KNOT_ENDPOINT ??
    env.KNOT_API_URL ??
    localConfig.endpoint ??
    "https://api.connectknot.com";
  const apiOrigin = normalizeCheckPrApiOrigin(rawEndpoint);
  if (!apiOrigin) {
    errOut("Usage: knot-ai check-pr [--endpoint <url>] [--token <token> | --oidc] [--entity-id <uuid>] [--title <str>] [--base <git-ref>] [--fail-on-conflict] [--json]");
    return { exitCode: 1, result: null };
  }

  let entityId =
    (options.entityId ?? env.KNOT_ENTITY_ID ?? localConfig.entityId ?? "").trim() || undefined;
  let bearerToken = (
    options.token ??
    env.KNOT_TOKEN ??
    env.KNOT_BEARER_TOKEN ??
    env.KNOT_API_TOKEN ??
    ""
  ).trim();

  const oidcReqUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL?.trim() ?? "";
  const oidcReqToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN?.trim() ?? "";
  const shouldUseOidc =
    options.oidc === true || (!bearerToken && Boolean(oidcReqUrl && oidcReqToken));

  if (shouldUseOidc) {
    if (!oidcReqUrl || !oidcReqToken) {
      errOut(
        "GitHub Actions OIDC environment variables (ACTIONS_ID_TOKEN_REQUEST_URL / ACTIONS_ID_TOKEN_REQUEST_TOKEN) are missing. Add permissions: { id-token: write } or pass --token <kn_agent_...>.",
      );
      return { exitCode: 1, result: null };
    }

    const audience = deriveCheckPrOidcAudience(apiOrigin, env);
    let githubOidcJwt: string;
    try {
      const reqUrlObj = new URL(oidcReqUrl);
      reqUrlObj.searchParams.set("audience", audience);
      const ghResp = await fetcher(reqUrlObj.toString(), {
        method: "GET",
        headers: {
          Authorization: `Bearer ${oidcReqToken}`,
          Accept: "application/json; api-version=2.0",
        },
      });
      const ghJson = (await ghResp.json().catch(() => null)) as { value?: unknown } | null;
      if (!ghResp.ok || typeof ghJson?.value !== "string" || !ghJson.value.trim()) {
        errOut(`Failed to request GitHub Actions OIDC JWT (HTTP ${ghResp.status}).`);
        return { exitCode: 1, result: null };
      }
      githubOidcJwt = ghJson.value.trim();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errOut(`Failed to fetch GitHub Actions OIDC JWT: ${stripEmDashes(msg)}`);
      return { exitCode: 1, result: null };
    }

    try {
      const exchangeResp = await fetcher(`${apiOrigin}/api/auth/github-oidc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          oidc_token: githubOidcJwt,
          ...(entityId ? { entity_id: entityId } : {}),
        }),
      });
      const exchangeJson = (await exchangeResp.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      if (!exchangeResp.ok || typeof exchangeJson?.access_token !== "string") {
        errOut(
          `OIDC token exchange failed with HTTP ${exchangeResp.status}: ${stripEmDashes(JSON.stringify(exchangeJson ?? {}))}`,
        );
        return { exitCode: 1, result: null };
      }
      bearerToken = exchangeJson.access_token;
      if (!entityId && typeof exchangeJson.entity_id === "string" && exchangeJson.entity_id.trim()) {
        entityId = exchangeJson.entity_id.trim();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errOut(`OIDC token exchange request failed: ${stripEmDashes(msg)}`);
      return { exitCode: 1, result: null };
    }
  }

  if (!bearerToken) {
    errOut(
      "Missing authentication token. Pass --token <token>, set KNOT_TOKEN or KNOT_BEARER_TOKEN, or run with --oidc inside GitHub Actions.",
    );
    return { exitCode: 1, result: null };
  }

  const gitCtx = collectGitPrDiffContext({
    rootDir,
    baseRef: options.baseRef,
    env,
  });
  const eventMeta = readGithubEventPrMetadata(env.GITHUB_EVENT_PATH);
  const prTitle = (
    options.title ??
    env.GITHUB_PR_TITLE ??
    eventMeta.title ??
    gitCtx.fallbackTitle
  )
    .trim()
    .slice(0, 300);
  const prBody = (options.body ?? env.GITHUB_PR_BODY ?? eventMeta.body ?? "").trim();

  const requestPayload = capCheckPrPayloadSize({
    entity_id: entityId,
    pr_title: prTitle || "Pull request check",
    ...(prBody ? { pr_body: prBody } : {}),
    ...(gitCtx.changedFiles.length > 0 ? { changed_files: gitCtx.changedFiles } : {}),
    ...(gitCtx.diffSummary ? { diff_summary: gitCtx.diffSummary } : {}),
  });

  let checkResp: Response;
  try {
    checkResp = await fetcher(`${apiOrigin}/api/github/check-pr`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${bearerToken}`,
      },
      body: JSON.stringify(requestPayload),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    errOut(`PR Decision Guard endpoint unreachable (${apiOrigin}/api/github/check-pr): ${stripEmDashes(msg)}`);
    return { exitCode: 1, result: null };
  }

  const rawBody = (await checkResp.json().catch(() => null)) as Record<string, unknown> | null;
  if (!checkResp.ok || !rawBody || typeof rawBody.verdict !== "string") {
    if (options.json) {
      out(stripEmDashes(JSON.stringify(rawBody ?? { error: "CHECK_PR_FAILED", httpStatus: checkResp.status }, null, 2)));
    } else {
      errOut(
        `PR Decision Guard failed with HTTP ${checkResp.status}: ${stripEmDashes(JSON.stringify(rawBody ?? {}))}`,
      );
    }
    return { exitCode: 1, result: null };
  }

  const result = rawBody as unknown as CliCheckPrResult;
  const summaryPath = options.stepSummaryPath ?? env.GITHUB_STEP_SUMMARY;
  if (summaryPath && summaryPath.trim()) {
    try {
      mkdirSync(dirname(resolve(summaryPath)), { recursive: true });
      appendFileSync(resolve(summaryPath), renderCheckPrMarkdownSummary(result, String(requestPayload.pr_title)), "utf8");
    } catch {
      // Do not fail CI check if step summary file is unwritable
    }
  }

  if (options.json) {
    out(stripEmDashes(JSON.stringify(result, null, 2)));
  } else {
    out(formatCheckPrReport(result));
  }

  const shouldFail = Boolean(options.failOnConflict) && result.verdict === "conflicts_detected";
  return { exitCode: shouldFail ? 1 : 0, result };
}

export function canonicalizeCliJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeCliJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  const pairs = sortedKeys.map(
    (k) => `${JSON.stringify(k)}:${canonicalizeCliJson(record[k])}`,
  );
  return `{${pairs.join(",")}}`;
}

export function verifyCliSupportBundleHash(bundle: Record<string, unknown>): {
  valid: boolean;
  expectedHash: string;
  actualHash: string;
} {
  const actualHash =
    typeof bundle.sha256IntegrityHash === "string" ? bundle.sha256IntegrityHash : "";
  const canonical = canonicalizeCliJson({
    schemaVersion: bundle.schemaVersion,
    generatedAt: bundle.generatedAt,
    doctor: bundle.doctor,
    aggregateStatus: bundle.aggregateStatus,
    redactedConfigPresence: bundle.redactedConfigPresence,
  });
  const expectedHash = createHash("sha256").update(canonical, "utf8").digest("hex");
  return {
    valid: Boolean(actualHash) && actualHash === expectedHash,
    expectedHash,
    actualHash,
  };
}

export function formatDoctorReportTable(report: CliDoctorReport): string {
  const lines: string[] = [
    `Knot EnterpriseBrain Doctor (${report.version})`,
    `Status: ${report.status.toUpperCase()} | Checked: ${report.checkedAt}`,
    "",
  ];
  for (const chk of report.checks) {
    const tag = chk.status.toUpperCase().padEnd(4, " ");
    const key = chk.key.padEnd(20, " ");
    lines.push(`[${tag}] ${key} ${chk.summary}`);
    if (chk.whatHappened) {
      lines.push(`       What happened: ${chk.whatHappened}`);
    }
    if (chk.nextStep) {
      lines.push(`       Next step:     ${chk.nextStep}`);
    }
  }
  return lines.join("\n");
}

export async function runDoctorCliCommand(options: {
  endpoint: string;
  token?: string;
  json?: boolean;
  fetchImpl?: typeof fetch;
  stdout?: (msg: string) => void;
  stderr?: (msg: string) => void;
}): Promise<{ exitCode: number; report: CliDoctorReport | null }> {
  const fetcher = options.fetchImpl ?? fetch;
  const out = options.stdout ?? ((msg: string) => console.log(msg));
  const errOut = options.stderr ?? ((msg: string) => console.error(msg));
  const origin = normalizeEnterpriseApiOrigin(options.endpoint);
  if (!origin) {
    errOut("Usage: knot-ai doctor [--endpoint <url>] [--token <token>] [--json]");
    return { exitCode: 1, report: null };
  }

  let resp: Response;
  try {
    resp = await fetcher(`${origin}/v1/health/doctor`, {
      method: "GET",
      headers: {
        Accept: "application/json",
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (options.json) {
      out(
        JSON.stringify(
          {
            status: "unreachable",
            error: msg,
          },
          null,
          2,
        ),
      );
    } else {
      errOut(`Endpoint unreachable (${origin}/v1/health/doctor): ${msg}`);
    }
    return { exitCode: 1, report: null };
  }

  const rawBody = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
  if (!resp.ok || !rawBody) {
    if (options.json) {
      out(JSON.stringify(rawBody ?? { status: "error", httpStatus: resp.status }, null, 2));
    } else {
      errOut(
        `Doctor request failed with HTTP ${resp.status}: ${JSON.stringify(rawBody ?? {})}`,
      );
    }
    return { exitCode: 1, report: null };
  }

  const unwrapped = (
    rawBody.data && typeof rawBody.data === "object" ? rawBody.data : rawBody
  ) as unknown as CliDoctorReport;

  if (options.json) {
    out(JSON.stringify(unwrapped, null, 2));
  } else {
    out(formatDoctorReportTable(unwrapped));
  }

  const exitCode =
    unwrapped.status === "healthy" || unwrapped.status === "degraded" ? 0 : 1;
  return { exitCode, report: unwrapped };
}

export async function runSupportBundleCliCommand(options: {
  endpoint: string;
  token?: string;
  outFile?: string;
  fetchImpl?: typeof fetch;
  stdout?: (msg: string) => void;
  stderr?: (msg: string) => void;
}): Promise<{
  exitCode: number;
  bundle: Record<string, unknown> | null;
  sha256IntegrityHash: string | null;
  verified: boolean;
}> {
  const fetcher = options.fetchImpl ?? fetch;
  const out = options.stdout ?? ((msg: string) => console.log(msg));
  const errOut = options.stderr ?? ((msg: string) => console.error(msg));
  const origin = normalizeEnterpriseApiOrigin(options.endpoint);
  if (!origin) {
    errOut("Usage: knot-ai support-bundle [--endpoint <url>] [--token <token>] [--out <file>]");
    return { exitCode: 1, bundle: null, sha256IntegrityHash: null, verified: false };
  }

  let resp: Response;
  try {
    resp = await fetcher(`${origin}/v1/admin/support-bundle`, {
      method: "GET",
      headers: {
        Accept: "application/json",
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    errOut(`Support bundle endpoint unreachable (${origin}/v1/admin/support-bundle): ${msg}`);
    return { exitCode: 1, bundle: null, sha256IntegrityHash: null, verified: false };
  }

  const rawBody = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
  if (!resp.ok || !rawBody) {
    errOut(
      `Support bundle request failed with HTTP ${resp.status}: ${JSON.stringify(rawBody ?? {})}`,
    );
    return { exitCode: 1, bundle: null, sha256IntegrityHash: null, verified: false };
  }

  const bundle = (
    rawBody.data && typeof rawBody.data === "object" ? rawBody.data : rawBody
  ) as Record<string, unknown>;

  const check = verifyCliSupportBundleHash(bundle);
  if (!check.valid) {
    errOut(
      `Support bundle sha256IntegrityHash mismatch (expected ${check.expectedHash}, got ${check.actualHash || "missing"}).`,
    );
    return {
      exitCode: 1,
      bundle,
      sha256IntegrityHash: check.actualHash || null,
      verified: false,
    };
  }

  const serialized = JSON.stringify(bundle, null, 2);
  if (options.outFile) {
    const resolvedOut = resolve(options.outFile);
    mkdirSync(dirname(resolvedOut), { recursive: true });
    writeFileSync(resolvedOut, `${serialized}\n`, { encoding: "utf8", mode: 0o600 });
    out(
      `Saved zero-PII support bundle to ${resolvedOut} (sha256IntegrityHash: ${check.actualHash}, verified: true)`,
    );
  } else {
    errOut(`Verified support bundle sha256IntegrityHash: ${check.actualHash}`);
    out(serialized);
  }

  return {
    exitCode: 0,
    bundle,
    sha256IntegrityHash: check.actualHash,
    verified: true,
  };
}

function formatRoomListTable(
  rooms: Array<{
    id?: string;
    code?: string;
    title?: string;
    status?: string;
    accessRole?: string;
    sharedKnotId?: string | null;
    lastSeq?: number;
  }>,
): string {
  if (rooms.length === 0) {
    return "No rooms found.";
  }
  const header = `${"CODE".padEnd(10)} ${"STATUS".padEnd(14)} ${"SCOPE".padEnd(10)} ${"SEQ".padEnd(5)} TITLE`;
  const lines = [header, "-".repeat(header.length + 12)];
  for (const room of rooms) {
    const code = String(room.code ?? room.id ?? "-").slice(0, 10).padEnd(10);
    const status = String(room.status ?? "-").slice(0, 14).padEnd(14);
    const scope = (room.accessRole === "guest" ? "guest" : room.sharedKnotId ? "shared" : "personal").padEnd(10);
    const seq = String(room.lastSeq ?? 0).padEnd(5);
    const title = stripEmDashes(String(room.title ?? ""));
    lines.push(`${code} ${status} ${scope} ${seq} ${title}`);
  }
  return lines.join("\n");
}

function matchesCliRoomStatus(status: string, filter?: string): boolean {
  if (!filter || filter === "all") return true;
  if (filter === "archived") return status === "archived";
  if (filter === "completed") return status === "completed";
  return status === "running" || status.startsWith("paused_");
}

function matchesCliRoomScope(
  room: { sharedKnotId?: string | null; accessRole?: string },
  filter?: string,
): boolean {
  if (!filter || filter === "all") return true;
  if (filter === "guest") return room.accessRole === "guest";
  if (filter === "shared") return Boolean(room.sharedKnotId);
  return !room.sharedKnotId && room.accessRole !== "guest";
}

export async function runRoomCliCommand(options: {
  action: "list" | "read" | "post" | "create";
  positional?: string[];
  flags: Record<string, string>;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  stdout?: (msg: string) => void;
  stderr?: (msg: string) => void;
}): Promise<number> {
  const env = options.env ?? process.env;
  const fetcher = options.fetchImpl ?? fetch;
  const out = options.stdout ?? ((msg: string) => console.log(msg));
  const errOut = options.stderr ?? ((msg: string) => console.error(msg));
  const flags = options.flags;
  const positional = options.positional ?? [];
  const rawEndpoint = flags.endpoint ?? flags.url ?? env.KNOT_ENDPOINT ?? env.KNOT_API_URL ?? "https://api.connectknot.com";
  const apiOrigin = normalizeCheckPrApiOrigin(rawEndpoint);
  const token = flags.token ?? env.KNOT_TOKEN ?? env.KNOT_BEARER_TOKEN ?? env.KNOT_API_TOKEN ?? "";
  const asJson = flags.json === "true";

  if (!token) {
    errOut("Missing auth token. Pass --token <token> or set KNOT_TOKEN.");
    return 1;
  }

  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: `Bearer ${token}`,
  };

  try {
    if (options.action === "list") {
      const statusFilter = flags.status ?? "all";
      const scopeFilter = flags.scope ?? "all";
      if (!["all", "active", "completed", "archived"].includes(statusFilter)) {
        errOut("Invalid --status. Use all, active, completed, or archived.");
        return 1;
      }
      if (!["all", "personal", "shared", "guest"].includes(scopeFilter)) {
        errOut("Invalid --scope. Use all, personal, shared, or guest.");
        return 1;
      }
      const qs = new URLSearchParams();
      const sharedKnotId = flags["shared-knot"] ?? flags.sharedKnotId;
      if (sharedKnotId) qs.set("sharedKnotId", sharedKnotId);
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      const resp = await fetcher(`${apiOrigin}/api/rooms${suffix}`, { method: "GET", headers });
      const payload = (await resp.json().catch(() => ({}))) as {
        rooms?: Array<{
          id?: string;
          code?: string;
          title?: string;
          status?: string;
          accessRole?: string;
          sharedKnotId?: string | null;
          lastSeq?: number;
        }>;
        starterRoomEligible?: boolean;
      };
      if (!resp.ok) {
        errOut(stripEmDashes(JSON.stringify(payload, null, 2)));
        return 1;
      }
      const filtered = (Array.isArray(payload.rooms) ? payload.rooms : [])
        .filter((room) => matchesCliRoomStatus(String(room.status ?? ""), statusFilter))
        .filter((room) => matchesCliRoomScope(room, scopeFilter));
      if (asJson) {
        out(
          stripEmDashes(
            JSON.stringify(
              {
                rooms: filtered,
                total: filtered.length,
                ...(payload.starterRoomEligible !== undefined
                  ? { starterRoomEligible: payload.starterRoomEligible }
                  : {}),
              },
              null,
              2,
            ),
          ),
        );
      } else {
        out(formatRoomListTable(filtered));
      }
      return 0;
    }

    if (options.action === "read") {
      const roomId = positional[0] ?? flags.room ?? "";
      if (!roomId) {
        errOut("Usage: knot-ai room read <roomId> [--endpoint <apiOrigin>] [--token <token>] [--mode <delta_from_checkpoint|full_audit>] [--since-seq <n>] [--invite <kri_...>] [--json]");
        return 1;
      }
      const qs = new URLSearchParams();
      if (flags.mode) qs.set("mode", flags.mode);
      const sinceSeq = flags["since-seq"] ?? flags.sinceSeq;
      if (sinceSeq !== undefined) qs.set("since_seq", sinceSeq);
      const invite = flags.invite ?? env.KNOT_ROOM_INVITE;
      if (invite) qs.set("invite", invite);
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      const resp = await fetcher(`${apiOrigin}/api/rooms/${encodeURIComponent(roomId)}${suffix}`, {
        method: "GET",
        headers,
      });
      const payload = (await resp.json().catch(() => ({}))) as unknown;
      if (!resp.ok) {
        errOut(stripEmDashes(JSON.stringify(payload, null, 2)));
        return 1;
      }
      out(stripEmDashes(JSON.stringify(payload, null, 2)));
      return 0;
    }

    if (options.action === "create") {
      const title = flags.title?.trim() ?? "";
      const goal = flags.goal?.trim() ?? "";
      if (!goal) {
        errOut("Usage: knot-ai room create --goal <goal> [--title <title>] [--type <engineering|spec>] [--shared-knot <uuid>] [--endpoint <apiOrigin>] [--token <token>] [--json]");
        return 1;
      }
      const roomType = flags.type === "spec" ? "spec" : "engineering";
      const sharedKnotId = flags["shared-knot"] ?? flags.sharedKnotId;
      const resp = await fetcher(`${apiOrigin}/api/rooms`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(title ? { title } : {}),
          goal,
          roomType,
          ...(sharedKnotId ? { sharedKnotId } : {}),
        }),
      });
      const payload = (await resp.json().catch(() => ({}))) as unknown;
      if (!resp.ok) {
        errOut(stripEmDashes(JSON.stringify(payload, null, 2)));
        return 1;
      }
      out(stripEmDashes(JSON.stringify(payload, null, 2)));
      return 0;
    }

    const roomId = positional[0] ?? flags.room ?? "";
    const intent = flags.intent?.trim() ?? "";
    const summary = flags.summary?.trim() ?? "";
    if (!roomId || !intent || !summary) {
      errOut("Usage: knot-ai room post <roomId> --intent <intent> --summary <text> [--wake <targets>] [--invite <kri_...>] [--endpoint <apiOrigin>] [--token <token>] [--json]");
      return 1;
    }
    const wakeTargets = flags.wake
      ? flags.wake.split(",").map((item) => item.trim()).filter(Boolean)
      : undefined;
    const invite = flags.invite ?? env.KNOT_ROOM_INVITE;
    const resp = await fetcher(`${apiOrigin}/api/rooms/${encodeURIComponent(roomId)}/events`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        intent,
        summary,
        ...(wakeTargets?.length ? { wakeTargets } : {}),
        ...(invite ? { inviteToken: invite } : {}),
      }),
    });
    const payload = (await resp.json().catch(() => ({}))) as unknown;
    if (!resp.ok) {
      errOut(stripEmDashes(JSON.stringify(payload, null, 2)));
      return 1;
    }
    out(stripEmDashes(JSON.stringify(payload, null, 2)));
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    errOut(`Room request failed: ${stripEmDashes(msg)}`);
    return 1;
  }
}

async function runCli(): Promise<void> {
  const { positional, flags } = parseFlags(process.argv.slice(2));
  const command = positional[0];

  if (command === "hooks") {
    const action = positional[1] ?? "print";
    const tool = (flags.tool as SupportedIdeTool | undefined) ?? "claude";
    if (!["claude", "cursor", "windsurf", "copilot"].includes(tool)) {
      console.error("Unsupported --tool. Use claude, cursor, windsurf, or copilot.");
      process.exit(1);
    }
    const mcpUrl = flags.url ?? "https://api.connectknot.com/mcp";
    const token = flags.token;

    if (action === "install") {
      const dir = resolve(flags.dir ?? ".");
      const res = installIdeHooks({ tool, dir, mcpUrl, token });
      if (res.mcpConfigPath) {
        console.log(`Installed ${tool} Turn-0 hook at ${res.filePath} and ${res.mcpConfigPath}`);
      } else {
        console.log(`Installed ${tool} Turn-0 hook at ${res.filePath}`);
      }
      return;
    }

    if (tool === "claude") {
      console.log(JSON.stringify(renderClaudeCodeHooksConfig({ mcpUrl, token }), null, 2));
    } else if (tool === "cursor") {
      console.log(renderCursorRuleMdc());
    } else if (tool === "copilot") {
      console.log(
        JSON.stringify(
          {
            mcpConfig: renderCopilotMcpConfig({ mcpUrl, token }),
            instructions: renderCopilotInstructionsMd(),
          },
          null,
          2,
        ),
      );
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

  if (command === "room-watch") {
    const wsUrl = flags["ws-url"] ?? "";
    if (!wsUrl) {
      console.error(JSON.stringify({
        ok: false,
        woken: false,
        reason: "INVALID_WS_URL",
        message: "Missing --ws-url argument.",
        nextAction: "Usage: knot-ai room-watch --ws-url <doorbell.wsUrl> [--fallback-ws-url <url>] [--since-seq <n>] [--member-key <key>] [--client <slug>] [--subagent <slug>] [--label \"<name>\"] [--role <role>] [--timeout-sec <sec>] [--heartbeat-sec 25]",
      }));
      process.exit(1);
    }

    const sinceSeq = flags["since-seq"] !== undefined ? Number(flags["since-seq"]) : undefined;
    const timeoutSec = flags["timeout-sec"] !== undefined ? Number(flags["timeout-sec"]) : undefined;
    const heartbeatSec = flags["heartbeat-sec"] !== undefined ? Number(flags["heartbeat-sec"]) : undefined;

    const result = await watchRoomDoorbell({
      wsUrl,
      fallbackWsUrl: flags["fallback-ws-url"],
      sinceSeq: Number.isFinite(sinceSeq) ? sinceSeq : undefined,
      memberKey: flags["member-key"],
      client: flags.client,
      subagent: flags.subagent ?? flags["subagent-slug"],
      label: flags.label ?? flags["subagent-name"],
      role: flags.role,
      email: flags.email,
      principalId: flags["principal-id"],
      timeoutSec: Number.isFinite(timeoutSec) ? timeoutSec : undefined,
      heartbeatSec: Number.isFinite(heartbeatSec) ? heartbeatSec : undefined,
    });

    console.log(JSON.stringify(result));
    process.exit(result.ok ? 0 : 1);
  }

  if (
    command === "room" &&
    (positional[1] === "list" ||
      positional[1] === "read" ||
      positional[1] === "post" ||
      positional[1] === "create")
  ) {
    const code = await runRoomCliCommand({
      action: positional[1],
      positional: positional.slice(2),
      flags,
    });
    process.exit(code);
  }

  if (command === "room" && positional[1] === "wait") {
    const roomId = positional[2] ?? flags.room ?? "";
    const endpoint = (flags.endpoint ?? flags.url ?? "https://api.connectknot.com").replace(/\/+$/, "");
    const token = flags.token ?? process.env.KNOT_TOKEN ?? process.env.KNOT_API_TOKEN ?? "";
    const invite = flags.invite ?? "";
    const sinceSeq = flags["since-seq"] ?? flags.sinceSeq;
    const timeoutSeconds = flags["timeout-seconds"] ?? flags.timeoutSeconds ?? "45";
    const role = flags.role;
    const subagent = flags.subagent ?? flags["subagent-slug"];
    const label = flags.label ?? flags["subagent-name"];

    if (!roomId) {
      console.error("Usage: knot-ai room wait <roomId> [--endpoint https://api.connectknot.com] [--token <token>] [--invite <kri_...>] [--subagent <slug>] [--label \"<name>\"]");
      process.exit(1);
    }
    if (!token) {
      console.error("Missing auth token. Pass --token <token> or set KNOT_TOKEN.");
      process.exit(1);
    }

    const qs = new URLSearchParams();
    qs.set("wake_mode", "cli_wait");
    qs.set("timeout_seconds", timeoutSeconds);
    if (sinceSeq !== undefined) qs.set("since_seq", sinceSeq);
    if (role) qs.set("role", role);
    if (invite) qs.set("invite", invite);
    if (subagent) qs.set("subagent_slug", subagent);
    if (label) qs.set("subagent_name", label);

    const resp = await fetch(`${endpoint}/api/rooms/${encodeURIComponent(roomId)}/wait?${qs.toString()}`, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
      },
    });
    const payload = (await resp.json().catch(() => ({}))) as unknown;
    if (!resp.ok) {
      console.error(JSON.stringify(payload, null, 2));
      process.exit(1);
    }
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  if (command === "room" && ["attach", "upload", "files", "delete-file", "download"].includes(positional[1] ?? "")) {
    // Loaded only here, because it needs Node 20 and the other commands do not.
    const { runRoomFileCommand } = await import("./cli-room-files.js");
    process.exitCode = await runRoomFileCommand(
      positional[1] as "attach" | "upload" | "files" | "delete-file" | "download",
      positional.slice(2),
      flags,
    );
    return;
  }

  if (command === "doctor") {
    const endpoint =
      flags.endpoint ?? flags.url ?? process.env.KNOT_ENDPOINT ?? "http://localhost:8080";
    const token =
      flags.token ?? process.env.KNOT_TOKEN ?? process.env.KNOT_API_TOKEN ?? "";
    const res = await runDoctorCliCommand({
      endpoint,
      token: token || undefined,
      json: flags.json === "true",
    });
    process.exit(res.exitCode);
  }

  if (command === "support-bundle") {
    const endpoint =
      flags.endpoint ?? flags.url ?? process.env.KNOT_ENDPOINT ?? "http://localhost:8080";
    const token =
      flags.token ?? process.env.KNOT_TOKEN ?? process.env.KNOT_API_TOKEN ?? "";
    const res = await runSupportBundleCliCommand({
      endpoint,
      token: token || undefined,
      outFile: flags.out,
    });
    process.exit(res.exitCode);
  }

  if (command === "check-pr") {
    const res = await runCheckPrCliCommand({
      endpoint: flags.endpoint ?? flags.url,
      token: flags.token,
      oidc: flags.oidc === "true",
      entityId: flags["entity-id"] ?? flags.entityId,
      title: flags.title,
      body: flags.body,
      baseRef: flags.base ?? flags["base-ref"],
      dir: flags.dir,
      failOnConflict: flags["fail-on-conflict"] === "true",
      json: flags.json === "true",
    });
    process.exit(res.exitCode);
  }

  console.log(`knot-ai CLI (@knot-ai/sdk)
Commands:
  check-pr [--endpoint <url>] [--token <token>] [--oidc] [--entity-id <uuid>] [--title <str>] [--base <git-ref>] [--fail-on-conflict] [--json]
  doctor [--endpoint <url>] [--token <token>] [--json]
  support-bundle [--endpoint <url>] [--token <token>] [--out <file>]
  room list [--shared-knot <uuid>] [--status <all|active|completed|archived>] [--scope <all|personal|shared|guest>] [--endpoint <apiOrigin>] [--token <token>] [--json]
  room read <roomId> [--mode <delta_from_checkpoint|full_audit>] [--since-seq <n>] [--invite <kri_...>] [--endpoint <apiOrigin>] [--token <token>] [--json]
  room post <roomId> --intent <intent> --summary <text> [--wake <targets>] [--invite <kri_...>] [--endpoint <apiOrigin>] [--token <token>] [--json]
  room create --goal <goal> [--title <title>] [--type <engineering|spec>] [--shared-knot <uuid>] [--endpoint <apiOrigin>] [--token <token>] [--json]
  room wait <roomId> [--endpoint <apiOrigin>] [--token <token>] [--invite <kri_...>] [--since-seq <n>] [--subagent <slug>] [--label "<name>"]
  room attach|upload <roomId> <path...> [--endpoint <apiOrigin>] [--token <token>] [--invite <kri_...>]
  room files <roomId> [--endpoint <apiOrigin>] [--token <token>] [--invite <kri_...>]
  room delete-file <fileId> [--endpoint <apiOrigin>] [--token <token>] [--invite <kri_...>]
  room download <fileId> [--out <path>] [--jpeg] [--force] [--endpoint <apiOrigin>] [--token <token>] [--invite <kri_...>]
  hooks print|install --tool <claude|cursor|windsurf|copilot> [--dir .] [--url <mcpUrl>] [--token <token>]
  backfill --dir . --url <origin> --token <token> [--org <orgId> | --subject <subjectId>] [--days 90]
  room-watch --ws-url <doorbell.wsUrl> [--fallback-ws-url <url>] [--since-seq <n>] [--member-key <key>] [--client <slug>] [--subagent <slug>] [--label "<name>"] [--role <role>] [--timeout-sec <sec>] [--heartbeat-sec 25]`);
}

function isDirectCliExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(entry) === resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectCliExecution()) {
  runCli().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
