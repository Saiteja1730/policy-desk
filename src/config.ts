import { randomBytes } from 'node:crypto';
import { z } from 'zod';

// Configuration is parsed once at startup and fails loudly. Anything security-relevant
// that is missing in production stops the process instead of falling back to a default.

const text = z.string().trim().min(1);
const flag = z.enum(['true', 'false']).default('false').transform(value => value === 'true');

const rawSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  HOST: z.string().trim().default('127.0.0.1'),
  DATABASE_READ_URL: text,
  DATABASE_WRITE_URL: text,
  DATABASE_AUTH_URL: text,
  DATABASE_AUDIT_URL: text,
  SESSION_SECRET: z.string().trim().optional(),
  MCP_ASSERTION_SECRET: z.string().trim().optional(),
  COOKIE_SECURE: flag,
  SESSION_TTL_MINUTES: z.coerce.number().int().min(5).max(1440).default(480),
  SESSION_IDLE_MINUTES: z.coerce.number().int().min(5).max(480).default(30),
  LOGIN_MAX_ATTEMPTS: z.coerce.number().int().min(3).max(20).default(5),
  LOGIN_WINDOW_MINUTES: z.coerce.number().int().min(1).max(120).default(15),
  API_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(5).max(600).default(60),
  QDRANT_URL: z.string().trim().default('http://127.0.0.1:6333'),
  REDIS_URL: z.string().trim().default('redis://127.0.0.1:6379'),
  RETRIEVAL_CACHE_ENABLED: flag,
  RETRIEVAL_CACHE_TTL_SECONDS: z.coerce.number().int().min(30).max(86_400).default(300),
  INDEX_WORKER_ENABLED: flag,
  INDEX_JOB_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(5),
  POLICY_INDEX_COLLECTION: z.string().trim().default('helpdesk_policy_chunks'),
  POLICY_MAX_UPLOAD_BYTES: z.coerce.number().int().min(10_000).max(20 * 1024 * 1024).default(5 * 1024 * 1024),
  OPENAI_API_KEY: z.string().trim().optional(),
  USE_OPENAI_GENERATION: flag,
  OPENAI_CHAT_MODEL: z.string().trim().default('gpt-4.1-mini'),
  OPENAI_STT_MODEL: z.string().trim().default('whisper-1'),
  OPENAI_TTS_MODEL: z.string().trim().default('gpt-4o-mini-tts'),
  OPENAI_TTS_VOICE: z.string().trim().default('alloy'),
  TRUST_PROXY: flag,
  SEED_DEMO_ACCOUNTS: flag,
});

export type Config = {
  env: 'development' | 'test' | 'production';
  port: number;
  host: string;
  database: { read: string; write: string; auth: string; audit: string };
  sessionSecret: string;
  mcpAssertionSecret: string;
  cookieSecure: boolean;
  sessionTtlMinutes: number;
  sessionIdleMinutes: number;
  login: { maxAttempts: number; windowMinutes: number };
  apiRateLimitPerMinute: number;
  qdrantUrl: string;
  redis: { url: string; cacheEnabled: boolean; cacheTtlSeconds: number };
  indexing: { workerEnabled: boolean; maxAttempts: number; collection: string; maxUploadBytes: number };
  openai: { apiKey?: string; generation: boolean; chatModel: string; sttModel: string; ttsModel: string; ttsVoice: string };
  trustProxy: boolean;
  seedDemoAccounts: boolean;
  ephemeralSecrets: string[];
  /** Configuration that works but should not ship: reported at startup, never fatal here. */
  warnings: string[];
};

const MIN_SECRET = 32;
const generated = (): string => randomBytes(32).toString('base64url');

// The compose file ships development defaults so a fresh clone starts with one command. They
// are usable, not secret: the process says so on startup rather than pretending otherwise.
const DEVELOPMENT_DEFAULTS = new Set([
  'dev-only-session-secret-0123456789abcdef0123456789',
  'dev-only-assertion-secret-0123456789abcdef01234567',
]);

export function loadConfig(source: NodeJS.ProcessEnv = process.env): Config {
  const parsed = rawSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(issue => `  ${issue.path.join('.') || '(root)'}: ${issue.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  const env = parsed.data;
  const production = env.NODE_ENV === 'production';
  const ephemeralSecrets: string[] = [];
  const warnings: string[] = [];

  // Secrets are never defaulted to a known constant. In production they are required; in
  // development a per-process random value is generated so a fresh checkout runs, and the
  // process says so on startup. An ephemeral secret means sessions die with the process,
  // which is the correct failure mode.
  const pick = (name: string, value: string | undefined): string => {
    if (value && value.length >= MIN_SECRET) {
      if (DEVELOPMENT_DEFAULTS.has(value)) warnings.push(`${name} is a documented development default; set a real value before using this outside a laptop`);
      return value;
    }
    if (value) throw new Error(`${name} must be at least ${MIN_SECRET} characters`);
    if (production) throw new Error(`${name} is required when NODE_ENV=production`);
    ephemeralSecrets.push(name);
    return generated();
  };

  return {
    env: env.NODE_ENV,
    port: env.PORT,
    host: env.HOST,
    database: {
      read: env.DATABASE_READ_URL,
      write: env.DATABASE_WRITE_URL,
      auth: env.DATABASE_AUTH_URL,
      audit: env.DATABASE_AUDIT_URL,
    },
    sessionSecret: pick('SESSION_SECRET', env.SESSION_SECRET),
    mcpAssertionSecret: pick('MCP_ASSERTION_SECRET', env.MCP_ASSERTION_SECRET),
    cookieSecure: env.COOKIE_SECURE || production,
    sessionTtlMinutes: env.SESSION_TTL_MINUTES,
    sessionIdleMinutes: env.SESSION_IDLE_MINUTES,
    login: { maxAttempts: env.LOGIN_MAX_ATTEMPTS, windowMinutes: env.LOGIN_WINDOW_MINUTES },
    apiRateLimitPerMinute: env.API_RATE_LIMIT_PER_MINUTE,
    qdrantUrl: env.QDRANT_URL,
    redis: { url: env.REDIS_URL, cacheEnabled: env.RETRIEVAL_CACHE_ENABLED, cacheTtlSeconds: env.RETRIEVAL_CACHE_TTL_SECONDS },
    indexing: {
      workerEnabled: env.INDEX_WORKER_ENABLED, maxAttempts: env.INDEX_JOB_MAX_ATTEMPTS,
      collection: env.POLICY_INDEX_COLLECTION, maxUploadBytes: env.POLICY_MAX_UPLOAD_BYTES,
    },
    openai: {
      apiKey: env.OPENAI_API_KEY || undefined,
      generation: env.USE_OPENAI_GENERATION,
      chatModel: env.OPENAI_CHAT_MODEL,
      sttModel: env.OPENAI_STT_MODEL,
      ttsModel: env.OPENAI_TTS_MODEL,
      ttsVoice: env.OPENAI_TTS_VOICE,
    },
    trustProxy: env.TRUST_PROXY,
    seedDemoAccounts: env.SEED_DEMO_ACCOUNTS,
    ephemeralSecrets,
    warnings,
  };
}
