import { createHash } from 'node:crypto';
import { z } from 'zod';
import { allowedAccessLevels } from '../retrieval/authorize.js';
import type { Role } from '../db/roles.js';
import type { RedisClient } from '../redis/client.js';

// Retrieval cache.
//
// A cached answer is a claim about the corpus made for one employee at one moment. Four
// things can invalidate that claim: the question, the policy text in force, the employee's
// authorization scope, and the retrieval configuration. All four are in the key, so a change
// to any of them is a different key rather than a stale hit.
//
// Two rules that are structural, not conventions:
//
//   * Lookups are exact-key only. There is no similarity search over cache entries, so a
//     "close enough" embedding can never hand one employee's answer to another - or a policy
//     answer to a question that only looks like it.
//   * Personal results are not cached at all (`cacheable: false` at the call site). The key
//     still carries the employee id, so even a policy answer is stored per employee: the
//     cache saves the retrieval work, never the authorization decision.
//
// Invalidation is the corpus epoch. Activating a version bumps it in the database, and every
// key written under an older epoch becomes unreachable at once. The per-epoch key sets are
// what let the old entries actually be deleted rather than waiting for their TTL.

export type CacheScope = {
  employeeId: string;
  role: string;
  accessLevels: readonly string[];
};

export type CachePolicy = {
  epoch: number;
  fingerprint: string;
};

export type CacheConfig = {
  method: string;
  limit: number;
  today: string;
  embeddingModel: string;
  chunkerVersion: string;
  reranker: string;
};

export type CachedHit = { chunkId: string; score: number; rerankScore: number };

/** The sufficiency verdict travels with the hits: it was computed from exactly those hits. */
export type CachedVerdict = {
  sufficient: boolean;
  pCovered?: number;
  reasons: string[];
  contradictions: string[];
};

export type CachedResult = { hits: CachedHit[]; verdict?: CachedVerdict };

const entrySchema = z.object({
  v: z.literal(1),
  scope: z.string().regex(/^[0-9a-f]{64}$/),
  epoch: z.number().int().nonnegative(),
  fingerprint: z.string().min(1).max(4096),
  createdAt: z.string(),
  verdict: z.object({
    sufficient: z.boolean(),
    pCovered: z.number().finite().optional(),
    reasons: z.array(z.string().max(200)).max(20),
    contradictions: z.array(z.string().max(200)).max(20),
  }).strict().optional(),
  hits: z.array(z.object({
    chunkId: z.string().min(1).max(400),
    score: z.number().finite(),
    rerankScore: z.number().finite(),
  })).max(50),
}).strict();

export type CacheEntry = z.infer<typeof entrySchema>;

const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
};

export const normaliseQuery = (query: string): string => query.toLowerCase().replace(/\s+/g, ' ').trim();

export const scopeHash = (scope: CacheScope): string =>
  createHash('sha256')
    .update(canonical({ employee: scope.employeeId, role: scope.role, levels: [...scope.accessLevels].sort() }))
    .digest('hex');

/** The key. Exported so a test can assert exactly what a change does to it. */
export function retrievalCacheKey(input: { query: string; scope: CacheScope; policy: CachePolicy; config: CacheConfig }): string {
  const material = canonical({
    v: 1,
    query: normaliseQuery(input.query),
    scope: { employee: input.scope.employeeId, role: input.scope.role, levels: [...input.scope.accessLevels].sort() },
    policy: { epoch: input.policy.epoch, fingerprint: input.policy.fingerprint },
    config: {
      method: input.config.method, limit: input.config.limit, today: input.config.today,
      embeddingModel: input.config.embeddingModel, chunker: input.config.chunkerVersion, reranker: input.config.reranker,
    },
  });
  return `sd:rc:v1:${createHash('sha256').update(material).digest('hex')}`;
}

export type RetrievalCacheOptions = {
  ttlSeconds: number;
  /** Used only to size the epoch key sets; entries themselves expire by TTL. */
  maxEpochSets?: number;
};

export class RetrievalCache {
  private readonly ttl: number;

  constructor(private readonly redis: RedisClient, private readonly options: RetrievalCacheOptions) {
    this.ttl = Math.max(1, Math.round(options.ttlSeconds));
  }

  private epochKey(epoch: number): string { return `sd:rc:keys:${epoch}`; }

  async get(key: string, expected: { scope: CacheScope; policy: CachePolicy }): Promise<CachedResult | undefined> {
    const raw = await this.redis.get(key);
    if (!raw) return undefined;
    let parsed: z.infer<typeof entrySchema>;
    try { parsed = entrySchema.parse(JSON.parse(raw)); }
    catch { await this.redis.del(key); return undefined; }
    // Defence in depth: the key already commits to both values, and the entry is checked
    // against them anyway, so a corrupted or transplanted entry is a miss rather than a leak.
    if (parsed.scope !== scopeHash(expected.scope) || parsed.epoch !== expected.policy.epoch || parsed.fingerprint !== expected.policy.fingerprint) {
      await this.redis.del(key);
      return undefined;
    }
    return { hits: parsed.hits, verdict: parsed.verdict };
  }

  /** Returns false when the entry was not stored (personal content, or nothing to cache). */
  async set(key: string, result: CachedResult, context: { scope: CacheScope; policy: CachePolicy; cacheable: boolean }): Promise<boolean> {
    if (!context.cacheable) return false;
    if (!result.hits.length) return false;
    const entry: CacheEntry = {
      v: 1,
      scope: scopeHash(context.scope),
      epoch: context.policy.epoch,
      fingerprint: context.policy.fingerprint,
      createdAt: new Date().toISOString(),
      ...(result.verdict ? { verdict: result.verdict } : {}),
      hits: result.hits.slice(0, 50).map(hit => ({ chunkId: hit.chunkId, score: hit.score, rerankScore: hit.rerankScore })),
    };
    const stored = await this.redis.set(key, JSON.stringify(entry), { exSeconds: this.ttl });
    if (!stored) return false;
    const set = this.epochKey(context.policy.epoch);
    await this.redis.sadd(set, key);
    await this.redis.expire(set, this.ttl * 2);
    return true;
  }

  /**
   * Delete every entry written under an epoch other than the current one. Called after an
   * activation, so a superseded policy answer cannot be served even if its TTL has not run.
   */
  async invalidateStaleEpochs(currentEpoch: number): Promise<number> {
    const keys = await this.redis.scanAll('sd:rc:keys:*');
    let removed = 0;
    for (const set of keys) {
      const epoch = Number(set.slice(set.lastIndexOf(':') + 1));
      if (epoch === currentEpoch) continue;
      const members = await this.redis.smembers(set);
      if (members.length) removed += await this.redis.del(...members);
      await this.redis.del(set);
    }
    return removed;
  }

  /** Remove every cached answer for one employee (a role change, a sign-out everywhere). */
  async invalidateEmployee(employeeId: string): Promise<number> {
    const keys = await this.redis.scanAll('sd:rc:v1:*');
    let removed = 0;
    for (const key of keys) {
      const raw = await this.redis.get(key);
      if (!raw) continue;
      try {
        const entry = JSON.parse(raw) as { scope?: string };
        // The entry stores a hash of the scope, not the id, so a match is proven by
        // recomputing the hash for each role the employee could hold.
        const candidates = (['employee', 'hr_admin', 'it_admin', 'auditor'] as const).map(role =>
          scopeHash({ employeeId, role, accessLevels: allowedAccessLevels(role as Role) }));
        if (entry.scope && candidates.includes(entry.scope)) { await this.redis.del(key); removed++; }
      } catch { await this.redis.del(key); }
    }
    return removed;
  }

  /**
   * Delete every cached retrieval result. Safe to repeat, and it changes no source of truth:
   * the next request simply retrieves instead of reusing. Exposed for the admin screen and
   * used by a test that asserts a flush leaves nothing behind.
   */
  async invalidateAll(): Promise<number> {
    const keys = await this.redis.scanAll('sd:rc:v1:*');
    const sets = await this.redis.scanAll('sd:rc:keys:*');
    let removed = 0;
    if (keys.length) removed += await this.redis.del(...keys);
    if (sets.length) removed += await this.redis.del(...sets);
    return removed;
  }

  async stats(): Promise<{ entries: number; epochSets: number }> {
    const entries = await this.redis.scanAll('sd:rc:v1:*');
    const epochSets = await this.redis.scanAll('sd:rc:keys:*');
    return { entries: entries.length, epochSets: epochSets.length };
  }
}
