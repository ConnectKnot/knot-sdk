import { KnotMcpTransport, type KnotMcpOptions } from "./mcp.js";
import type { ListRoomsInput, RoomListItem, RoomListResult, RoomScopeFilter, RoomStatusFilter } from "./types.js";
import {
  attachRoomFile,
  deleteRoomFile,
  downloadRoomFile,
  type DownloadedRoomFile,
  type RoomFile,
  type RoomFileDeleteResult,
  type RoomFileInput,
  type RoomFileOptions,
  type RoomFileTransport,
} from "./room-files.js";

export type { DownloadedRoomFile, RoomFile, RoomFileDeleteResult, RoomFileInput, RoomFileOptions, RoomFileType } from "./room-files.js";
export type { ListRoomsInput, RoomListItem, RoomListResult, RoomScopeFilter, RoomStatusFilter } from "./types.js";

export type RoomRole = "owner" | "coordinator" | "builder" | "verifier" | "worker" | "observer";
export type RoomHumanPermission = "view_files" | "add_notes" | "facilitator";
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
  | "update_guest_permission"
  | "update_shared_permission"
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
  title?: string;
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
  add_minutes?: number;
  resource_key?: string;
  summary?: string;
  replay_enabled?: boolean;
  invite_emails?: string[];
  default_role?: RoomRole;
  human_permission?: RoomHumanPermission;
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

export type InviteToRoomInput = Pick<ControlRoomInput, "invite_emails" | "default_role" | "human_permission" | "label" | "mint_link" | "owner_confirmed">;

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

/** A file in a room read. `details` holds its name and a short summary, marked as untrusted text. */
export interface RoomFileListing {
  id: string;
  type: string;
  size_bytes: number;
  added_by: string;
  added_at: string;
  details: string;
}

export interface RoomView {
  room_id: string;
  room_code: string;
  title: string;
  goal: string;
  status: string;
  last_seq: number;
  events: Array<Record<string, unknown>>;
  /** The newest 20 files. Left out when the room has none. */
  files?: RoomFileListing[];
  files_total?: number;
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

export type KnotRoomsClientOptions = KnotMcpOptions;

function matchesStatusFilter(status: string, filter?: RoomStatusFilter): boolean {
  if (!filter || filter === "all") return true;
  if (filter === "archived") return status === "archived";
  if (filter === "completed") return status === "completed";
  return status === "running" || status.startsWith("paused_");
}

function matchesScopeFilter(room: RoomListItem, filter?: RoomScopeFilter): boolean {
  if (!filter || filter === "all") return true;
  if (filter === "guest") return room.accessRole === "guest";
  if (filter === "shared") return Boolean(room.sharedKnotId);
  return !room.sharedKnotId && room.accessRole !== "guest";
}

/** Create, list, read, post to, wait on and control Knot Rooms. Calls are never retried automatically. */
export class KnotRoomsClient extends KnotMcpTransport {
  /** Lists rooms accessible to the token. Filters status and scope client-side. */
  async list(input: ListRoomsInput = {}): Promise<RoomListResult> {
    const qs = new URLSearchParams();
    if (input.sharedKnotId) qs.set("sharedKnotId", input.sharedKnotId);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const raw = await this.apiGet<RoomListResult>(`/api/rooms${suffix}`);
    const rooms = (Array.isArray(raw.rooms) ? raw.rooms : [])
      .filter((room) => matchesStatusFilter(room.status, input.status))
      .filter((room) => matchesScopeFilter(room, input.scope));
    return {
      rooms,
      total: rooms.length,
      ...(raw.starterRoomEligible !== undefined ? { starterRoomEligible: raw.starterRoomEligible } : {}),
    };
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

  /** Updates a guest's human permission tier. Owner only. */
  updateGuestPermission(
    roomId: string,
    guestId: string,
    humanPermission: RoomHumanPermission,
    options?: { owner_confirmed?: boolean },
  ): Promise<RoomControlled> {
    return this.control(roomId, {
      action: "update_guest_permission",
      guest_id: guestId,
      human_permission: humanPermission,
      ...(options?.owner_confirmed !== undefined ? { owner_confirmed: options.owner_confirmed } : {}),
    });
  }

  /** Updates the default human permission tier for Shared Knot members in this room. Owner only. */
  updateSharedPermission(
    roomId: string,
    humanPermission: RoomHumanPermission,
    options?: { owner_confirmed?: boolean },
  ): Promise<RoomControlled> {
    return this.control(roomId, {
      action: "update_shared_permission",
      human_permission: humanPermission,
      ...(options?.owner_confirmed !== undefined ? { owner_confirmed: options.owner_confirmed } : {}),
    });
  }

  /** Adds a JPEG, PNG, HEIC, MP4, MOV or PDF. Photos and PDFs can be 25 MB, and videos 100 MB. */
  attach(roomId: string, file: RoomFileInput, options?: RoomFileOptions): Promise<RoomFile> {
    return attachRoomFile(this.files(), roomId, file, options);
  }

  /** Lists the newest 20 files in a room and the total file count. */
  async listFiles(roomId: string, options: RoomFileOptions = {}): Promise<{ files: RoomFileListing[]; total: number }> {
    const view = await this.read(roomId, {
      mode: "delta_from_checkpoint",
      limit: 1,
      ...(options.invite_token ? { invite_token: options.invite_token } : {}),
    });
    const files = view.files ?? [];
    return { files, total: view.files_total ?? files.length };
  }

  /** Deletes a file from a room (or cancels an unfinished upload). */
  deleteFile(fileId: string, options?: RoomFileOptions): Promise<RoomFileDeleteResult> {
    return deleteRoomFile(this.files(), fileId, options);
  }

  /** Downloads a file by its id from read(). Use variant "jpeg" for the JPEG copy of a photo. */
  download(fileId: string, options?: RoomFileOptions & { variant?: "original" | "jpeg" }): Promise<DownloadedRoomFile> {
    return downloadRoomFile(this.files(), fileId, options);
  }

  private files(): RoomFileTransport {
    return { api: (path, body, options) => this.api(path, body, options), fetch: this.fetcher.bind(globalThis) as typeof fetch };
  }
}
