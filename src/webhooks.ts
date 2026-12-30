import { createHmac, timingSafeEqual } from "node:crypto";

export type KnotWebhookEventType =
  | "clarification.needed" | "record.replaced" | "record.key_changed" | "records.linked" | "room.turn_waiting";

interface WebhookEnvelope<Type extends string, Data> {
  /** The same on every retry. Store it and skip events you have already handled. */
  id: string;
  type: Type;
  created_at: string;
  /** The user's connection to your app. Null when the endpoint belongs to a single connection. */
  connection_id: string | null;
  data: Data;
}

/** A record ID is null when this connection can't read that record. */
export type KnotWebhookEvent =
  | WebhookEnvelope<"clarification.needed", { clarification_id: string; related_record_ids: string[]; expires_at: string }>
  | WebhookEnvelope<"record.replaced", {
      record_id: string | null; replaced_by_id: string | null; cause: "writer" | "automatic"; own_write: boolean;
    }>
  | WebhookEnvelope<"record.key_changed", { record_id: string; own_write: boolean }>
  | WebhookEnvelope<"records.linked", { record_id: string | null; linked_record_id: string | null }>
  | WebhookEnvelope<"room.turn_waiting", { room_id: string; turn: number }>
  | WebhookEnvelope<"endpoint.test", Record<string, never>>;

export class KnotWebhookError extends Error {
  constructor(
    public readonly code: "missing_headers" | "timestamp_out_of_range" | "invalid_signature" | "invalid_payload",
    message: string,
  ) {
    super(message);
    this.name = "KnotWebhookError";
  }
}

type HeaderSource = { get(name: string): string | null } | Record<string, string | string[] | undefined>;

function header(headers: HeaderSource, name: string): string | undefined {
  if (typeof (headers as { get?: unknown }).get === "function") {
    return (headers as { get(name: string): string | null }).get(name) ?? undefined;
  }
  for (const [key, value] of Object.entries(headers as Record<string, string | string[] | undefined>)) {
    if (key.toLowerCase() === name) return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

export interface VerifyKnotWebhookInput {
  /** The raw request body, exactly as received. Parsed and re-serialized JSON fails. */
  body: string | Uint8Array;
  headers: HeaderSource;
  /** The endpoint's `whsec_` secret, or several of them. */
  secret: string | string[];
  /** Largest allowed clock difference. Defaults to 300 seconds. */
  toleranceSeconds?: number;
  now?: Date;
}

/** Checks a webhook came from Knot recently, then returns its event. Throws KnotWebhookError when it didn't. */
export function verifyKnotWebhook(input: VerifyKnotWebhookInput): KnotWebhookEvent {
  const id = header(input.headers, "webhook-id");
  const timestamp = header(input.headers, "webhook-timestamp");
  const signatures = header(input.headers, "webhook-signature");
  if (!id || !timestamp || !signatures) {
    throw new KnotWebhookError("missing_headers", "The request has no Knot webhook headers. Pass the original request headers.");
  }
  const age = Math.abs((input.now ?? new Date()).getTime() / 1000 - Number(timestamp));
  if (!/^\d+$/.test(timestamp) || !(age <= (input.toleranceSeconds ?? 300))) {
    throw new KnotWebhookError("timestamp_out_of_range", "The webhook timestamp is too far from this server's clock. Reject it, and check the clock.");
  }
  const secrets = (Array.isArray(input.secret) ? input.secret : [input.secret]).map((s) => Buffer.from(s.replace(/^whsec_/, ""), "base64"));
  if (!secrets.length || secrets.some((key) => key.length < 24)) {
    throw new KnotWebhookError("invalid_signature", "The webhook secret is missing or malformed. Use the whole whsec_ value.");
  }
  const body = typeof input.body === "string" ? Buffer.from(input.body) : Buffer.from(input.body);
  const sent = signatures.split(" ").filter((s) => s.startsWith("v1,")).map((s) => Buffer.from(s.slice(3), "base64"));
  const valid = secrets.some((key) => {
    const expected = createHmac("sha256", key).update(`${id}.${timestamp}.`).update(body).digest();
    return sent.some((signature) => signature.length === expected.length && timingSafeEqual(signature, expected));
  });
  if (!valid) {
    throw new KnotWebhookError("invalid_signature", "The webhook signature does not match. Check the secret, and pass the raw body.");
  }
  let event: KnotWebhookEvent;
  try {
    event = JSON.parse(body.toString("utf8")) as KnotWebhookEvent;
  } catch {
    throw new KnotWebhookError("invalid_payload", "The webhook body is not JSON.");
  }
  if (!event || typeof event !== "object" || event.id !== id || typeof event.type !== "string") {
    throw new KnotWebhookError("invalid_payload", "The webhook body does not match its headers.");
  }
  return event;
}

export type ClarificationDecision =
  | { decision: "replace"; record_id: string }
  | { decision: "keep_both" }
  | { decision: "discard" };

export interface ClarificationAnswer {
  clarification_id: string;
  /** needs_clarification means nothing was saved and the question is still open. */
  outcome: "accepted" | "pending" | "discarded" | "needs_clarification";
  replayed: boolean;
  context_id?: string;
  proposal_id?: string;
  reason?: string;
  current_ids?: string[];
  message?: string;
}

export interface WebhookEndpointInput {
  url: string;
  event_types: KnotWebhookEventType[];
}
export interface WebhookEndpoint extends WebhookEndpointInput {
  id: string;
  status: "active" | "disabled";
  disabled_reason: string | null;
  created_at: string;
  updated_at: string;
}
export interface WebhookDelivery {
  event_id: string;
  type: KnotWebhookEventType;
  status: "pending" | "delivered" | "failed";
  attempts: Array<{ at: string; status_code: number | null; error_code: string | null }>;
  next_attempt_at: string | null;
  created_at: string;
}
