import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  canonicalizeCliJson,
  capCheckPrPayloadSize,
  normalizeCheckPrApiOrigin,
  normalizeEnterpriseApiOrigin,
  runCheckPrCliCommand,
  runDoctorCliCommand,
  runSupportBundleCliCommand,
  verifyCliSupportBundleHash,
  type CliCheckPrResult,
  type CliDoctorReport,
} from "./cli.js";

function sampleDoctorReport(status: CliDoctorReport["status"]): CliDoctorReport {
  return {
    status,
    checkedAt: "2026-12-25T10:00:00.000Z",
    version: "1.1.0",
    checks: [
      {
        key: "postgres_schema",
        status: "pass",
        summary: "PostgreSQL connected with pgvector, enterprise_subjects, and subject_context_events ready.",
      },
      {
        key: "envelope_kms",
        status: status === "degraded" ? "warn" : "pass",
        summary:
          status === "degraded"
            ? "Using non-KMS fallback master key seed."
            : "AWS KMS BYOK envelope configuration is present.",
      },
      {
        key: "license_entitlement",
        status: status === "misconfigured" ? "fail" : "pass",
        summary:
          status === "misconfigured"
            ? "License entitlement check failed (LICENSE_REQUIRED)."
            : "EnterpriseBrain license active with neverFreezeWrites=true.",
        ...(status === "misconfigured"
          ? {
              whatHappened: "No cryptographically valid KNOT_ORG_LICENSE was found.",
              nextStep: "Install a valid KNOT_ORG_LICENSE signed by Knot.",
            }
          : {}),
      },
      {
        key: "identity_auth",
        status: "pass",
        summary: "Identity and service authentication ready (local_operator, service_keys).",
      },
      {
        key: "ingest_dlq",
        status: "pass",
        summary: "Ingest DLQ backlog within threshold (0 / 25).",
      },
    ],
  };
}

function buildSignedSupportBundle(report: CliDoctorReport) {
  const payload = {
    schemaVersion: "knot_support_bundle_v1" as const,
    generatedAt: "2026-12-25T10:00:00.000Z",
    doctor: report,
    aggregateStatus: {
      licenseState: "active",
      licensePlan: "enterprise_brain_vpc",
      neverFreezeWrites: true,
      activeDomainsCount: 3,
      activeSubjectsCount: 1240,
      shreddedSubjectsCount: 4,
      activeGoverningEventsCount: 8910,
      supersessionsResolvedCount: 412,
      authorityConflictsContestedCount: 9,
      dlqAndFirewallBlocksCount: 0,
      deduplicatedWritesSaved: 310,
    },
    redactedConfigPresence: {
      deploymentModeSelfHosted: true,
      tenancyModelSubjectDomain: true,
      allowRemoteModels: false,
      pciFirewallRejectMode: true,
      kmsProvider: "aws_kms",
      hasDatabaseUrl: true,
      hasOrgLicense: true,
      hasMasterKeyEnv: false,
      hasWrappedMasterKey: true,
      hasMasterKeyFile: false,
      hasServiceTokensEnv: true,
      hasJwksConfig: true,
      hasOidcConfig: true,
      hasMtlsConfig: false,
      hasTrustedProxyConfig: false,
      hasWebhookSecret: true,
      hasCustomLlmProvider: false,
    },
  };
  const sha256IntegrityHash = createHash("sha256")
    .update(canonicalizeCliJson(payload), "utf8")
    .digest("hex");
  return { ...payload, sha256IntegrityHash };
}

test("normalizeEnterpriseApiOrigin strips trailing slashes and /v1 suffix cleanly", () => {
  assert.equal(normalizeEnterpriseApiOrigin("https://knot.internal.corp/"), "https://knot.internal.corp");
  assert.equal(normalizeEnterpriseApiOrigin("https://knot.internal.corp/v1/"), "https://knot.internal.corp");
  assert.equal(normalizeEnterpriseApiOrigin("http://localhost:8080/v1"), "http://localhost:8080");
});

test("knot-ai doctor exits 0 on healthy and degraded, prints table or --json, and exits 1 on misconfigured or unreachable", async () => {
  const outLines: string[] = [];
  const errLines: string[] = [];

  // 1. Healthy -> exit 0, clear table output
  const healthyRes = await runDoctorCliCommand({
    endpoint: "https://knot.internal.corp/v1/",
    token: "knot_svc_admin_tok",
    stdout: (l) => outLines.push(l),
    stderr: (l) => errLines.push(l),
    fetchImpl: async (url, init) => {
      assert.equal(String(url), "https://knot.internal.corp/v1/health/doctor");
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer knot_svc_admin_tok");
      return new Response(JSON.stringify(sampleDoctorReport("healthy")), { status: 200 });
    },
  });
  assert.equal(healthyRes.exitCode, 0);
  assert.ok(outLines.join("\n").includes("Status: HEALTHY"));
  assert.ok(outLines.join("\n").includes("[PASS] postgres_schema"));
  assert.equal(outLines.join("\n").includes("\u2014"), false);

  // 2. Degraded with --json -> exit 0, valid JSON output
  outLines.length = 0;
  const degradedRes = await runDoctorCliCommand({
    endpoint: "https://knot.internal.corp",
    token: "knot_svc_admin_tok",
    json: true,
    stdout: (l) => outLines.push(l),
    stderr: (l) => errLines.push(l),
    fetchImpl: async () => new Response(JSON.stringify(sampleDoctorReport("degraded")), { status: 200 }),
  });
  assert.equal(degradedRes.exitCode, 0);
  const parsedJson = JSON.parse(outLines.join("\n")) as CliDoctorReport;
  assert.equal(parsedJson.status, "degraded");

  // 3. Misconfigured -> exit 1 with remediation lines
  outLines.length = 0;
  const misconfigRes = await runDoctorCliCommand({
    endpoint: "https://knot.internal.corp",
    stdout: (l) => outLines.push(l),
    stderr: (l) => errLines.push(l),
    fetchImpl: async () => new Response(JSON.stringify(sampleDoctorReport("misconfigured")), { status: 200 }),
  });
  assert.equal(misconfigRes.exitCode, 1);
  assert.ok(outLines.join("\n").includes("[FAIL] license_entitlement"));
  assert.ok(outLines.join("\n").includes("Next step:"));

  // 4. Unreachable -> exit 1
  outLines.length = 0;
  errLines.length = 0;
  const unreachableRes = await runDoctorCliCommand({
    endpoint: "https://knot.internal.corp",
    stdout: (l) => outLines.push(l),
    stderr: (l) => errLines.push(l),
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
  });
  assert.equal(unreachableRes.exitCode, 1);
  assert.ok(errLines.join("\n").includes("Endpoint unreachable"));
});

test("knot-ai support-bundle verifies sha256IntegrityHash, writes --out file or stdout, and rejects tampered payloads", async () => {
  const bundle = buildSignedSupportBundle(sampleDoctorReport("healthy"));
  assert.equal(verifyCliSupportBundleHash(bundle).valid, true);

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "knot-cli-bundle-"));
  const outPath = path.join(tmpDir, "support-bundle.json");
  try {
    const outLines: string[] = [];
    const errLines: string[] = [];

    // 1. Write to --out file
    const saved = await runSupportBundleCliCommand({
      endpoint: "https://knot.internal.corp/v1",
      token: "knot_svc_admin_root",
      outFile: outPath,
      stdout: (l) => outLines.push(l),
      stderr: (l) => errLines.push(l),
      fetchImpl: async (url, init) => {
        assert.equal(String(url), "https://knot.internal.corp/v1/admin/support-bundle");
        assert.equal(new Headers(init?.headers).get("authorization"), "Bearer knot_svc_admin_root");
        return new Response(JSON.stringify(bundle), { status: 200 });
      },
    });
    assert.equal(saved.exitCode, 0);
    assert.equal(saved.verified, true);
    assert.equal(saved.sha256IntegrityHash, bundle.sha256IntegrityHash);
    const diskJson = JSON.parse(readFileSync(outPath, "utf8")) as Record<string, unknown>;
    assert.equal(diskJson.schemaVersion, "knot_support_bundle_v1");
    assert.equal(diskJson.sha256IntegrityHash, bundle.sha256IntegrityHash);

    // 2. Write to stdout when --out is omitted
    outLines.length = 0;
    errLines.length = 0;
    const stdoutRes = await runSupportBundleCliCommand({
      endpoint: "https://knot.internal.corp",
      token: "knot_svc_admin_root",
      stdout: (l) => outLines.push(l),
      stderr: (l) => errLines.push(l),
      fetchImpl: async () => new Response(JSON.stringify(bundle), { status: 200 }),
    });
    assert.equal(stdoutRes.exitCode, 0);
    assert.equal(JSON.parse(outLines.join("\n")).sha256IntegrityHash, bundle.sha256IntegrityHash);
    assert.ok(errLines.join("\n").includes(bundle.sha256IntegrityHash));

    // 3. Tampered payload fails integrity check with exitCode 1
    outLines.length = 0;
    errLines.length = 0;
    const tampered = {
      ...bundle,
      aggregateStatus: { ...bundle.aggregateStatus, dlqAndFirewallBlocksCount: 999 },
    };
    const tamperedRes = await runSupportBundleCliCommand({
      endpoint: "https://knot.internal.corp",
      token: "knot_svc_admin_root",
      stdout: (l) => outLines.push(l),
      stderr: (l) => errLines.push(l),
      fetchImpl: async () => new Response(JSON.stringify(tampered), { status: 200 }),
    });
    assert.equal(tamperedRes.exitCode, 1);
    assert.equal(tamperedRes.verified, false);
    assert.ok(errLines.join("\n").includes("sha256IntegrityHash mismatch"));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("knot-ai check-pr exchanges GitHub OIDC, reads git diff + .knot.json + KNOT_BEARER_TOKEN, caps payload < 30KB, writes step summary with 0 em-dashes, and honors --fail-on-conflict", async () => {
  assert.equal(normalizeCheckPrApiOrigin("https://connectknot.com/mcp/"), "https://connectknot.com");
  assert.equal(normalizeCheckPrApiOrigin("https://api.connectknot.com/v1"), "https://api.connectknot.com");

  const hugeFiles = Array.from({ length: 260 }, (_, i) => `artifacts/api-server/src/file-${i}.ts`);
  const hugePayload = capCheckPrPayloadSize({
    entity_id: "11111111-2222-4333-8444-555555555555",
    pr_title: "Refactor massive codebase",
    pr_body: "Body line ".repeat(2500),
    changed_files: hugeFiles,
    diff_summary: "+ const x = 1;\n".repeat(2500),
  });
  assert.ok((hugePayload.changed_files as string[]).length <= 200);
  assert.ok(Buffer.byteLength(JSON.stringify(hugePayload), "utf8") < 30 * 1024);

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "knot-check-pr-cli-"));
  const summaryFile = path.join(tmpDir, "step-summary.md");
  try {
    execFileSync("git", ["init", "-q"], { cwd: tmpDir });
    execFileSync("git", ["config", "user.name", "connectknot-bot"], { cwd: tmpDir });
    execFileSync("git", ["config", "user.email", "bot@connectknot.com"], { cwd: tmpDir });
    writeFileSync(path.join(tmpDir, "db.ts"), "export const store = 'postgres';\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tmpDir });
    execFileSync("git", ["commit", "-q", "-m", "initial commit"], { cwd: tmpDir });

    writeFileSync(path.join(tmpDir, "db.ts"), "export const store = 'mongodb';\n", "utf8");
    writeFileSync(
      path.join(tmpDir, ".knot.json"),
      JSON.stringify({ entity_id: "11111111-2222-4333-8444-555555555555" }),
      "utf8",
    );
    execFileSync("git", ["add", "db.ts"], { cwd: tmpDir });
    execFileSync("git", ["commit", "-q", "-m", "Switch store to MongoDB"], { cwd: tmpDir });

    const sampleConflictResponse: CliCheckPrResult = {
      verdict: "conflicts_detected",
      mode: "dry_run_read_only",
      entity_id: "11111111-2222-4333-8444-555555555555",
      evaluated_governing_items: 4,
      evaluated_claims: 2,
      conflicts_count: 1,
      findings: [
        {
          severity: "conflict",
          governing_item: {
            id: "22222222-2222-4222-8222-222222222222",
            kind: "constraint",
            subject_key: "primary-datastore",
            statement: "Primary datastore uses Neon Postgres; never introduce MongoDB.",
          },
          candidate_claim: "Switch store to MongoDB",
          shared_locus: "mongodb",
          incumbent_residual: "never introduce MongoDB",
          proposed_residual: "Switch store",
          confidence_score: 0.94,
          what_happened: "PR introduces MongoDB, violating active governing constraint.",
          next_step: "Remove MongoDB or supersede the constraint in Knot first.",
        },
      ],
      latency_ms: 14,
    };

    // 1. Auto-OIDC flow (advisory default: exitCode 0 even on conflicts_detected)
    const outLines: string[] = [];
    const errLines: string[] = [];
    let sawOidcFetch = false;
    let sawOidcExchange = false;
    let sawCheckPr = false;

    const oidcRes = await runCheckPrCliCommand({
      endpoint: "https://api.connectknot.com",
      dir: tmpDir,
      stepSummaryPath: summaryFile,
      env: {
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.actions.example/token?api-version=2.0",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gh_req_tok_123",
      },
      stdout: (m) => outLines.push(m),
      stderr: (m) => errLines.push(m),
      fetchImpl: async (url, init) => {
        const u = String(url);
        if (u.startsWith("https://oidc.actions.example/token")) {
          sawOidcFetch = true;
          const parsedUrl = new URL(u);
          assert.equal(parsedUrl.searchParams.get("api-version"), "2.0");
          assert.equal(parsedUrl.searchParams.get("audience"), "https://connectknot.com/mcp");
          assert.equal(new Headers(init?.headers).get("authorization"), "Bearer gh_req_tok_123");
          return new Response(JSON.stringify({ value: "eyJ_mock_github_oidc_jwt" }), { status: 200 });
        }
        if (u === "https://api.connectknot.com/api/auth/github-oidc") {
          sawOidcExchange = true;
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          assert.equal(body.oidc_token, "eyJ_mock_github_oidc_jwt");
          assert.equal(body.entity_id, "11111111-2222-4333-8444-555555555555");
          return new Response(
            JSON.stringify({
              access_token: "kn_oidc_exchanged_test_token_1234567890",
              entity_id: "11111111-2222-4333-8444-555555555555",
            }),
            { status: 200 },
          );
        }
        assert.equal(u, "https://api.connectknot.com/api/github/check-pr");
        sawCheckPr = true;
        assert.equal(
          new Headers(init?.headers).get("authorization"),
          "Bearer kn_oidc_exchanged_test_token_1234567890",
        );
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        assert.equal(body.pr_title, "Switch store to MongoDB");
        assert.deepEqual(body.changed_files, ["db.ts"]);
        assert.ok(String(body.diff_summary).includes("mongodb"));
        return new Response(JSON.stringify(sampleConflictResponse), { status: 200 });
      },
    });

    assert.equal(oidcRes.exitCode, 0);
    assert.equal(sawOidcFetch, true);
    assert.equal(sawOidcExchange, true);
    assert.equal(sawCheckPr, true);
    assert.equal(errLines.length, 0);
    assert.ok(outLines.join("\n").includes("CONFLICTS_DETECTED"));
    assert.equal(outLines.join("\n").includes("\u2014"), false);

    const summaryMd = readFileSync(summaryFile, "utf8");
    assert.ok(summaryMd.includes("### Knot PR Decision Guard"));
    assert.ok(summaryMd.includes("| conflict | constraint: primary-datastore |"));
    assert.equal(summaryMd.includes("\u2014"), false);

    // 2. KNOT_BEARER_TOKEN env + failOnConflict: true + json: true -> exitCode 1
    outLines.length = 0;
    const blockingRes = await runCheckPrCliCommand({
      endpoint: "https://api.connectknot.com",
      dir: tmpDir,
      failOnConflict: true,
      json: true,
      env: {
        KNOT_BEARER_TOKEN: "kn_agent_direct_bearer_token_1234567890",
      },
      stdout: (m) => outLines.push(m),
      stderr: (m) => errLines.push(m),
      fetchImpl: async (url, init) => {
        assert.equal(String(url), "https://api.connectknot.com/api/github/check-pr");
        assert.equal(
          new Headers(init?.headers).get("authorization"),
          "Bearer kn_agent_direct_bearer_token_1234567890",
        );
        return new Response(JSON.stringify(sampleConflictResponse), { status: 200 });
      },
    });
    assert.equal(blockingRes.exitCode, 1);
    const parsedOut = JSON.parse(outLines.join("\n")) as CliCheckPrResult;
    assert.equal(parsedOut.verdict, "conflicts_detected");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
