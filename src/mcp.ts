import { KnotError } from "./index.js";

export interface KnotMcpOptions {
  /** A Knot user access token, or a function that returns one. Partner keys (knot_prod_*) cannot be used here. */
  token: string | (() => string | Promise<string>);
  /** Defaults to https://api.connectknot.com/mcp. */
  endpoint?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

function resolveMcpEndpoint(raw = "https://api.connectknot.com/mcp"): string {
  const url = new URL(raw);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== "https:" && !(loopback && url.protocol === "http:"))) {
    throw new Error("Use an HTTPS endpoint, or a loopback HTTP development URL.");
  }
  const clean = url.toString().replace(/\/+$/, "");
  return clean.endsWith("/mcp") ? clean : `${clean}/mcp`;
}

/** Some tools reply with JSON text only. */
function parseText(text?: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text ?? "");
    return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Calls Knot tools as a signed-in user. Calls are never retried automatically. */
export class KnotMcpTransport {
  private readonly endpoint: string;
  private readonly token: KnotMcpOptions["token"];
  protected readonly timeoutMs: number;
  protected readonly fetcher: typeof fetch;

  constructor(options: KnotMcpOptions) {
    if (!options.token) throw new Error("Pass a Knot user access token.");
    this.token = options.token;
    this.endpoint = resolveMcpEndpoint(options.endpoint);
    this.timeoutMs = options.timeoutMs ?? 20_000;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) throw new Error("timeoutMs must be positive.");
    this.fetcher = options.fetch ?? fetch;
  }

  /** Calls one tool by name. Throws KnotError when Knot refuses. */
  async call<T = Record<string, unknown>>(name: string, args: object = {}, timeoutMs = this.timeoutMs): Promise<T> {
    const token = typeof this.token === "function" ? await this.token() : this.token;
    let response: Response;
    let body: {
      result?: { isError?: boolean; structuredContent?: Record<string, unknown>; content?: Array<{ text?: string }> };
      error?: { code?: number | string; message?: string } | string;
      error_description?: string;
    };
    try {
      response = await this.fetcher(this.endpoint, {
        method: "POST",
        redirect: "error",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new KnotError(0, "transport_error", "Knot could not be reached. The request may or may not have been applied.");
    }
    try {
      body = (await response.json()) as typeof body;
    } catch {
      throw new KnotError(response.status, "invalid_response", "Knot returned an invalid response.");
    }
    const retry = response.headers.get("Retry-After");
    const retryAfter = retry && /^\d+$/.test(retry) ? Number(retry) : undefined;
    if (!response.ok || body?.error) {
      const error = body?.error;
      const code = typeof error === "string" ? error : String(error?.code ?? "request_failed");
      const message = (typeof error === "object" ? error?.message : body?.error_description) ?? "Knot request failed.";
      throw new KnotError(response.status, code, message, undefined, retryAfter);
    }
    const data = body?.result?.structuredContent ?? parseText(body?.result?.content?.[0]?.text);
    if (body?.result?.isError) {
      throw new KnotError(
        response.status,
        typeof data?.reason === "string" ? data.reason : "request_refused",
        body.result.content?.[0]?.text ?? "Knot refused the request.",
        undefined,
        retryAfter,
        undefined,
        typeof data?.next_step === "string" ? data.next_step : undefined,
      );
    }
    if (!data) throw new KnotError(response.status, "invalid_response", "Knot returned an invalid response.");
    return data as T;
  }

  /** Calls one of Knot's web routes with the same token. Used for files, which tools cannot carry. */
  protected async api<T>(path: string, body: object, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    return this.apiRequest<T>(path, "POST", body, options);
  }

  /** Calls a Knot GET route with the same token and error mapping. */
  protected async apiGet<T>(path: string, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    return this.apiRequest<T>(path, "GET", undefined, options);
  }

  private async apiRequest<T>(
    path: string,
    method: "GET" | "POST",
    body?: object,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    const token = typeof this.token === "function" ? await this.token() : this.token;
    const timeout = AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs);
    let response: Response;
    let data: Record<string, unknown>;
    try {
      response = await this.fetcher(`${this.endpoint.slice(0, -"/mcp".length)}${path}`, {
        method,
        redirect: "error",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      });
    } catch (err) {
      if (options.signal?.aborted) throw err;
      throw new KnotError(0, "transport_error", "Knot could not be reached. The request may or may not have been applied.");
    }
    try {
      data = (await response.json()) as Record<string, unknown>;
    } catch {
      throw new KnotError(response.status, "invalid_response", "Knot returned an invalid response.");
    }
    if (!response.ok) {
      const text = (value: unknown) => (typeof value === "string" ? value : undefined);
      throw new KnotError(
        response.status,
        text(data.reason) ?? text(data.error) ?? "request_failed",
        text(data.message) ?? "Knot request failed.",
        undefined,
        typeof data.retry_after_seconds === "number" ? data.retry_after_seconds : undefined,
        undefined,
        text(data.next_step),
      );
    }
    return data as T;
  }
}
