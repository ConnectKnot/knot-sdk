/**
 * Official TypeScript definitions for @knot-ai/sdk.
 * Self-contained without workspace dependencies for standalone npm distribution.
 */

export type ContextCapability =
  | "context:read"
  | "context:propose"
  | "context:contribute:project"
  | "active_state:read"
  | "active_state:contribute"
  | "rooms:read"
  | "rooms:participate";

export type ContextItemKind =
  | "fact"
  | "decision"
  | "goal"
  | "constraint"
  | "project_state"
  | "preference"
  | "person"
  | "relationship";

export type ContextConfidence = "high" | "medium" | "low" | "unknown";

export type ConnectionStatus = "active" | "revoked" | "expired" | "pending";

export type KnotEnvironment = "production" | "sandbox" | "development";

// --- Sandbox Types ---

export interface SandboxSessionInput {
  external_user_id: string;
  callback_url: string;
  state: string;
  code_challenge: string;
  capabilities: ContextCapability[];
}

export interface SandboxSessionResultData {
  session_id: string;
  consent_url: string;
  expires_at: string;
}

export interface SandboxSessionResult {
  request_id: string;
  data: SandboxSessionResultData;
}

export interface SandboxExchangeInput {
  session_id: string;
  code: string;
  callback_url: string;
  code_verifier: string;
}

export interface SandboxConnection {
  id: string;
  product_id: string;
  external_user_id: string;
  capabilities: string[];
  status: ConnectionStatus;
  environment: KnotEnvironment;
}

export interface SandboxConnectionResult {
  request_id: string;
  data: SandboxConnection;
}

export interface SandboxContextItem {
  id: string;
  kind: ContextItemKind | string;
  statement: string;
  status: string;
  source: string;
  created_at: string;
  supersedes_id: string | null;
}

export interface SandboxContextResultData {
  current: SandboxContextItem[];
  history: SandboxContextItem[];
  environment: KnotEnvironment;
}

export interface SandboxContextResult {
  request_id: string;
  data: SandboxContextResultData;
}

export interface SandboxQueryInput {
  query: string;
  limit?: number;
}

export interface SandboxContributionInput {
  idempotency_key: string;
  kind: ContextItemKind;
  statement: string;
  supersedes_id?: string;
  coexists_with_ids?: string[];
}

export interface SandboxContributionResultData {
  outcome: "accepted" | "needs_clarification" | "rejected";
  replayed: boolean;
  item?: SandboxContextItem;
  current_ids?: string[];
  message?: string;
}

export interface SandboxContributionResult {
  request_id: string;
  data: SandboxContributionResultData;
}

export interface SandboxStatusResultData {
  status: "disconnected" | "revoked" | "active";
}

export interface SandboxStatusResult {
  request_id: string;
  data: SandboxStatusResultData;
}

// --- Development Types ---

export interface DevelopmentConnection {
  id: string;
  product_id: string;
  external_user_id: string;
  capabilities: string[];
  status: ConnectionStatus;
  environment: "development";
}

export interface DevelopmentConnectionResult {
  request_id: string;
  data: DevelopmentConnection;
}

export interface DevelopmentContextItem {
  id: string;
  entity_id: string;
  entity_name: string;
  kind: ContextItemKind | string;
  statement: string;
  status: string;
  confidence: ContextConfidence;
  supersedes_id: string | null;
  observed_at: string;
  created_at: string;
}

export interface DevelopmentPersonalItem {
  id: string;
  title: string;
  content: string;
  created_at: string;
}

export interface DevelopmentContextResultData {
  current: DevelopmentContextItem[];
  history: DevelopmentContextItem[];
  personal_context: DevelopmentPersonalItem[];
  history_incomplete: boolean;
  more_available: boolean;
  interpretation: string;
  environment: "development";
}

export interface DevelopmentContextResult {
  request_id: string;
  data: DevelopmentContextResultData;
}

export interface DevelopmentQueryInput {
  query: string;
  limit?: number;
}

export interface DevelopmentContributionInput {
  entity_id?: string;
  kind: ContextItemKind;
  statement: string;
  idempotency_key: string;
  /** Names the claim. Records that share a key are versions of it. */
  subject_key?: string;
  /** Why the record was saved or changed. */
  rationale?: string;
  /** The record this one replaces. It stays in the history. */
  supersedes_id?: string;
  /** Records this one stands beside. */
  coexists_with_ids?: string[];
  /** Keep this record beside related records. */
  coexists?: boolean;
  /** This record replaces nothing. */
  new_subject?: boolean;
  /** Strict mode. Knot asks instead of deciding, and later saves must name this record to replace it. */
  reconcile_mode?: "strict_clarification";
}

export interface DevelopmentContributionResultData {
  outcome: "accepted" | "pending" | "needs_clarification" | "rejected";
  replayed: boolean;
  proposal_id?: string;
  context_id?: string;
  subject_key?: string;
  /** The record this one replaced. */
  supersedes_id?: string;
  current_ids?: string[];
  /** Set when your app receives clarification.needed events. Answer with answerClarification. */
  clarification_id?: string;
  message?: string;
}

export interface DevelopmentContributionResult {
  request_id: string;
  data: DevelopmentContributionResultData;
}

// --- PKCE Types ---

export interface PkcePair {
  verifier: string;
  challenge: string;
  method: "S256";
}

// --- Consent & Active State Envelope Types ---

export type ContextReach =
  | "project_slice_only"
  | "selected_invariants"
  | "zero_personal";

export interface ActiveStateEnvelopeTelemetry {
  sharedDecisionsCount: number;
  sharedThreadsCount: number;
  shieldedPersonalItemsCount: number;
  shieldedApiKeysCount: number;
  totalTokens: number;
}

export interface KnotConsentPreferences {
  reach: ContextReach;
  capabilities: ContextCapability[];
}

export interface ConnectedProvider {
  id: string;
  name: string;
  category: "ide" | "assistant" | "agent";
  enabled: boolean;
  activeThreadsCount: number;
}

export interface ProjectSlice {
  id: string;
  name: string;
  enabled: boolean;
  decisionsCount: number;
}

export interface KnotConsentResult {
  connectionId: string;
  reach: ContextReach;
  capabilities: ContextCapability[];
  envelope: ActiveStateEnvelopeTelemetry;
  selectedProviders: string[];
  selectedProjects: string[];
  accessToken?: string;
  refreshToken?: string;
  grantedScopes?: string[];
}

// --- EnterpriseBrain & Temporal State Types ---

export interface EnterpriseCommitInput {
  subjectId?: string;
  namespace?: string;
  domain?: string;
  eventId?: string;
  category?: string;
  kind?: ContextItemKind | string;
  source?: string;
  entityKey?: string;
  subjectKey?: string;
  content: string;
  supersedes?: string[];
  sweepMode?: "standard" | "deep";
  observedAt?: string;
  provenance?: Record<string, unknown>;
}

export interface TemporalCommitReceipt {
  id: string;
  receipt_id: string;
  subject_id: string;
  domain?: string;
  event_id?: string;
  event_seq?: number;
  status: "accepted" | "superseded" | "pending" | "needs_clarification" | "rejected" | string;
  lineage_role:
    | "active_governing"
    | "historical_superseded"
    | "staged_lower_authority"
    | "coexisting_context"
    | string;
  subject_key: string;
  supersedes_id: string | null;
  superseded_by_id: string | null;
  contests_id?: string | null;
  extracted_spines: string[];
  deduplicated_messages?: number;
  cursor?: string;
  replayed?: boolean;
}

export interface EnterpriseQueryInput {
  subjectId?: string;
  namespace?: string;
  query?: string;
  scopes?: string[];
  sinceCursor?: string;
  consumerId?: string;
  advanceCursor?: boolean;
  asOf?: string;
  mode?: "one-shot" | "coordinated";
  limit?: number;
}

export interface EnterpriseStateRecord {
  id: string;
  event_id?: string;
  event_seq?: number;
  entity_key?: string | null;
  domain: string;
  category?: string;
  content: string;
  version?: string;
  lineage_role?: string;
  supersedes_id?: string | null;
  extracted_spines?: string[];
  provenance?: Record<string, unknown>;
  observed_at?: string;
  score?: number;
}

export interface EnterpriseChangeDelta {
  id?: string;
  event_id?: string;
  event_seq?: number;
  entity_key?: string | null;
  domain?: string;
  version: string;
  channel: string;
  change_type?: string;
  delta: string;
  observed_at?: string;
}

export interface EnterpriseQueryResult {
  subject_id: string;
  namespace: string;
  mode: "one-shot" | "coordinated";
  as_of: string | null;
  shredded?: boolean;
  last_actor?: string | null;
  active_state: EnterpriseStateRecord[];
  active_governing: EnterpriseStateRecord[];
  historical_prior: Array<{
    id: string;
    entity_key: string | null;
    domain: string;
    content: string;
    observed_at: string;
    superseded_at: string | null;
  }>;
  changed_since_last_read: EnterpriseChangeDelta[];
  contested_observations: Array<{
    id: string;
    domain: string;
    content: string;
    contests_id: string | null;
    lineage_role: string;
    observed_at: string;
  }>;
  compiled_context: string;
  next_cursor: string;
}

export interface WebhookIngestInput {
  subjectId?: string;
  namespace?: string;
  domain?: string;
  eventId?: string;
  provider?: string;
  eventType?: string;
  observedAt?: string;
  threadId?: string;
  entityKey?: string;
  payload: Record<string, unknown>;
  provenance?: Record<string, unknown>;
}

export interface SubjectLineageResult {
  subject_id: string;
  entity_key: string | null;
  versions: Array<{
    id: string;
    event_id: string;
    version: string;
    version_number: number;
    domain: string;
    entity_key: string | null;
    status: string;
    lineage_role: string;
    supersedes_id: string | null;
    superseded_by_id: string | null;
    contests_id: string | null;
    content: string;
    provenance: Record<string, unknown>;
    observed_at: string;
  }>;
}

export interface SubjectErasureReceipt {
  erased: boolean;
  subject_id: string;
  key_epoch_destroyed?: number;
  elapsed_ms?: number;
}

// --- Multimodal Context Ingestion Types ---

export type IngestModality =
  | "markdown"
  | "pdf"
  | "office"
  | "image"
  | "video"
  | "audio"
  | "zip"
  | "url";

export interface IngestCoverageSummary {
  committedCount: number;
  supersededCount: number;
  heldBackCount: number;
  redactedSecretsCount: number;
  windowCount?: number;
  archivedOrphanCount?: number;
  detectedPriorReceiptId?: string | null;
  warnings: string[];
  unreadableSegments: string[];
  shredVerified: boolean;
}

export interface IngestOutcomeAtom {
  id: string;
  kind: string;
  status: "accepted" | "pending" | "needs_clarification" | "skipped";
  statement: string;
  subjectKey?: string;
  supersedesId?: string;
  reason?: string;
  quote?: string;
  locator?: Record<string, unknown>;
}

export interface CreateIngestDropInput {
  entityHint?: string;
  sharedKnotId?: string;
  maxUploads?: number;
  ttlSeconds?: number;
  focusHint?: string;
  replacesReceiptId?: string;
  connectionId?: string;
}

export interface IngestDropCreated {
  dropId: string;
  dropUrl: string;
  apiUploadUrl: string;
  apiUrlIngestUrl: string;
  expiresAt: string;
  maxUploads: number;
  uploadsRemaining: number;
  projectLabel: string;
  entityId: string | null;
  sharedKnotId: string | null;
  curlExample: string;
  instructions: string;
}

export interface IngestReceiptSummary {
  id: string;
  sourceId: string;
  dropId: string | null;
  entityId: string | null;
  entityName: string | null;
  modality: IngestModality;
  mimeType: string;
  byteSize: number;
  sha256Hash: string;
  label: string;
  coverageSummary: IngestCoverageSummary;
  shreddedAt: string;
  purgedAt: string | null;
  createdAt: string;
}

export interface IngestDropStatus {
  id: string;
  projectLabel: string;
  entityId: string | null;
  sharedKnotId: string | null;
  maxUploads: number;
  uploadsUsed: number;
  uploadsRemaining: number;
  status: "active" | "burned" | "expired";
  focusHint: string | null;
  expiresAt: string;
  burnedAt: string | null;
  createdAt: string;
  receipts: IngestReceiptSummary[];
}

export interface IngestFileInput {
  file: Blob | Uint8Array | Buffer | string;
  filename: string;
  mimeType?: string;
  entityHint?: string;
  entityId?: string;
  sharedKnotId?: string;
  focusHint?: string;
  replacesReceiptId?: string;
  confirmShared?: boolean;
  connectionId?: string;
}

export interface IngestUrlInput {
  url: string;
  providerToken?: string;
  entityHint?: string;
  entityId?: string;
  sharedKnotId?: string;
  focusHint?: string;
  replacesReceiptId?: string;
  confirmShared?: boolean;
  connectionId?: string;
}

export interface IngestUploadReceipt {
  receiptId: string;
  sourceId: string;
  dropId: string | null;
  modality: IngestModality;
  label: string;
  sha256Hash: string;
  deduplicated: boolean;
  shreddedAt: string;
  shredAuditEventId: string | null;
  uploadsRemaining: number | null;
  dropStatus: "active" | "burned" | "expired" | null;
  coverageSummary: IngestCoverageSummary;
  atoms: IngestOutcomeAtom[];
}

export interface PurgeIngestReceiptResult {
  receiptId: string;
  purged: boolean;
  alreadyPurged: boolean;
  retractedItemsCount: number;
  rejectedProposalsCount: number;
}

// --- Rooms & Partner Rooms Types ---

export type RoomStatusFilter = "all" | "active" | "completed" | "archived";
export type RoomScopeFilter = "all" | "personal" | "shared" | "guest";

export interface ListRoomsInput {
  status?: RoomStatusFilter;
  scope?: RoomScopeFilter;
  sharedKnotId?: string;
}

export interface RoomListItem {
  id: string;
  code: string;
  title: string;
  goal: string;
  roomType: "engineering" | "spec" | string;
  status: string;
  sharedKnotId: string | null;
  entityId: string | null;
  isOwner: boolean;
  accessRole: "owner" | "shared_member" | "guest" | string;
  lastSeq: number;
  roomUrl?: string;
  members?: Array<Record<string, unknown>>;
  events?: Array<Record<string, unknown>>;
  createdAt: string;
  updatedAt: string;
  [key: string]: unknown;
}

export interface RoomListResult {
  rooms: RoomListItem[];
  total: number;
  starterRoomEligible?: boolean;
}

export interface PartnerRoomSummary {
  id: string;
  code: string;
  title: string;
  goal: string;
  roomType: "engineering" | "spec" | string;
  status: string;
  sharedKnotId: string | null;
  entityId: string | null;
  isOwner: boolean;
  accessRole: "owner" | "shared_member" | "guest" | string;
  lastSeq: number;
  memberCount: number;
  eventCount: number;
  roomUrl: string;
  createdAt: string;
  updatedAt: string;
}

export interface PartnerRoomListResult {
  rooms: PartnerRoomSummary[];
  environment: KnotEnvironment;
}

export interface PartnerRoomDetailResult {
  room: {
    id: string;
    code: string;
    title: string;
    goal: string;
    roomType: "engineering" | "spec" | string;
    status: string;
    sharedKnotId: string | null;
    entityId: string | null;
    isOwner: boolean;
    accessRole: "owner" | "shared_member" | "guest" | string;
    lastSeq: number;
    roomUrl: string;
    members: Array<Record<string, unknown>>;
    activeLocks: Array<Record<string, unknown>>;
    events: Array<Record<string, unknown>>;
    createdAt: string;
    updatedAt: string;
    [key: string]: unknown;
  };
  environment: KnotEnvironment;
}

export interface PartnerCreateRoomInput {
  title?: string;
  goal: string;
  roomType?: "engineering" | "spec";
  sharedKnotId?: string | null;
  entityHint?: string;
}

export interface PartnerPostRoomEventInput {
  intent:
    | "PROPOSE_HANDOFF"
    | "CLAIM"
    | "CRITIQUE"
    | "BLOCKED"
    | "COMPLETE"
    | "COMPILE_STATE"
    | "ACK";
  summary: string;
  wakeTargets?: string[];
  locks?: string[];
  contextRefs?: string[];
  evidence?: {
    command: string;
    exit_code: number;
    commit_sha?: string;
    url?: string;
    notes?: string;
  };
  compileAtoms?: Array<{
    kind: ContextItemKind;
    statement: string;
    entity_hint?: string;
    subject_key?: string;
    rationale?: string;
    updates_ref?: string;
    supersedes_context_id?: string;
    coexists?: boolean;
    coexists_with_context_ids?: string[];
    confirm_shared?: boolean;
  }>;
  markRoomComplete?: boolean;
}

export interface PartnerPostRoomEventResult {
  event: Record<string, unknown>;
  room_status: string;
  seq: number;
  environment: KnotEnvironment;
}





