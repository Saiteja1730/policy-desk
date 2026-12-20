import { z } from 'zod';
import type { RedisClient } from '../redis/client.js';

// The corpus-changed bus.
//
// Activation happens in the API process (or a worker); retrieval happens in every process
// that serves requests. The database is the truth, and this channel is only the "re-read it
// now" signal: a subscriber reloads the corpus from the database rather than trusting the
// message's contents. A lost message therefore delays a reload; it cannot corrupt one, and
// the periodic refresh in the server closes that gap.

export const POLICY_CHANNEL = 'sd:policy:changed';

export const policyEventSchema = z.object({
  type: z.literal('policy_changed'),
  epoch: z.number().int().nonnegative(),
  documentId: z.string().min(1),
  versionId: z.string().min(1),
  action: z.enum(['activated', 'retired', 'deleted']),
  at: z.string(),
}).strict();

export type PolicyEvent = z.infer<typeof policyEventSchema>;

export class PolicyBus {
  constructor(private readonly redis: RedisClient) {}

  async publish(event: Omit<PolicyEvent, 'type' | 'at'> & { action: PolicyEvent['action'] }): Promise<void> {
    const message: PolicyEvent = { type: 'policy_changed', at: new Date().toISOString(), ...event };
    await this.redis.publish(POLICY_CHANNEL, JSON.stringify(message));
  }

  /** Subscribe with a dedicated connection; the callback receives only well-formed events. */
  async subscribe(handler: (event: PolicyEvent) => void): Promise<() => Promise<void>> {
    const connection = await this.redis.subscriber();
    await connection.subscribe([POLICY_CHANNEL], (_channel, message) => {
      try {
        const parsed = policyEventSchema.safeParse(JSON.parse(message));
        if (parsed.success) handler(parsed.data);
      } catch { /* a malformed message is not a reason to stop listening */ }
    });
    return async () => { await connection.close(); };
  }
}
