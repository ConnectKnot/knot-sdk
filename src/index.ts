import { createHash, randomBytes } from "node:crypto";
import type {
  DevelopmentConnectionResult, DevelopmentContextResult, DevelopmentContributionInput,
  DevelopmentContributionResult, DevelopmentQueryInput,
  EnterpriseCommitInput, EnterpriseQueryInput, EnterpriseQueryResult,
  SandboxSessionInput, SandboxExchangeInput, SandboxSessionResult, SandboxConnectionResult,
  SandboxContextResult, SandboxQueryInput, SandboxContributionInput, SandboxContributionResult,
  SandboxStatusResult, SubjectErasureReceipt, SubjectLineageResult,
  TemporalCommitReceipt, WebhookIngestInput, KnotEnvironment, PkcePair,
  CreateIngestDropInput, IngestDropCreated, IngestDropStatus,
  IngestFileInput, IngestUrlInput, IngestUploadReceipt, IngestReceiptSummary,
  PurgeIngestReceiptResult,
  PartnerCreateRoomInput, PartnerPostRoomEventInput, PartnerPostRoomEventResult,
  PartnerRoomDetailResult, PartnerRoomListResult, RoomScopeFilter, RoomStatusFilter,
} from "./types.js";

import type {
  ClarificationAnswer, ClarificationDecision, WebhookDelivery, WebhookEndpoint, WebhookEndpointInput,
} from "./webhooks.js";

export * from "./types.js";
export * from "./webhooks.js";
export * from "./compat.js";
export * from "./hooks.js";
export * from "./room-watch.js";
export * from "./mcp.js";
export * from "./rooms.js";
export * from "./user.js";

export class KnotError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly requestId?: string,
    public readonly retryAfter?: number,
    public readonly slotPreserved?: boolean,
    public readonly nextStep?: string,
  ) {
    super(message);
    this.name = "KnotError";
  }
}

/**
 * Generate a cryptographically secure RFC 7636 PKCE pair (S256).
 * Suitable for initializing partner connect sessions with Knot.
 */
export function generatePkcePair(length = 64): PkcePair {
  const byteLength = Math.max(32, Math.min(96, Math.floor((length * 3) / 4)));
  const verifier = randomBytes(byteLength)
    .toString("base64url")
    .slice(0, Math.max(43, Math.min(128, length)));
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return {
    verifier,
    challenge,
    method: "S256",
  };
}

export type CredentialProvider = string | (() => string | Promise<string>);

export interface KnotClientOptions {
  /** Server-only OAuth partner credential (knot_prod_*, knot_live_*, knot_sandbox_*, or knot_development_*). */
  secret?: string;
  /** EnterpriseBrain VPC credential string or async token callback (OAuth2 JWT / service key). */
  credential?: CredentialProvider;
  /** Alternative EnterpriseBrain / Track B API key field. */
  apiKey?: string;
  /** Default domain slug sent via X-Knot-Domain for EnterpriseBrain operations. */
  domain?: string;
  /** Explicit HTTPS base URL (e.g. https://production.connectknot.com/api or https://knot.internal.corp/v1). */
  baseUrl?: string;
  /** Explicit target environment. Inferred automatically from secret prefix if omitted. */
  environment?: KnotEnvironment;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

type Envelope<T> = { data: T; request_id: string };

// Zod's generated server models use Date. HTTP JSON carries ISO strings.
export type Wire<T> = T extends Date
  ? string
  : T extends readonly (infer U)[]
    ? Wire<U>[]
    : T extends object
      ? { [K in keyof T]: Wire<T[K]> }
      : T;

function inferEnvironment(secret: string): KnotEnvironment {
  if (secret.startsWith("knot_sandbox_")) return "sandbox";
  if (secret.startsWith("knot_development_")) return "development";
  if (secret.startsWith("knot_prod_") || secret.startsWith("knot_live_")) return "production";
  throw new Error("Invalid credential prefix. Expected knot_prod_*, knot_live_*, knot_sandbox_*, or knot_development_*");
}

function validateSecret(secret: string, environment: KnotEnvironment): void {
  if (environment === "sandbox") {
    if (!/^knot_sandbox_[A-Za-z0-9_-]{43}$/.test(secret)) {
      throw new Error("A valid sandbox credential (knot_sandbox_*) is required.");
    }
  } else if (environment === "development") {
    if (!/^knot_development_[A-Za-z0-9_-]{43}$/.test(secret)) {
      throw new Error("A valid development credential (knot_development_*) is required.");
    }
  } else {
    if (!/^knot_(prod|live)_[A-Za-z0-9_-]{43}$/.test(secret)) {
      throw new Error("A valid production credential (knot_prod_* or knot_live_*) is required.");
    }
  }
}

function validateBaseProtocol(base: URL): void {
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
  if (
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    (base.protocol !== "https:" && !(loopback && base.protocol === "http:"))
  ) {
    throw new Error("Use an HTTPS base URL, or a loopback HTTP development URL.");
  }
}

function normalizeEnterpriseBaseUrl(rawBase?: string): string {
  const base = new URL(rawBase ?? "https://production.connectknot.com/v1");
  validateBaseProtocol(base);
  const clean = base.toString().replace(/\/$/, "");
  if (base.pathname === "" || base.pathname === "/") {
    return `${clean}/v1`;
  }
  if (base.pathname.replace(/\/$/, "").endsWith("/api")) {
    return `${clean}/v1/eb`;
  }
  return clean;
}

/** Server SDK for Knot. No transcript storage, implicit cache or automatic writes. */
class KnotTransport {
  protected readonly baseUrl: string;
  protected readonly v1BaseUrl: string;
  protected readonly secret: string;
  protected readonly credentialProvider?: CredentialProvider;
  protected readonly domain?: string;
  protected readonly fetcher: typeof fetch;
  protected readonly timeoutMs: number;
  protected readonly environment: KnotEnvironment;
  protected readonly hasPartnerSecret: boolean;

  constructor(options: KnotClientOptions, explicitEnvironment?: KnotEnvironment) {
    if ("window" in globalThis) throw new Error("KnotClient is server-only. Open hosted consent from browser code instead.");
    this.fetcher = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) throw new Error("timeoutMs must be positive.");
    this.domain = options.domain;
    this.credentialProvider = options.credential ?? options.apiKey;

    if (options.secret !== undefined) {
      const env = explicitEnvironment ?? options.environment ?? inferEnvironment(options.secret ?? "");
      if (explicitEnvironment === "sandbox" && env !== "sandbox" && env !== "production") {
        throw new Error("A valid sandbox or production credential is required.");
      }
      validateSecret(options.secret ?? "", env);
      this.environment = env;

      const rawBase = options.baseUrl ?? "https://production.connectknot.com/api";
      const base = new URL(rawBase);
      validateBaseProtocol(base);
      if (!base.pathname.replace(/\/$/, "").endsWith("/api")) {
        throw new Error("Use an HTTPS API base URL, or a loopback HTTP development URL, ending in /api.");
      }
      this.baseUrl = base.toString().replace(/\/$/, "");
      this.v1BaseUrl = normalizeEnterpriseBaseUrl(this.baseUrl);
      this.secret = options.secret;
      this.hasPartnerSecret = true;
      return;
    }

    if (explicitEnvironment === "development") {
      throw new Error("KnotDevelopmentClient requires a development secret (knot_development_*).");
    }
    if (!this.credentialProvider) {
      throw new Error("Pass secret (Track A partner key), credential, or apiKey to construct KnotClient.");
    }

    this.environment = options.environment ?? "production";
    this.v1BaseUrl = normalizeEnterpriseBaseUrl(options.baseUrl);
    this.baseUrl = `${new URL(this.v1BaseUrl).origin}/api`;
    this.secret = typeof this.credentialProvider === "string" ? this.credentialProvider : "";
    this.hasPartnerSecret = false;
  }

  protected async resolveEnterpriseAuthHeader(): Promise<string> {
    if (typeof this.credentialProvider === "function") {
      const tok = await this.credentialProvider();
      return `Bearer ${tok}`;
    }
    if (typeof this.credentialProvider === "string" && this.credentialProvider) {
      return `Bearer ${this.credentialProvider}`;
    }
    return `Bearer ${this.secret}`;
  }

  protected async requestEnterprise<T>(path: string, method: string, body?: unknown, retry = false): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const authHeader = await this.resolveEnterpriseAuthHeader();
        const response = await this.fetcher(`${this.v1BaseUrl}${path}`, {
          method,
          redirect: "error",
          cache: "no-store",
          headers: {
            Authorization: authHeader,
            Accept: "application/json",
            ...(this.domain ? { "X-Knot-Domain": this.domain } : {}),
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        let result: unknown;
        try {
          result = await response.json();
        } catch {
          throw new KnotError(response.status, "invalid_response", "Knot returned an invalid response.");
        }
        if (!result || typeof result !== "object" || Array.isArray(result)) {
          throw new KnotError(response.status, "invalid_response", "Knot returned an invalid response.");
        }
        const envelope = result as Envelope<T> & { error?: { code?: string; message?: string } };
        if (!response.ok) {
          const rawRetry = response.headers.get("Retry-After");
          const retryAfter = rawRetry && /^\d+$/.test(rawRetry) ? Number(rawRetry) : undefined;
          throw new KnotError(
            response.status,
            envelope.error?.code ?? "request_failed",
            envelope.error?.message ?? "Knot request failed.",
            envelope.request_id,
            retryAfter,
          );
        }
        if (!("data" in envelope)) throw new KnotError(response.status, "invalid_response", "Knot returned an invalid response.");
        return envelope.data;
      } catch (error) {
        const canRetry = retry && attempt < 2 && (!(error instanceof KnotError) || [429, 503].includes(error.status));
        if (!canRetry) {
          if (error instanceof KnotError) throw error;
          throw new KnotError(0, "transport_error", "Knot could not be reached; no successful save is assumed.");
        }
        const delay = error instanceof KnotError && error.retryAfter
          ? Math.min(error.retryAfter * 1000, 2000)
          : 150 * 2 ** attempt;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    throw new KnotError(0, "transport_error", "Knot could not be reached.");
  }

  protected async request<T>(path: string, method: string, body?: unknown, retry = false): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const envPrefix = this.environment === "development" ? "/development" : "";
        const response = await this.fetcher(`${this.baseUrl}/partner/v1${envPrefix}${path}`, {
          method,
          redirect: "error",
          cache: "no-store",
          headers: {
            Authorization: `Bearer ${this.secret}`,
            Accept: "application/json",
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        let result: unknown;
        try {
          result = await response.json();
        } catch {
          throw new KnotError(response.status, "invalid_response", "Knot returned an invalid response.");
        }
        if (!result || typeof result !== "object" || Array.isArray(result)) {
          throw new KnotError(response.status, "invalid_response", "Knot returned an invalid response.");
        }
        const envelope = result as Envelope<T> & { error?: { code?: string; message?: string } };
        if (!response.ok) {
          const rawRetry = response.headers.get("Retry-After");
          const retryAfter = rawRetry && /^\d+$/.test(rawRetry) ? Number(rawRetry) : undefined;
          throw new KnotError(
            response.status,
            envelope.error?.code ?? "request_failed",
            envelope.error?.message ?? "Knot request failed.",
            envelope.request_id,
            retryAfter,
          );
        }
        if (!("data" in envelope)) throw new KnotError(response.status, "invalid_response", "Knot returned an invalid response.");
        return envelope.data;
      } catch (error) {
        const canRetry = retry && attempt < 2 && (!(error instanceof KnotError) || [429, 503].includes(error.status));
        // Never retry permission errors, consent exchanges or malformed successful responses.
        if (!canRetry) {
          if (error instanceof KnotError) throw error;
          throw new KnotError(0, "transport_error", "Knot could not be reached; no successful save is assumed.");
        }
        const delay = error instanceof KnotError && error.retryAfter
          ? Math.min(error.retryAfter * 1000, 2000)
          : 150 * 2 ** attempt;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    throw new KnotError(0, "transport_error", "Knot could not be reached.");
  }
}

export class KnotClient extends KnotTransport {
  constructor(options: KnotClientOptions) {
    if (options.secret !== undefined) {
      const env = options.environment ?? inferEnvironment(options.secret ?? "");
      if (env === "development") {
        throw new Error("Use KnotDevelopmentClient for development environment credentials.");
      }
      super(options, env);
      return;
    }
    super(options);
  }

  createConnectSession(input: SandboxSessionInput): Promise<Wire<SandboxSessionResult["data"]>> {
    return this.request("/connect-sessions", "POST", input);
  }

  exchangeConnectCode(input: SandboxExchangeInput & { state: string; expected_state: string }): Promise<Wire<SandboxConnectionResult["data"]>> {
    if (!input.expected_state || input.state !== input.expected_state) {
      throw new KnotError(400, "state_mismatch", "The authorization state does not match.");
    }
    const { state: _state, expected_state: _expected, ...body } = input;
    return this.request("/connect-exchanges", "POST", body);
  }

  getConnection(id: string): Promise<Wire<SandboxConnectionResult["data"]>> {
    return this.request(`/connections/${encodeURIComponent(id)}`, "GET", undefined, true);
  }

  commit(input: EnterpriseCommitInput): Promise<TemporalCommitReceipt> {
    return this.requestEnterprise("/context/upsert", "POST", input, true);
  }

  query(id: string, input: SandboxQueryInput): Promise<Wire<SandboxContextResult["data"]>>;
  query(input: EnterpriseQueryInput): Promise<EnterpriseQueryResult>;
  query(
    idOrInput: string | EnterpriseQueryInput,
    maybeInput?: SandboxQueryInput,
  ): Promise<Wire<SandboxContextResult["data"]> | EnterpriseQueryResult> {
    if (typeof idOrInput === "string") {
      return this.request(`/connections/${encodeURIComponent(idOrInput)}/context/query`, "POST", maybeInput!, true);
    }
    return this.requestEnterprise("/context/retrieve", "POST", idOrInput, true);
  }

  getLineage(
    subjectId: string,
    options?: { entityKey?: string; scopes?: string[] },
  ): Promise<SubjectLineageResult> {
    const qs = new URLSearchParams();
    if (options?.entityKey) qs.set("entityKey", options.entityKey);
    if (options?.scopes && options.scopes.length > 0) qs.set("scopes", options.scopes.join(","));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.requestEnterprise(
      `/subjects/${encodeURIComponent(subjectId)}/lineage${suffix}`,
      "GET",
      undefined,
      true,
    );
  }

  eraseSubjectKey(subjectId: string): Promise<SubjectErasureReceipt> {
    return this.requestEnterprise(
      `/subjects/${encodeURIComponent(subjectId)}/key`,
      "DELETE",
      undefined,
      false,
    );
  }

  ingestWebhook(input: WebhookIngestInput): Promise<TemporalCommitReceipt> {
    return this.requestEnterprise("/events/ingest", "POST", input, true);
  }

  contribute(id: string, input: SandboxContributionInput): Promise<Wire<SandboxContributionResult["data"]>> {
    return this.request(`/connections/${encodeURIComponent(id)}/contributions`, "POST", input, true);
  }

  /** Sequentially submit multiple contribution items under this connection. */
  async batchContribute(id: string, items: SandboxContributionInput[]): Promise<Wire<SandboxContributionResult["data"]>[]> {
    const results: Wire<SandboxContributionResult["data"]>[] = [];
    for (const item of items) {
      results.push(await this.contribute(id, item));
    }
    return results;
  }

  /**
   * Zero-LLM Context Seeder: deterministically decomposes Markdown bullets/rules
   * (e.g. from GitHub PRs, CLAUDE.md, Notion exports, or Linear specs) into typed,
   * idempotent context atoms and submits them under this connection.
   */
  async seedFromMarkdown(
    id: string,
    markdown: string,
    options?: { prefix?: string; maxItems?: number },
  ): Promise<Wire<SandboxContributionResult["data"]>[]> {
    const items = compileSeedMarkdown(markdown, options);
    return this.batchContribute(id, items);
  }

  /**
   * B2B Decision Compiler for GitHub Pull Requests: compiles a merged PR into
   * canonical architectural decision and constraint atoms under this connection.
   */
  async ingestGitHubPullRequest(
    id: string,
    pr: GitHubPullRequestDecisionInput,
  ): Promise<Wire<SandboxContributionResult["data"]>[]> {
    const items = compileGitHubPullRequest(pr);
    return this.batchContribute(id, items);
  }

  /** Read historical changes and audit entries for this connection. */
  async changes(id: string, options?: { query?: string; limit?: number }): Promise<Wire<SandboxContextResult["data"]["history"]>> {
    const res = await this.query(id, { query: options?.query ?? "context", limit: options?.limit });
    return res.history;
  }

  protected async requestIngest<T>(
    path: string,
    init: {
      method: string;
      jsonBody?: unknown;
      formData?: FormData;
      connectionId?: string;
    },
  ): Promise<T> {
    const authHeader = await this.resolveEnterpriseAuthHeader();
    const headers: Record<string, string> = {
      Authorization: authHeader,
      Accept: "application/json",
      ...(init.connectionId ? { "X-Knot-Connection-Id": init.connectionId } : {}),
      ...(init.jsonBody !== undefined ? { "Content-Type": "application/json" } : {}),
    };
    const response = await this.fetcher(`${this.baseUrl}${path}`, {
      method: init.method,
      redirect: "error",
      cache: "no-store",
      headers,
      ...(init.jsonBody !== undefined ? { body: JSON.stringify(init.jsonBody) } : {}),
      ...(init.formData ? { body: init.formData } : {}),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    let result: unknown;
    try {
      result = await response.json();
    } catch {
      throw new KnotError(response.status, "invalid_response", "Knot returned an invalid response.");
    }
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      throw new KnotError(response.status, "invalid_response", "Knot returned an invalid response.");
    }
    const envelope = result as {
      data?: T;
      request_id?: string;
      slotPreserved?: boolean;
      error?: { code?: string; message?: string; nextStep?: string; slotPreserved?: boolean };
    };
    if (!response.ok) {
      throw new KnotError(
        response.status,
        envelope.error?.code ?? "request_failed",
        envelope.error?.message ?? "Knot ingest request failed.",
        envelope.request_id,
        undefined,
        Boolean(envelope.slotPreserved || envelope.error?.slotPreserved),
        envelope.error?.nextStep,
      );
    }
    if (!("data" in envelope) || envelope.data === undefined) {
      throw new KnotError(response.status, "invalid_response", "Knot returned an invalid response.");
    }
    return envelope.data;
  }

  /** Mint a short-lived N-time drop link for multimodal file or URL ingestion. */
  createIngestDrop(input: CreateIngestDropInput = {}): Promise<IngestDropCreated> {
    const { connectionId, ...body } = input;
    return this.requestIngest<IngestDropCreated>("/ingest/drops", {
      method: "POST",
      jsonBody: body,
      connectionId,
    });
  }

  /** Inspect drop status and shred receipts without consuming an upload slot. */
  getIngestDropStatus(dropId: string, options?: { connectionId?: string }): Promise<IngestDropStatus> {
    return this.requestIngest<IngestDropStatus>(`/ingest/drops/${encodeURIComponent(dropId)}`, {
      method: "GET",
      connectionId: options?.connectionId,
    });
  }

  /** Upload a binary or text file directly into Knot context and immediately shred the payload. */
  ingestFile(input: IngestFileInput): Promise<IngestUploadReceipt> {
    const form = new FormData();
    const blob = toUploadBlob(input.file, input.mimeType ?? "application/octet-stream");
    form.append("file", blob, input.filename);
    if (input.entityHint) form.append("entityHint", input.entityHint);
    if (input.entityId) form.append("entityId", input.entityId);
    if (input.sharedKnotId) form.append("sharedKnotId", input.sharedKnotId);
    if (input.focusHint) form.append("focusHint", input.focusHint);
    if (input.replacesReceiptId) form.append("replacesReceiptId", input.replacesReceiptId);
    if (input.confirmShared) form.append("confirmShared", "true");
    return this.requestIngest<IngestUploadReceipt>("/ingest/files", {
      method: "POST",
      formData: form,
      connectionId: input.connectionId,
    });
  }

  /** Compile a web URL (or Figma URL with ephemeral token) into context atoms and shred fetched bytes. */
  ingestUrl(input: IngestUrlInput): Promise<IngestUploadReceipt> {
    const { connectionId, ...body } = input;
    return this.requestIngest<IngestUploadReceipt>("/ingest/url", {
      method: "POST",
      jsonBody: body,
      connectionId,
    });
  }

  /** List recent shredded ingest receipts for the authenticated tenant. */
  async listIngestReceipts(options?: {
    sharedKnotId?: string;
    limit?: number;
    connectionId?: string;
  }): Promise<IngestReceiptSummary[]> {
    const qs = new URLSearchParams();
    if (options?.sharedKnotId) qs.set("sharedKnotId", options.sharedKnotId);
    if (options?.limit) qs.set("limit", String(options.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await this.requestIngest<{ receipts: IngestReceiptSummary[] }>(`/ingest/receipts${suffix}`, {
      method: "GET",
      connectionId: options?.connectionId,
    });
    return res.receipts;
  }

  /** 1-click cascade purge of all extracted items and proposals produced by an ingest receipt. */
  purgeIngestReceipt(receiptId: string, options?: { connectionId?: string }): Promise<PurgeIngestReceiptResult> {
    return this.requestIngest<PurgeIngestReceiptResult>(`/ingest/receipts/${encodeURIComponent(receiptId)}`, {
      method: "DELETE",
      connectionId: options?.connectionId,
    });
  }

  disconnect(id: string): Promise<Wire<SandboxStatusResult["data"]>> {
    return this.request(`/connections/${encodeURIComponent(id)}`, "DELETE", undefined, true);
  }

  listRooms(
    connectionId: string,
    options?: { status?: RoomStatusFilter; scope?: RoomScopeFilter; sharedKnotId?: string },
  ): Promise<PartnerRoomListResult> {
    const qs = new URLSearchParams();
    if (options?.status) qs.set("status", options.status);
    if (options?.scope) qs.set("scope", options.scope);
    if (options?.sharedKnotId) qs.set("sharedKnotId", options.sharedKnotId);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.request(`/connections/${encodeURIComponent(connectionId)}/rooms${suffix}`, "GET", undefined, true);
  }

  getRoom(
    connectionId: string,
    roomId: string,
    options?: { mode?: "delta_from_checkpoint" | "full_audit"; sinceSeq?: number; limit?: number },
  ): Promise<PartnerRoomDetailResult> {
    const qs = new URLSearchParams();
    if (options?.mode) qs.set("mode", options.mode);
    if (options?.sinceSeq !== undefined) qs.set("sinceSeq", String(options.sinceSeq));
    if (options?.limit !== undefined) qs.set("limit", String(options.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.request(
      `/connections/${encodeURIComponent(connectionId)}/rooms/${encodeURIComponent(roomId)}${suffix}`,
      "GET",
      undefined,
      true,
    );
  }

  createRoom(connectionId: string, input: PartnerCreateRoomInput): Promise<PartnerRoomDetailResult> {
    return this.request(`/connections/${encodeURIComponent(connectionId)}/rooms`, "POST", input, false);
  }

  postRoomEvent(
    connectionId: string,
    roomId: string,
    input: PartnerPostRoomEventInput,
  ): Promise<PartnerPostRoomEventResult> {
    return this.request(
      `/connections/${encodeURIComponent(connectionId)}/rooms/${encodeURIComponent(roomId)}/events`,
      "POST",
      input,
      false,
    );
  }
}

function toUploadBlob(file: Blob | Uint8Array | Buffer | string, mimeType: string): Blob {
  if (typeof file === "string") {
    return new Blob([file], { type: mimeType });
  }
  if (!(file instanceof Uint8Array)) {
    return file;
  }
  const bytes = new Uint8Array(file.byteLength);
  bytes.set(file);
  return new Blob([bytes], { type: mimeType });
}

export function parseKnotDropUrl(dropUrl: string): { baseUrl: string; dropId: string; secret: string } {
  const parsed = new URL(dropUrl);
  validateBaseProtocol(parsed);
  const parts = parsed.pathname.split("/").filter(Boolean);
  const idx = parts.indexOf("drop");
  if (idx === -1 || !parts[idx + 1] || !parts[idx + 2]) {
    throw new Error("Invalid Knot drop URL. Expected format: https://host/drop/<dropId>/<secret>");
  }
  return {
    baseUrl: `${parsed.origin}/api`,
    dropId: decodeURIComponent(parts[idx + 1]!),
    secret: decodeURIComponent(parts[idx + 2]!),
  };
}

/** Upload a file directly to an N-time drop link without needing an authenticated KnotClient. */
export async function uploadToKnotDrop(params: {
  dropUrl?: string;
  baseUrl?: string;
  dropId?: string;
  secret?: string;
  file: Blob | Uint8Array | Buffer | string;
  filename: string;
  mimeType?: string;
  focusHint?: string;
  replacesReceiptId?: string;
  confirmShared?: boolean;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}): Promise<IngestUploadReceipt> {
  const resolved = params.dropUrl
    ? parseKnotDropUrl(params.dropUrl)
    : (() => {
        if (!params.dropId || !params.secret) {
          throw new Error("Pass either dropUrl or both dropId and secret.");
        }
        const rawBase = (params.baseUrl ?? "https://production.connectknot.com/api").replace(/\/$/, "");
        validateBaseProtocol(new URL(rawBase));
        return { baseUrl: rawBase.endsWith("/api") ? rawBase : `${rawBase}/api`, dropId: params.dropId, secret: params.secret };
      })();

  const form = new FormData();
  form.append("file", toUploadBlob(params.file, params.mimeType ?? "application/octet-stream"), params.filename);
  if (params.focusHint) form.append("focusHint", params.focusHint);
  if (params.replacesReceiptId) form.append("replacesReceiptId", params.replacesReceiptId);
  if (params.confirmShared) form.append("confirmShared", "true");

  const fetcher = params.fetcher ?? fetch;
  const response = await fetcher(`${resolved.baseUrl}/ingest/drops/${encodeURIComponent(resolved.dropId)}/upload`, {
    method: "POST",
    redirect: "error",
    cache: "no-store",
    headers: {
      Accept: "application/json",
      "X-Knot-Drop-Secret": resolved.secret,
    },
    body: form,
    signal: AbortSignal.timeout(params.timeoutMs ?? 30_000),
  });
  const body = (await response.json()) as {
    data?: IngestUploadReceipt;
    request_id?: string;
    slotPreserved?: boolean;
    error?: { code?: string; message?: string; nextStep?: string; slotPreserved?: boolean };
  };
  if (!response.ok || !body?.data) {
    throw new KnotError(
      response.status,
      body?.error?.code ?? "upload_failed",
      body?.error?.message ?? "Drop file upload failed.",
      body?.request_id,
      undefined,
      Boolean(body?.slotPreserved || body?.error?.slotPreserved),
      body?.error?.nextStep,
    );
  }
  return body.data;
}

/** Ingest an external URL directly into an N-time drop link without needing an authenticated KnotClient. */
export async function ingestUrlToKnotDrop(params: {
  dropUrl?: string;
  baseUrl?: string;
  dropId?: string;
  secret?: string;
  url: string;
  providerToken?: string;
  focusHint?: string;
  replacesReceiptId?: string;
  confirmShared?: boolean;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}): Promise<IngestUploadReceipt> {
  const resolved = params.dropUrl
    ? parseKnotDropUrl(params.dropUrl)
    : (() => {
        if (!params.dropId || !params.secret) {
          throw new Error("Pass either dropUrl or both dropId and secret.");
        }
        const rawBase = (params.baseUrl ?? "https://production.connectknot.com/api").replace(/\/$/, "");
        validateBaseProtocol(new URL(rawBase));
        return { baseUrl: rawBase.endsWith("/api") ? rawBase : `${rawBase}/api`, dropId: params.dropId, secret: params.secret };
      })();

  const fetcher = params.fetcher ?? fetch;
  const response = await fetcher(`${resolved.baseUrl}/ingest/drops/${encodeURIComponent(resolved.dropId)}/url`, {
    method: "POST",
    redirect: "error",
    cache: "no-store",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-Knot-Drop-Secret": resolved.secret,
    },
    body: JSON.stringify({
      url: params.url,
      ...(params.providerToken ? { providerToken: params.providerToken } : {}),
      ...(params.focusHint ? { focusHint: params.focusHint } : {}),
      ...(params.replacesReceiptId ? { replacesReceiptId: params.replacesReceiptId } : {}),
      ...(params.confirmShared ? { confirmShared: true } : {}),
    }),
    signal: AbortSignal.timeout(params.timeoutMs ?? 30_000),
  });
  const body = (await response.json()) as {
    data?: IngestUploadReceipt;
    request_id?: string;
    slotPreserved?: boolean;
    error?: { code?: string; message?: string; nextStep?: string; slotPreserved?: boolean };
  };
  if (!response.ok || !body?.data) {
    throw new KnotError(
      response.status,
      body?.error?.code ?? "url_ingest_failed",
      body?.error?.message ?? "Drop URL ingest failed.",
      body?.request_id,
      undefined,
      Boolean(body?.slotPreserved || body?.error?.slotPreserved),
      body?.error?.nextStep,
    );
  }
  return body.data;
}

export interface GitHubPullRequestDecisionInput {
  repo: string;
  number: number;
  title: string;
  body?: string | null;
  mergedAt?: string | null;
  labels?: string[];
}

function classifyMarkdownStatement(line: string): SandboxContributionInput["kind"] {
  const lower = line.toLowerCase();
  if (/\b(never|must|strictly|do not|don't|prohibited|mandatory|always|forbid)\b/.test(lower)) {
    return "constraint";
  }
  if (/\b(decided|migrated|chose|switched|selected|standardized|replaced|adopted)\b/.test(lower)) {
    return "decision";
  }
  if (/\b(prefer|preference|style|tone|concise|formatting)\b/.test(lower)) {
    return "preference";
  }
  if (/\b(stack|database|deploy|architecture|schema|endpoint|runtime|framework|monorepo|typescript|postgres|neon)\b/.test(lower)) {
    return "project_state";
  }
  return "fact";
}

/**
 * Deterministically compiles raw Markdown text into typed, idempotent Knot contribution inputs.
 */
export function compileSeedMarkdown(
  markdown: string,
  options?: { prefix?: string; maxItems?: number },
): SandboxContributionInput[] {
  const maxItems = Math.max(1, Math.min(options?.maxItems ?? 25, 50));
  const prefix = options?.prefix ? `${options.prefix.trim()}: ` : "";
  const lines = markdown.split(/\r?\n/);
  const items: SandboxContributionInput[] = [];
  const seen = new Set<string>();
  let inCodeFence = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("```")) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence || !trimmed || trimmed.startsWith("#") || trimmed.startsWith("<!--") || /^[-=*_]{3,}$/.test(trimmed)) {
      continue;
    }
    const cleaned = trimmed
      .replace(/^(?:[-*•+]|\d+[.)])\s+/, "")
      .replace(/^\[[ xX]\]\s+/, "")
      .trim();
    if (cleaned.length < 10 || cleaned.length > 1500) continue;

    const statement = `${prefix}${cleaned}`;
    const dedupeKey = statement.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const hash = createHash("sha256").update(statement).digest("base64url").slice(0, 24);
    items.push({
      idempotency_key: `seed_${hash}`,
      kind: classifyMarkdownStatement(cleaned),
      statement,
    });
    if (items.length >= maxItems) break;
  }

  return items;
}

/**
 * Deterministically compiles a merged GitHub Pull Request into canonical decision and constraint atoms.
 * Designed for zero-LLM GitHub Actions (`pull_request.closed` when `merged == true`) and B2B webhook pipelines.
 */
export function compileGitHubPullRequest(
  pr: GitHubPullRequestDecisionInput,
): SandboxContributionInput[] {
  const repo = pr.repo.trim();
  const title = pr.title.trim();
  if (!repo || !title || !Number.isInteger(pr.number) || pr.number <= 0) {
    throw new Error("compileGitHubPullRequest requires a valid repo, positive PR number, and title.");
  }

  const rawBody = (pr.body ?? "").replace(/<!--[\s\S]*?-->/g, "").trim();
  const firstParagraph = rawBody
    .split(/\r?\n\s*\r?\n/)[0]
    ?.replace(/^#+\s+/gm, "")
    .replace(/\r?\n+/g, " ")
    .trim()
    .slice(0, 320);

  const primaryStatement = `[${repo} PR #${pr.number}] Decided and merged: ${title}${firstParagraph ? ` — ${firstParagraph}` : ""}`;
  const prHash = createHash("sha256").update(`${repo}#${pr.number}:${title}`).digest("base64url").slice(0, 20);

  const atoms: SandboxContributionInput[] = [
    {
      idempotency_key: `gh_pr_${pr.number}_${prHash}`,
      kind: "decision",
      statement: primaryStatement,
    },
  ];

  if (rawBody) {
    const bulletAtoms = compileSeedMarkdown(rawBody, {
      prefix: `[${repo} PR #${pr.number}]`,
      maxItems: 5,
    }).filter((item) => item.kind === "decision" || item.kind === "constraint" || item.kind === "project_state");
    for (const atom of bulletAtoms) {
      if (atom.statement !== primaryStatement) {
        atoms.push(atom);
      }
    }
  }

  return atoms;
}

/** Explicit real-user development client. */
export class KnotDevelopmentClient extends KnotTransport {
  constructor(options: KnotClientOptions) {
    super(options, "development");
  }

  createConnectSession(input: SandboxSessionInput): Promise<Wire<SandboxSessionResult["data"]>> {
    return this.request("/connect-sessions", "POST", input);
  }

  exchangeConnectCode(input: SandboxExchangeInput & { state: string; expected_state: string }): Promise<Wire<DevelopmentConnectionResult["data"]>> {
    if (!input.expected_state || input.state !== input.expected_state) {
      throw new KnotError(400, "state_mismatch", "The authorization state does not match.");
    }
    const { state: _state, expected_state: _expected, ...body } = input;
    return this.request("/connect-exchanges", "POST", body);
  }

  getConnection(id: string): Promise<Wire<DevelopmentConnectionResult["data"]>> {
    return this.request(`/connections/${encodeURIComponent(id)}`, "GET", undefined, true);
  }

  query(id: string, input: DevelopmentQueryInput): Promise<Wire<DevelopmentContextResult["data"]>> {
    return this.request(`/connections/${encodeURIComponent(id)}/context/query`, "POST", input, true);
  }

  contribute(id: string, input: DevelopmentContributionInput): Promise<Wire<DevelopmentContributionResult["data"]>> {
    return this.request(`/connections/${encodeURIComponent(id)}/contributions`, "POST", input, true);
  }

  /** Sequentially submit multiple contribution items under this real-user connection. */
  async batchContribute(id: string, items: DevelopmentContributionInput[]): Promise<Wire<DevelopmentContributionResult["data"]>[]> {
    const results: Wire<DevelopmentContributionResult["data"]>[] = [];
    for (const item of items) {
      results.push(await this.contribute(id, item));
    }
    return results;
  }

  /**
   * Zero-LLM Context Seeder for real-user development connections.
   */
  async seedFromMarkdown(
    id: string,
    markdown: string,
    options?: { prefix?: string; maxItems?: number; entity_id?: string },
  ): Promise<Wire<DevelopmentContributionResult["data"]>[]> {
    const items = compileSeedMarkdown(markdown, options).map((item) => ({
      ...item,
      ...(options?.entity_id ? { entity_id: options.entity_id } : {}),
    }));
    return this.batchContribute(id, items);
  }

  /**
   * B2B Decision Compiler for GitHub Pull Requests on real-user development connections.
   */
  async ingestGitHubPullRequest(
    id: string,
    pr: GitHubPullRequestDecisionInput & { entity_id?: string },
  ): Promise<Wire<DevelopmentContributionResult["data"]>[]> {
    const items = compileGitHubPullRequest(pr).map((item) => ({
      ...item,
      ...(pr.entity_id ? { entity_id: pr.entity_id } : {}),
    }));
    return this.batchContribute(id, items);
  }

  /** Read historical changes and audit entries for this real-user connection. */
  async changes(id: string, options?: { query?: string; limit?: number }): Promise<Wire<DevelopmentContextResult["data"]["history"]>> {
    const res = await this.query(id, { query: options?.query ?? "context", limit: options?.limit });
    return res.history;
  }

  /**
   * Answers a clarification.needed event. The save uses this connection's current access.
   * Repeating the same answer returns the first result.
   */
  answerClarification(id: string, clarificationId: string, answer: ClarificationDecision): Promise<Wire<ClarificationAnswer>> {
    return this.request(`/connections/${encodeURIComponent(id)}/clarifications/${encodeURIComponent(clarificationId)}/decision`, "POST", answer, true);
  }

  listWebhookEndpoints(): Promise<Wire<WebhookEndpoint[]>> {
    return this.request("/webhook-endpoints", "GET", undefined, true);
  }

  /** The secret is returned only here and when it is rotated. Store it now. */
  createWebhookEndpoint(input: WebhookEndpointInput): Promise<Wire<{ endpoint: WebhookEndpoint; secret: string }>> {
    return this.request("/webhook-endpoints", "POST", input);
  }

  /** Changes an endpoint. Send status "active" to turn one back on. */
  updateWebhookEndpoint(endpointId: string, input: Partial<WebhookEndpointInput> & { status?: "active" | "disabled" }): Promise<Wire<WebhookEndpoint>> {
    return this.request(`/webhook-endpoints/${encodeURIComponent(endpointId)}`, "PATCH", input, true);
  }

  deleteWebhookEndpoint(endpointId: string): Promise<Wire<{ id: string; deleted: true }>> {
    return this.request(`/webhook-endpoints/${encodeURIComponent(endpointId)}`, "DELETE");
  }

  /** Returns a new secret. The old one keeps signing for 24 hours. */
  rotateWebhookSecret(endpointId: string): Promise<Wire<{ endpoint: WebhookEndpoint; secret: string; previous_secret_expires_at: string }>> {
    return this.request(`/webhook-endpoints/${encodeURIComponent(endpointId)}/rotate-secret`, "POST");
  }

  /** Sends one endpoint.test event now. */
  testWebhookEndpoint(endpointId: string): Promise<Wire<{ event_id: string; delivered: boolean; status_code: number | null; error_code: string | null }>> {
    return this.request(`/webhook-endpoints/${encodeURIComponent(endpointId)}/test`, "POST");
  }

  /** The last 50 deliveries. Kept for 30 days. */
  listWebhookDeliveries(endpointId: string): Promise<Wire<WebhookDelivery[]>> {
    return this.request(`/webhook-endpoints/${encodeURIComponent(endpointId)}/deliveries`, "GET", undefined, true);
  }

  disconnect(id: string): Promise<Wire<SandboxStatusResult["data"]>> {
    return this.request(`/connections/${encodeURIComponent(id)}`, "DELETE", undefined, true);
  }

  listRooms(
    connectionId: string,
    options?: { status?: RoomStatusFilter; scope?: RoomScopeFilter; sharedKnotId?: string },
  ): Promise<PartnerRoomListResult> {
    const qs = new URLSearchParams();
    if (options?.status) qs.set("status", options.status);
    if (options?.scope) qs.set("scope", options.scope);
    if (options?.sharedKnotId) qs.set("sharedKnotId", options.sharedKnotId);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.request(`/connections/${encodeURIComponent(connectionId)}/rooms${suffix}`, "GET", undefined, true);
  }

  getRoom(
    connectionId: string,
    roomId: string,
    options?: { mode?: "delta_from_checkpoint" | "full_audit"; sinceSeq?: number; limit?: number },
  ): Promise<PartnerRoomDetailResult> {
    const qs = new URLSearchParams();
    if (options?.mode) qs.set("mode", options.mode);
    if (options?.sinceSeq !== undefined) qs.set("sinceSeq", String(options.sinceSeq));
    if (options?.limit !== undefined) qs.set("limit", String(options.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.request(
      `/connections/${encodeURIComponent(connectionId)}/rooms/${encodeURIComponent(roomId)}${suffix}`,
      "GET",
      undefined,
      true,
    );
  }

  createRoom(connectionId: string, input: PartnerCreateRoomInput): Promise<PartnerRoomDetailResult> {
    return this.request(`/connections/${encodeURIComponent(connectionId)}/rooms`, "POST", input, false);
  }

  postRoomEvent(
    connectionId: string,
    roomId: string,
    input: PartnerPostRoomEventInput,
  ): Promise<PartnerPostRoomEventResult> {
    return this.request(
      `/connections/${encodeURIComponent(connectionId)}/rooms/${encodeURIComponent(roomId)}/events`,
      "POST",
      input,
      false,
    );
  }
}

export interface RegisterDynamicClientOptions {
  /** Name of the application (e.g. 'Customer Support AI'). */
  name: string;
  /** Allowed OAuth callback redirect URIs. */
  redirectUris: string[];
  /** Explicit API baseUrl. Defaults to https://production.connectknot.com/api if omitted. */
  baseUrl?: string;
  fetch?: typeof fetch;
}

export interface RegisterDynamicClientResult {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: string;
}

/**
 * Register an OAuth client dynamically via RFC 7591 OAuth Dynamic Client Registration.
 * Enables zero-auth, instant onboarding for frontend prototypes and local dev.
 */
export async function registerDynamicClient(
  options: RegisterDynamicClientOptions,
): Promise<RegisterDynamicClientResult> {
  const baseUrl = options.baseUrl || "https://production.connectknot.com/api";
  const fetcher = options.fetch || fetch;
  const res = await fetcher(`${baseUrl.replace(/\/+$/, "")}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: options.name,
      redirect_uris: options.redirectUris,
    }),
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as any;
    throw new KnotError(
      res.status,
      err.error || "registration_failed",
      err.error_description || "Failed to register dynamic OAuth client",
    );
  }
  return (await res.json()) as RegisterDynamicClientResult;
}
