import { KnotClient, type KnotClientOptions } from "./index.js";
import type {
  EnterpriseQueryResult,
  SubjectErasureReceipt,
  TemporalCommitReceipt,
} from "./types.js";

export interface CompatMessage {
  role?: string;
  content: string;
}

/**
 * Drop-in adapter matching common `add / search / getAll / deleteAll` memory store interfaces,
 * backed by Knot EnterpriseBrain governed `v1 -> v2` lineage and `<100ms` subject crypto-erasure.
 */
export class Mem0CompatClient {
  constructor(private readonly knot: KnotClient) {}

  static fromOptions(options: KnotClientOptions): Mem0CompatClient {
    return new Mem0CompatClient(new KnotClient(options));
  }

  async add(
    messages: string | CompatMessage[],
    options: {
      user_id?: string;
      userId?: string;
      agent_id?: string;
      agentId?: string;
      domain?: string;
      category?: string;
      entity_key?: string;
      metadata?: Record<string, unknown>;
    } = {},
  ): Promise<TemporalCommitReceipt> {
    const subjectId = options.user_id ?? options.userId ?? options.agent_id ?? options.agentId ?? "default";
    const content = Array.isArray(messages)
      ? messages.map((m) => `${m.role ? `${m.role}: ` : ""}${m.content}`).join("\n")
      : messages;

    return this.knot.commit({
      subjectId,
      ...(options.domain ? { domain: options.domain } : {}),
      category: options.category ?? "memory",
      ...(options.entity_key ? { entityKey: options.entity_key } : {}),
      content,
      provenance: {
        actor: options.agent_id ?? options.agentId ?? "compat_mem0",
        ...(options.metadata ? { metadata: options.metadata } : {}),
      },
    });
  }

  async search(
    query: string,
    options: {
      user_id?: string;
      userId?: string;
      scopes?: string[];
      limit?: number;
      asOf?: string;
    } = {},
  ): Promise<{ results: Array<{ id: string; memory: string; domain: string; version?: string; score?: number }> }> {
    const subjectId = options.user_id ?? options.userId ?? "default";
    const res: EnterpriseQueryResult = await this.knot.query({
      subjectId,
      query,
      ...(options.scopes ? { scopes: options.scopes } : {}),
      ...(options.limit ? { limit: options.limit } : {}),
      ...(options.asOf ? { asOf: options.asOf } : {}),
    });

    return {
      results: (res.active_state ?? []).map((item) => ({
        id: item.id,
        memory: item.content,
        domain: item.domain,
        version: item.version,
        score: item.score,
      })),
    };
  }

  async getAll(options: { user_id?: string; userId?: string; scopes?: string[]; limit?: number } = {}) {
    const subjectId = options.user_id ?? options.userId ?? "default";
    return this.knot.query({
      subjectId,
      mode: "one-shot",
      ...(options.scopes ? { scopes: options.scopes } : {}),
      limit: options.limit ?? 50,
    });
  }

  async deleteAll(options: { user_id?: string; userId?: string }): Promise<SubjectErasureReceipt> {
    const subjectId = options.user_id ?? options.userId;
    if (!subjectId) {
      throw new Error("user_id or userId is required to erase subject keys.");
    }
    return this.knot.eraseSubjectKey(subjectId);
  }
}

/**
 * Drop-in adapter matching `addMemory / getMemory / deleteMemory` session-memory clients,
 * backed by Knot cursor deltas and deterministic temporal replay.
 */
export class ZepCompatClient {
  constructor(private readonly knot: KnotClient) {}

  static fromOptions(options: KnotClientOptions): ZepCompatClient {
    return new ZepCompatClient(new KnotClient(options));
  }

  async addMemory(
    sessionId: string,
    input: {
      messages: CompatMessage[];
      domain?: string;
      entityKey?: string;
      observedAt?: string;
    },
  ): Promise<TemporalCommitReceipt> {
    const content = input.messages.map((m) => `${m.role ? `${m.role}: ` : ""}${m.content}`).join("\n");
    return this.knot.commit({
      subjectId: sessionId,
      ...(input.domain ? { domain: input.domain } : {}),
      ...(input.entityKey ? { entityKey: input.entityKey } : {}),
      ...(input.observedAt ? { observedAt: input.observedAt } : {}),
      content,
      category: "session.memory",
    });
  }

  async getMemory(
    sessionId: string,
    options: { query?: string; sinceCursor?: string; asOf?: string; scopes?: string[] } = {},
  ): Promise<EnterpriseQueryResult> {
    return this.knot.query({
      subjectId: sessionId,
      ...(options.query ? { query: options.query } : {}),
      ...(options.sinceCursor ? { sinceCursor: options.sinceCursor } : {}),
      ...(options.asOf ? { asOf: options.asOf } : {}),
      ...(options.scopes ? { scopes: options.scopes } : {}),
    });
  }

  async deleteMemory(sessionId: string): Promise<SubjectErasureReceipt> {
    return this.knot.eraseSubjectKey(sessionId);
  }
}
