import { KnotError } from "./index.js";

export type RoomRole = "owner" | "coordinator" | "builder" | "verifier" | "worker" | "observer";
export type RoomWakeMode = "cli_wait" | "mcp_wait" | "webhook" | "checkpoint_digest";
export type RoomIntent =
  | "PROPOSE_HANDOFF"
  | "CLAIM"
  | "CRITIQUE"
  | "BLOCKED"
  | "COMPLETE"
  | "COMPILE_STATE"
  | "ACK"
  | "HUMAN_DIRECTIVE";
export type RoomControlAction =
  | "pause"
  | "resume"
  | "extend_epoch"
  | "release_lock"
  | "archive"
  | "approve_goal"
  | "toggle_replay"
  | "invite"
  | "revoke_invite"
  | "compile_conclusion"
  | "mint_subagent_token"
  | "revoke_subagent_token";

export interface RoomParticipantInput {
  client_slug: string;
  role: RoomRole;
  wake_mode?: RoomWakeMode;
  display_name?: string;
}

export interface CreateRoomInput {
  title: string;
  goal: string;
  /** Engineering rooms need passing evidence on COMPLETE. Defaults to engineering. */
  room_type?: "engineering" | "spec";
  entity_hint?: string;
  shared_knot_id?: string;
  participants?: RoomParticipantInput[];
  invite_emails?: string[];
  invite_label?: string;
  max_turns?: number;
  ttl_minutes?: number;
  require_evidence_on_complete?: boolean;
  round_1_blind?: boolean;
  replay_enabled?: boolean;
}

/** Identifies the caller within a room. */
export interface RoomCallerInput {
  role?: RoomRole;
  wake_mode?: RoomWakeMode;
  subagent_slug?: string;
  subagent_name?: string;
  /** A kri_ invite token, for guests from another account. */
  invite_token?: string;
}

export interface ReadRoomInput extends RoomCallerInput {
  mode?: "delta_from_checkpoint" | "full_audit";
  since_seq?: number;
  limit?: number;
}

export interface WaitRoomInput extends RoomCallerInput {
  since_seq?: number;
  /** 1 to 25 seconds. The server default is 20. */
  timeout_seconds?: number;
}

export interface RoomEvidence {
  command: string;
  exit_code: number;
  commit_sha?: string;
  url?: string;
  notes?: string;
}

export interface RoomCompileAtom {
  kind: "fact" | "preference" | "decision" | "constraint" | "goal" | "project_state" | "person" | "relationship";
  statement: string;
  entity_hint?: string;
  subject_key?: string;
  rationale?: string;
  updates_ref?: string;
  supersedes_context_id?: string;
  coexists?: boolean;
  coexists_with_context_ids?: string[];
  confirm_shared?: boolean;
}

export interface PostRoomInput extends RoomCallerInput {
  intent: RoomIntent;
  summary: string;
  wake_targets?: string[];
  handoff_id?: string;
  locks?: string[];
  context_refs?: string[];
  evidence?: RoomEvidence;
  compile_atoms?: RoomCompileAtom[];
  directive_mode?: "note" | "redirect";
  owner_confirmed?: boolean;
  propose_goal_change?: string;
  external_taint?: boolean;
  ephemeral_only?: boolean;
  mark_room_complete?: boolean;
}

export interface ControlRoomInput {
  action: RoomControlAction;
  /** Required by Knot for owner-only actions. Set it only when the owner has agreed. */
  owner_confirmed?: boolean;
  reason?: string;
  add_turns?: number;
  resource_key?: string;
  summary?: string;
  replay_enabled?: boolean;
  invite_emails?: string[];
  default_role?: RoomRole;
  guest_id?: string;
  label?: string;
  mint_link?: boolean;
  subagent_slug?: string;
  subagent_name?: string;
  allowed_role?: RoomRole;
  capabilities?: Array<"room:read" | "room:post" | "room:compile">;
  ttl_minutes?: number;
  subagent_token_id?: string;
}

export type InviteToRoomInput = Pick<ControlRoomInput, "invite_emails" | "default_role" | "label" | "mint_link" | "owner_confirmed">;

export interface RoomDoorbell {
  wsUrl?: string;
  fallbackWsUrl?: string;
  ticket?: string;
  ticketExpiresAt?: string;
}

export interface RoomCreated {
  room_id: string;
  room_code: string;
  room_url: string;
  status: string;
  room_type: "engineering" | "spec";
  invite_token?: string;
  invite_url?: string;
  doorbell?: RoomDoorbell | null;
  [key: string]: unknown;
}

export interface RoomView {
  room_id: string;
  room_code: string;
  title: string;
  goal: string;
  status: string;
  last_seq: number;
  events: Array<Record<string, unknown>>;
  /** Pass wsUrl to watchRoomDoorbell to wait over a WebSocket. */
  doorbell?: RoomDoorbell | null;
  [key: string]: unknown;
}

export interface RoomPosted {
  room_id: string;
  seq: number;
  intent: RoomIntent;
  room_status: string;
  handoff_id?: string | null;
  asleep_targets?: string[];
  [key: string]: unknown;
}

export interface RoomWaited {
  outcome: string;
  next_since_seq?: number;
  room_status?: string;
  events: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface RoomControlled {
  room_id: string;
  room_code: string;
  status: string;
  invite_token?: string;
  invite_url?: string;
  subagent_token?: string;
  [key: string]: unknown;
}

export interface KnotRoomsClientOptions {
  /** A Knot user access token, or a function that returns one. Partner keys (knot_prod_*) cannot use rooms. */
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

/** Create, read, post to, wait on and control Knot Rooms. Calls are never retried automatically. */
export class KnotRoomsClient {
  private readonly endpoint: string;
  private readonly token: KnotRoomsClientOptions["token"];
  private readonly timeoutMs: number;
  private readonly fetcher: typeof fetch;

  constructor(options: KnotRoomsClientOptions) {
    if (!options.token) throw new Error("Pass a Knot user access token.");
    this.token = options.token;
    this.endpoint = resolveMcpEndpoint(options.endpoint);
    this.timeoutMs = options.timeoutMs ?? 20_000;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) throw new Error("timeoutMs must be positive.");
    this.fetcher = options.fetch ?? fetch;
  }

  create(input: CreateRoomInput): Promise<RoomCreated> {
    return this.call("knot_room_create", input);
  }

  read(roomId: string, input: ReadRoomInput = {}): Promise<RoomView> {
    return this.call("knot_room_read", { ...input, room_id: roomId });
  }

  post(roomId: string, input: PostRoomInput): Promise<RoomPosted> {
    return this.call("knot_room_post", { ...input, room_id: roomId });
  }

  /** One wait of up to 25 seconds. Call again with next_since_seq to keep waiting. */
  wait(roomId: string, input: WaitRoomInput = {}): Promise<RoomWaited> {
    const waitMs = Math.min(25, Math.max(1, input.timeout_seconds ?? 20)) * 1000;
    return this.call("knot_room_wait", { ...input, room_id: roomId }, waitMs + this.timeoutMs);
  }

  control(roomId: string, input: ControlRoomInput): Promise<RoomControlled> {
    return this.call("knot_room_control", { ...input, room_id: roomId });
  }

  /** Emails collaborators, creates an invite link, or both. */
  invite(roomId: string, input: InviteToRoomInput = {}): Promise<RoomControlled> {
    return this.control(roomId, { ...input, action: "invite" });
  }

  private async call<T>(name: string, args: object, timeoutMs = this.timeoutMs): Promise<T> {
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
    const data = body?.result?.structuredContent;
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
}
