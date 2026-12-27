export interface DoorbellTicketClaims {
  exp?: number;
  memberKey?: string;
  principalId?: string;
  email?: string | null;
  clientSlug?: string;
  subagentSlug?: string;
  subagentName?: string;
  role?: string;
}

export interface RoomDoorbellEvent {
  type: "room_event" | "room_state" | "lock_changed";
  roomId?: string;
  seq?: number;
  intent?: string;
  authorMemberKey?: string;
  authorClientSlug?: string;
  authorSubagentSlug?: string | null;
  authorSubagentName?: string | null;
  authorDisplayName?: string;
  wokenTargets?: string[];
  status?: string;
  timestamp?: string;
  [key: string]: unknown;
}

export interface RoomWatchOptions {
  wsUrl: string;
  fallbackWsUrl?: string;
  sinceSeq?: number;
  memberKey?: string;
  client?: string;
  subagent?: string;
  label?: string;
  role?: string;
  email?: string;
  principalId?: string;
  timeoutSec?: number;
  heartbeatSec?: number;
  signal?: AbortSignal;
}

export type RoomWatchResult =
  | {
      ok: true;
      woken: true;
      reason: "ROOM_WAKE_EVENT";
      urlUsed: string;
      event: RoomDoorbellEvent;
      subagentSlug?: string;
      subagentLabel?: string;
      nextAction: string;
      elapsedMs: number;
    }
  | {
      ok: true;
      woken: false;
      reason: "TICKET_REFRESH_REQUIRED";
      urlUsed: string;
      subagentSlug?: string;
      subagentLabel?: string;
      nextAction: string;
      elapsedMs: number;
    }
  | {
      ok: false;
      woken: false;
      reason:
        | "WEBSOCKET_CONNECT_FAILED"
        | "WEBSOCKET_DISCONNECTED"
        | "INVALID_WS_URL"
        | "INVALID_SUBAGENT";
      urlUsed: string;
      message: string;
      nextAction: string;
      elapsedMs: number;
    };

const DEFAULT_MAX_TIMEOUT_SEC = 3540;
const DEFAULT_HEARTBEAT_SEC = 25;
const SUBAGENT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

function decodeTicketClaims(wsUrl: string): DoorbellTicketClaims {
  try {
    const url = new URL(wsUrl);
    const ticket = url.searchParams.get("ticket")?.trim();
    if (!ticket) return {};
    const parts = ticket.split(".");
    if (parts.length !== 3 || !parts[1]) return {};
    const decoded = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed = JSON.parse(decoded) as Record<string, unknown>;
    return {
      exp: typeof parsed.exp === "number" ? parsed.exp : undefined,
      memberKey: typeof parsed.memberKey === "string" ? parsed.memberKey : undefined,
      principalId: typeof parsed.principalId === "string" ? parsed.principalId : undefined,
      email: typeof parsed.email === "string" ? parsed.email : null,
      clientSlug: typeof parsed.clientSlug === "string" ? parsed.clientSlug : undefined,
      subagentSlug: typeof parsed.subagentSlug === "string" ? parsed.subagentSlug : undefined,
      subagentName: typeof parsed.subagentName === "string" ? parsed.subagentName : undefined,
      role: typeof parsed.role === "string" ? parsed.role : undefined,
    };
  } catch {
    return {};
  }
}

function resolveTimeoutMs(timeoutSec: number | undefined, ticketExpMs: number | undefined): number {
  if (typeof timeoutSec === "number" && Number.isFinite(timeoutSec) && timeoutSec > 0) {
    return Math.max(100, Math.round(timeoutSec * 1000));
  }
  if (typeof ticketExpMs === "number" && Number.isFinite(ticketExpMs)) {
    const remainingMs = ticketExpMs - Date.now();
    if (remainingMs <= 0) {
      return 100;
    }
    const marginMs = remainingMs > 120_000 ? 60_000 : Math.round(remainingMs * 0.1);
    const clampedSec = Math.max(0.1, Math.min(DEFAULT_MAX_TIMEOUT_SEC, (remainingMs - marginMs) / 1000));
    return Math.round(clampedSec * 1000);
  }
  return DEFAULT_MAX_TIMEOUT_SEC * 1000;
}

function matchesTargetIdentity(
  targets: string[],
  identity: {
    client?: string;
    subagent?: string;
    role?: string;
    principalId?: string;
    email?: string | null;
    memberKey?: string;
  },
): boolean {
  const clientLower = identity.client?.trim().toLowerCase() || "";
  const subagentLower = identity.subagent?.trim().toLowerCase() || "";
  const roleLower = identity.role?.trim().toLowerCase() || "";
  const principalLower = identity.principalId?.trim().toLowerCase() || "";
  const emailLower = identity.email?.trim().toLowerCase() || "";
  const memberKeyLower = identity.memberKey?.trim().toLowerCase() || "";

  const hasAnyIdentity = Boolean(
    clientLower || subagentLower || roleLower || principalLower || emailLower || memberKeyLower,
  );
  // If caller has no identity hints, do not drop potentially relevant room events.
  if (!hasAnyIdentity) return true;

  for (const rawTarget of targets) {
    const trimmed = rawTarget.trim().toLowerCase();
    if (!trimmed) continue;
    if (trimmed === "all" || trimmed === "@all") return true;
    if (memberKeyLower && trimmed === memberKeyLower) return true;

    const normalized = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
    if (!normalized) continue;

    if (normalized.includes(":")) {
      const colonIdx = normalized.indexOf(":");
      const targetClient = normalized.slice(0, colonIdx);
      const targetSub = normalized.slice(colonIdx + 1);
      if (clientLower && subagentLower && targetClient === clientLower && targetSub === subagentLower) {
        return true;
      }
      continue;
    }

    if (subagentLower && normalized === subagentLower) return true;
    if (clientLower && normalized === clientLower) return true;
    if (roleLower && normalized === roleLower) return true;
    if (principalLower && normalized === principalLower) return true;
    if (emailLower && trimmed === emailLower) return true;
  }
  return false;
}

function isTerminalOrPausedRoomStatus(status: unknown): boolean {
  if (typeof status !== "string") return false;
  const normalized = status.trim().toLowerCase();
  return (
    normalized.startsWith("paused") ||
    normalized.startsWith("completed") ||
    normalized.startsWith("stopped") ||
    normalized === "archived"
  );
}

function extractFrameText(data: unknown): string | null {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  return null;
}

function isWakeEventType(value: unknown): value is RoomDoorbellEvent["type"] {
  return value === "room_event" || value === "room_state" || value === "lock_changed";
}

function connectAndWatchOnce(
  targetUrl: string,
  options: RoomWatchOptions,
  startedAt: number,
  deadlineAt: number,
  normalizedSubagent: string | undefined,
  normalizedLabel: string | undefined,
): Promise<{ result: RoomWatchResult; retryFallback: boolean }> {
  const claims = decodeTicketClaims(targetUrl);
  const effectiveSubagent = normalizedSubagent || claims.subagentSlug?.trim().toLowerCase() || undefined;
  const effectiveLabel = normalizedLabel || claims.subagentName?.trim() || undefined;
  const effectiveMemberKey = options.memberKey?.trim() || claims.memberKey;
  const explicitClient = options.client?.trim().toLowerCase();
  const effectiveIdentity = {
    client: options.client?.trim() || claims.clientSlug,
    subagent: effectiveSubagent,
    role: options.role?.trim() || claims.role,
    principalId: options.principalId?.trim() || claims.principalId,
    email: options.email?.trim() || claims.email,
    memberKey: effectiveMemberKey,
  };
  const heartbeatMs = Math.max(
    100,
    Math.round((options.heartbeatSec && options.heartbeatSec > 0 ? options.heartbeatSec : DEFAULT_HEARTBEAT_SEC) * 1000),
  );

  return new Promise((resolve) => {
    let settled = false;
    let sawReady = false;
    let opened = false;
    let socket: WebSocket | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (closeCode?: number, closeReason?: string) => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
      if (socket && closeCode !== undefined) {
        try {
          if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
            socket.close(closeCode, closeReason);
          }
        } catch {
          // ignore close race
        }
      }
    };

    const finish = (result: RoomWatchResult, retryFallback = false, closeCode?: number, closeReason?: string) => {
      if (settled) return;
      settled = true;
      cleanup(closeCode, closeReason);
      resolve({ result, retryFallback });
    };

    const onAbort = () => {
      finish(
        {
          ok: true,
          woken: false,
          reason: "TICKET_REFRESH_REQUIRED",
          urlUsed: targetUrl,
          ...(effectiveSubagent ? { subagentSlug: effectiveSubagent } : {}),
          ...(effectiveLabel ? { subagentLabel: effectiveLabel } : {}),
          nextAction: "Call knot_room_read to obtain a fresh doorbell.wsUrl ticket and relaunch room-watch.",
          elapsedMs: Date.now() - startedAt,
        },
        false,
        1000,
        "ticket_refresh",
      );
    };

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    const remainingMs = Math.max(0, deadlineAt - Date.now());
    deadlineTimer = setTimeout(onAbort, remainingMs);

    try {
      socket = new WebSocket(targetUrl);
    } catch (err) {
      finish(
        {
          ok: false,
          woken: false,
          reason: "INVALID_WS_URL",
          urlUsed: targetUrl,
          message: err instanceof Error ? err.message : String(err),
          nextAction: "Pass a valid ws:// or wss:// doorbell.wsUrl from knot_room_read.",
          elapsedMs: Date.now() - startedAt,
        },
        true,
      );
      return;
    }

    socket.addEventListener("open", () => {
      opened = true;
      heartbeatTimer = setInterval(() => {
        try {
          if (socket && socket.readyState === WebSocket.OPEN) {
            socket.send("ping");
          }
        } catch {
          // close handler reports unexpected disconnection
        }
      }, heartbeatMs);
    });

    socket.addEventListener("message", (event) => {
      const text = extractFrameText(event.data);
      if (!text || text === "pong") return;

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }

      if (parsed.type === "ready") {
        sawReady = true;
        return;
      }
      if (parsed.type === "presence") {
        return;
      }
      if (!isWakeEventType(parsed.type)) {
        return;
      }

      const wakeEvent = parsed as RoomDoorbellEvent;

      // Skip self-authored turns so the sender does not immediately wake itself,
      // while allowing sibling subagents under the same parent client to wake one another.
      if (
        typeof wakeEvent.authorMemberKey === "string" &&
        effectiveMemberKey &&
        wakeEvent.authorMemberKey === effectiveMemberKey
      ) {
        return;
      }
      if (explicitClient && typeof wakeEvent.authorClientSlug === "string") {
        const sameClient = wakeEvent.authorClientSlug.trim().toLowerCase() === explicitClient;
        const evSub =
          typeof wakeEvent.authorSubagentSlug === "string"
            ? wakeEvent.authorSubagentSlug.trim().toLowerCase()
            : "";
        if (sameClient) {
          if (effectiveSubagent && evSub === effectiveSubagent) {
            return;
          }
          if (!effectiveSubagent && !evSub) {
            return;
          }
        }
      }

      if (wakeEvent.type === "room_event") {
        if (
          typeof options.sinceSeq === "number" &&
          Number.isFinite(options.sinceSeq) &&
          typeof wakeEvent.seq === "number" &&
          wakeEvent.seq <= options.sinceSeq
        ) {
          return;
        }
        const statusForcesWake = isTerminalOrPausedRoomStatus(wakeEvent.status);
        const redirectForcesWake =
          wakeEvent.intent === "HUMAN_DIRECTIVE" && wakeEvent.directiveMode === "redirect";
        if (!statusForcesWake && !redirectForcesWake && Array.isArray(wakeEvent.wokenTargets)) {
          if (
            wakeEvent.wokenTargets.length === 0 ||
            !matchesTargetIdentity(wakeEvent.wokenTargets, effectiveIdentity)
          ) {
            return;
          }
        }
      }

      finish(
        {
          ok: true,
          woken: true,
          reason: "ROOM_WAKE_EVENT",
          urlUsed: targetUrl,
          event: wakeEvent,
          ...(effectiveSubagent ? { subagentSlug: effectiveSubagent } : {}),
          ...(effectiveLabel ? { subagentLabel: effectiveLabel } : {}),
          nextAction: "Call knot_room_read with since_seq to process the new turn.",
          elapsedMs: Date.now() - startedAt,
        },
        false,
        1000,
        "woken",
      );
    });

    socket.addEventListener("error", () => {
      if (!sawReady) {
        finish(
          {
            ok: false,
            woken: false,
            reason: "WEBSOCKET_CONNECT_FAILED",
            urlUsed: targetUrl,
            message: opened ? "WebSocket errored before ready frame." : "WebSocket handshake failed.",
            nextAction: "Call knot_room_read to refresh doorbell.wsUrl and reconnect.",
            elapsedMs: Date.now() - startedAt,
          },
          true,
        );
      }
    });

    socket.addEventListener("close", (closeEvent) => {
      if (!sawReady) {
        finish(
          {
            ok: false,
            woken: false,
            reason: "WEBSOCKET_CONNECT_FAILED",
            urlUsed: targetUrl,
            message: `WebSocket closed before ready frame (code ${closeEvent.code}).`,
            nextAction: "Call knot_room_read to refresh doorbell.wsUrl and reconnect.",
            elapsedMs: Date.now() - startedAt,
          },
          true,
        );
        return;
      }
      finish(
        {
          ok: false,
          woken: false,
          reason: "WEBSOCKET_DISCONNECTED",
          urlUsed: targetUrl,
          message: `WebSocket closed unexpectedly (code ${closeEvent.code}${closeEvent.reason ? `: ${closeEvent.reason}` : ""}).`,
          nextAction: "Call knot_room_read to refresh doorbell.wsUrl and reconnect.",
          elapsedMs: Date.now() - startedAt,
        },
        false,
      );
    });
  });
}

/**
 * Connects to a Knot Room Doorbell WebSocket at zero idle LLM token cost and resolves
 * immediately when a targeted wake frame arrives or the ticket refresh deadline hits.
 */
export async function watchRoomDoorbell(options: RoomWatchOptions): Promise<RoomWatchResult> {
  const startedAt = Date.now();
  const primaryUrl = options.wsUrl.trim();
  const fallbackUrl = options.fallbackWsUrl?.trim();

  if (!primaryUrl) {
    return {
      ok: false,
      woken: false,
      reason: "INVALID_WS_URL",
      urlUsed: "",
      message: "Missing --ws-url argument.",
      nextAction: "Call knot_room_read and pass doorbell.wsUrl to knot-ai room-watch.",
      elapsedMs: Date.now() - startedAt,
    };
  }

  let normalizedSubagent: string | undefined;
  if (options.subagent !== undefined && options.subagent.trim() !== "") {
    const candidate = options.subagent.trim().toLowerCase();
    if (!SUBAGENT_SLUG_RE.test(candidate)) {
      return {
        ok: false,
        woken: false,
        reason: "INVALID_SUBAGENT",
        urlUsed: primaryUrl,
        message: "Invalid --subagent slug. Must match [a-z0-9][a-z0-9_-]{0,47}.",
        nextAction: "Pass a lowercase alphanumeric slug such as --subagent ux-lead.",
        elapsedMs: Date.now() - startedAt,
      };
    }
    normalizedSubagent = candidate;
  }

  let normalizedLabel: string | undefined;
  if (options.label !== undefined && options.label.trim() !== "") {
    const candidateLabel = options.label.trim();
    if (candidateLabel.length > 60) {
      return {
        ok: false,
        woken: false,
        reason: "INVALID_SUBAGENT",
        urlUsed: primaryUrl,
        message: "Invalid --label length. Must be between 1 and 60 characters.",
        nextAction: "Shorten --label to 60 characters or fewer.",
        elapsedMs: Date.now() - startedAt,
      };
    }
    normalizedLabel = candidateLabel;
  }

  const primaryClaims = decodeTicketClaims(primaryUrl);
  const timeoutMs = resolveTimeoutMs(options.timeoutSec, primaryClaims.exp);
  const deadlineAt = startedAt + timeoutMs;

  const first = await connectAndWatchOnce(
    primaryUrl,
    options,
    startedAt,
    deadlineAt,
    normalizedSubagent,
    normalizedLabel,
  );
  if (!first.retryFallback || !fallbackUrl || fallbackUrl === primaryUrl || Date.now() >= deadlineAt) {
    return first.result;
  }

  const second = await connectAndWatchOnce(
    fallbackUrl,
    options,
    startedAt,
    deadlineAt,
    normalizedSubagent,
    normalizedLabel,
  );
  return second.result;
}
