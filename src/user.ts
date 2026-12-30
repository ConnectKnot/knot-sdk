import { randomUUID } from "node:crypto";
import { KnotMcpTransport, type KnotMcpOptions } from "./mcp.js";
import { KnotRoomsClient } from "./rooms.js";

export type MemoryKind = "fact" | "decision" | "constraint" | "goal" | "project_state" | "preference" | "person" | "relationship";
export type HandoffStatus = "accepted" | "working" | "completed" | "interrupted" | "rejected";

type Result = Record<string, unknown>;

/** Works in one shared knot instead of the connection's active one. */
export interface SharedKnotInput {
  shared_knot_id?: string;
  /** A registered agent acting in the shared knot. */
  agent_id?: string;
}

/** One record. State at most one relation: replaces, stands beside, or new. */
export interface MemoryInput {
  kind: MemoryKind;
  statement: string;
  rationale?: string;
  /** Names one claim. Records sharing it are versions of that claim. */
  subject_key?: string;
  /** This record replaces that one. */
  supersedes_context_id?: string;
  /** A short reference from a read, such as K1:a3f9, for the record this one replaces. */
  updates_ref?: string;
  /** This record stands beside related records. */
  coexists?: boolean;
  coexists_with_context_ids?: string[];
  /** This record replaces nothing. */
  new_subject?: boolean;
  /** "strict_clarification" makes Knot ask instead of deciding. */
  reconcile_mode?: "strict_clarification";
  epistemic_type?: "mutable_state" | "episodic_event" | "candidate_hedge";
  topic?: string;
  depends_on_premise_ids?: string[];
  invalidates_premise_ids?: string[];
  confidence?: "high" | "medium" | "low" | "unknown";
  /** A short exact quote from the source, up to 240 characters. */
  quote?: string;
  locator?: Record<string, unknown>;
  observed_at?: string;
  /** Set only after the person agrees to share something that looks personal. */
  confirm_shared?: boolean;
}

export interface SaveMemoryInput extends MemoryInput, SharedKnotInput {
  /** The project. */
  entity_hint?: string;
  /** Saves to the personal knot, whatever the active scope is. */
  personal?: boolean;
  /** Reuse it only to retry the same text. One is made for you when omitted. */
  idempotency_key?: string;
  source_metadata?: Record<string, unknown>;
  interaction_ref?: string;
}

export interface SaveManyInput extends SharedKnotInput {
  projects?: Array<{ name: string; description?: string; items: MemoryInput[] }>;
  items?: Array<MemoryInput & { entity_hint?: string }>;
  /** Defaults to "clarify": Knot asks about conflicts and saves the rest. */
  on_conflict?: "clarify" | "contest" | "replace_own";
  personal?: boolean;
  confirm_shared?: boolean;
  idempotency_key?: string;
  source_metadata?: Record<string, unknown>;
}

export interface SavedMemory extends Result {
  /** "approved" when saved. "needs_clarification" means nothing was saved. */
  status: string;
  context_id?: string;
  subject_key?: string | null;
}

export interface ReadMemoryInput extends SharedKnotInput {
  query?: string;
  entity_hint?: string;
}

export interface FindMemoryInput extends ReadMemoryInput {
  query_mode?: "active" | "historical" | "trajectory";
  scope?: "all";
}

export interface RecoverMemoryInput extends ReadMemoryInput {
  focus_id?: string;
  limit?: number;
  cursor?: string;
}

export interface ListMemoryInput extends ReadMemoryInput {
  /** 1 to 50. */
  limit?: number;
  cursor?: string;
  offset?: number;
}

export interface MemoryHistoryInput extends SharedKnotInput {
  /** Any version of the record. */
  context_id?: string;
  subject_key?: string;
  entity_hint?: string;
  format?: "knot" | "ucs_v1";
}

export interface ActivityInput {
  project_label?: string;
  thread_key?: string;
  replaces_thread_key?: string;
  status?: "active" | "paused" | "completed";
  end_reason?: "completed" | "abandoned";
  task_summary: string;
  activity_summary: string;
  observed_at?: string;
}

export interface SnapshotInput {
  mode: "baseline" | "incremental";
  idempotency_key?: string;
  interaction_ref?: string;
  items?: Array<Pick<MemoryInput, "kind" | "statement" | "subject_key" | "observed_at" | "confidence" | "supersedes_context_id" | "coexists_with_context_ids"> & { entity_hint?: string }>;
  activities?: ActivityInput[];
  acknowledged_refs?: Array<{ type: "context" | "activity"; id: string }>;
}

export interface CreateHandoffInput {
  /** The AI to hand to, such as "claude" or "cursor". */
  destination_client_id: string;
  task: string;
  context_refs?: string[];
  payload?: Record<string, unknown>;
}

export interface ListHandoffsInput {
  origin?: string;
  destination?: string;
  status?: HandoffStatus | "proposed";
  limit?: number;
}

export interface ShareProjectInput {
  entity_hint?: string;
  shared_knot_id?: string;
  invite_emails?: string[];
  create_link?: boolean;
  /** Set only after the person agrees that members will see the project's existing records. */
  confirm_convert?: boolean;
  set_active_scope?: boolean;
}

export interface SetScopeInput {
  shared_knot_id?: string;
  personal?: true;
  workspace_id?: string;
  workspace_name?: string;
}

export interface UploadLinkInput {
  entity_hint?: string;
  shared_knot_id?: string;
  max_uploads?: number;
  ttl_seconds?: number;
  focus_hint?: string;
  replaces_receipt_id?: string;
}

export interface AddUrlInput {
  entity_hint?: string;
  shared_knot_id?: string;
  focus_hint?: string;
  confirm_shared?: boolean;
  replaces_receipt_id?: string;
}

/**
 * Everything a person's connected AI can do in Knot, using that person's access token.
 * Partner apps that act for many users use KnotClient instead.
 */
export class KnotUserClient extends KnotMcpTransport {
  readonly rooms: KnotRoomsClient;

  constructor(options: KnotMcpOptions) {
    super(options);
    this.rooms = new KnotRoomsClient(options);
  }

  /** What this connection can read and do. */
  status() { return this.call("get_knot_connection_status"); }

  // Records

  save(input: SaveMemoryInput): Promise<SavedMemory> {
    return this.call("propose_context", { ...input, idempotency_key: input.idempotency_key ?? randomUUID() });
  }

  /** Each record gets its own status, so check every one. */
  saveMany(input: SaveManyInput) {
    return this.call("batch_propose_context", { ...input, idempotency_key: input.idempotency_key ?? randomUUID() });
  }

  saveSnapshot(input: SnapshotInput) {
    return this.call("sync_context_snapshot", { ...input, idempotency_key: input.idempotency_key ?? randomUUID() });
  }

  /** Current records about one topic. */
  find(input: FindMemoryInput = {}) { return this.call("get_relevant_context", input); }

  /** Records, recent changes and current work, for starting a session. Long text is shortened. */
  recover(input: RecoverMemoryInput = {}) { return this.call("get_context_recovery", input); }

  /** Pages through every current record this connection can read. */
  list(input: ListMemoryInput = {}) { return this.call("get_shared_understanding", input); }

  search(query: string, input: { offset?: number; scope?: "all" } = {}) { return this.call("search_context", { ...input, query }); }

  /** Every version of a record, with full text. */
  history(input: MemoryHistoryInput) { return this.call("get_lineage", input); }

  /** What changed since a time. */
  changes(since: string | Date, input: { origin_client_id?: string } = {}) {
    return this.call("context_diff", { ...input, since_timestamp: typeof since === "string" ? since : since.toISOString() });
  }

  /** Permanently deletes records and their earlier versions. This cannot be undone. */
  delete(contextIds: string[], input: SharedKnotInput & { reason?: string } = {}) {
    return this.call("retract_context", { ...input, context_ids: contextIds });
  }

  /** Personal records the person chose to share with this connection. */
  listSelected(input: { offset?: number } = {}) { return this.call("list_context", input); }

  getSelected(contextId: string) { return this.call("get_context", { context_id: contextId }); }

  // Handoffs and activity

  createHandoff(input: CreateHandoffInput) { return this.call("create_handoff", input); }

  /** Handoffs waiting for this connection. */
  pendingHandoffs() { return this.call("check_pending_handoffs"); }

  /** Every handoff between the person's AIs. */
  listHandoffs(input: ListHandoffsInput = {}) { return this.call("list_handoffs", input); }

  updateHandoff(handoffId: string, status: HandoffStatus, resolutionSummary?: string) {
    return this.call("update_handoff_status", { handoff_id: handoffId, status, ...(resolutionSummary ? { resolution_summary: resolutionSummary } : {}) });
  }

  reportActivity(input: ActivityInput & { interaction_ref?: string }) { return this.call("report_active_state", input); }

  activity(input: { entity_hint?: string } = {}) { return this.call("get_active_state", input); }

  // Projects and sharing

  /** The knots and workspaces this connection can use. */
  listScopes() { return this.call("knot_list_scopes"); }

  /** Where this connection reads and saves by default. */
  setScope(input: SetScopeInput) { return this.call("knot_set_active_scope", input); }

  renameProject(name: string, newName: string) { return this.call("knot_rename_project", { entity_hint: name, new_name: newName }); }

  /** Shares a project and returns invite links. */
  share(input: ShareProjectInput) { return this.call("knot_share_project", input); }

  listMembers(input: { shared_knot_id?: string } = {}) { return this.call("knot_list_members", input); }

  /** Changes other members made to this person's records. */
  sharedUpdates(input: { shared_knot_id?: string; seen_notice_ids?: string[] } = {}) { return this.call("knot_list_shared_updates", input); }

  proposeBoardCard(input: { workflow_ref?: string; outcome?: string } = {}) { return this.call("propose_board_card", input); }

  // Files and links

  /** Reading a page can take up to a minute. */
  addUrl(url: string, input: AddUrlInput = {}) { return this.call("ingest_url", { ...input, url }, Math.max(this.timeoutMs, 90_000)); }

  createUploadLink(input: UploadLinkInput = {}) { return this.call("create_ingest_drop", input); }

  uploadLinkStatus(dropId: string, input: { shared_knot_id?: string } = {}) { return this.call("get_ingest_drop_status", { ...input, drop_id: dropId }); }

  /** Permanently removes every record that came from one file or link. */
  deleteSource(receiptId: string, input: { shared_knot_id?: string } = {}) { return this.call("purge_ingest_receipt", { ...input, receipt_id: receiptId }); }
}
