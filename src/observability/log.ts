// Structured logging with a whitelist, not a blacklist.
//
// Every log line is one JSON object with a fixed shape: `{ts, level, event, ...fields}`.
// The point of this module is what it refuses to write. A field name that is not on the
// allowlist is dropped, a value that is not a scalar is dropped, and every string that
// survives is passed through a scrubber that removes the shapes of personal data and
// credentials. A caller that passes `{ question }` gets a line with no question in it and a
// `dropped` count, which is visible in the output rather than silent.
//
// This is a second line of defence behind the request trace, which is built from a fixed
// field list and has no free-text column at all (src/observability/request-trace.ts).

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type LogValue = string | number | boolean | null | undefined | readonly string[] | readonly number[];

export type LogFields = Record<string, LogValue>;

export type LogRecord = {
  ts: string;
  level: LogLevel;
  event: string;
  [key: string]: unknown;
};

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * Field names a log line may carry. Anything else is dropped: the allowlist is short on
 * purpose, so adding a field to a log line is a deliberate act that shows up in review.
 * Identifiers, counts, codes and booleans only - never a question, an answer or a record.
 */
const ALLOWED = new Set([
  // correlation and identity (the employee id is an internal key, not personal data)
  'request_id', 'trace_id', 'span_id', 'parent_span_id', 'employee_id', 'role', 'session_id_hash',
  'route', 'path', 'method', 'status', 'status_code', 'duration_ms', 'latency_ms', 'ip_hash',
  // what the workflow decided
  'intent', 'confidence', 'intent_action', 'intent_source', 'step', 'steps', 'graph_path',
  'retrieval_method', 'documents', 'document_ids', 'top_score', 'rerank_top', 'variants',
  'candidates', 'retrievals', 'corrections', 'sufficient', 'p_covered', 'abstained', 'engine',
  'tool', 'tool_outcome', 'authorization', 'validation', 'issues', 'failure_reason', 'reason',
  'attribution', 'attribution_reasons', 'risk', 'route_reason',
  // operations
  'event_count', 'count', 'total', 'documents_count', 'chunks', 'versions', 'epoch', 'queue_depth',
  'jobs', 'job', 'attempts', 'max_attempts', 'duplicate', 'cached', 'cache', 'ttl_s', 'collection',
  'component', 'dependency', 'ready', 'degraded', 'signal', 'phase', 'version', 'build', 'model',
  'port', 'host', 'url_host', 'node_env', 'worker', 'kind', 'name', 'scope', 'detail_code',
  'rejected', 'dropped_fields', 'metric', 'value', 'limit', 'window_s', 'remaining',
  // startup and indexer operations (server.ts and the worker)
  'policies', 'documents', 'corpus_epoch', 'reranker', 'retrieval_cache', 'index_worker',
  'http_method', 'http_route', 'http_status_code', 'otlp', 'tracing',
  'imported', 'requeued', 'reclaimed', 'embedded', 'effect', 'document', 'entry', 'budget',
  'spent', 'queue', 'worker_state', 'cache_entries', 'entries', 'removed', 'purged',
]);

/**
 * Substrings that must never appear in a log field name, even if the allowlist were widened
 * by mistake. A field named `answer_preview` or `question_hash` would otherwise sneak past a
 * plain allowlist review.
 */
const FORBIDDEN_FRAGMENTS = ['question', 'answer', 'passage', 'prompt', 'password', 'passcode', 'secret', 'token', 'cookie', 'authorization_header', 'assertion', 'transcript', 'audio', 'email_address', 'phone_number', 'payload', 'body', 'text'];

const EMAIL = /\b[\w.+-]+@[\w-]+\.[\w.-]{2,}\b/g;
const PHONE = /(?:\+\d{1,3}[\s-]?)?(?:\d[\s-]?){9,13}\d/g;
const SCRYPT = /scrypt\$[^\s"]+/g;
const JWT = /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}\b/g;
const BEARER = /\bBearer\s+[\w.~+/-]{8,}=*/gi;
const LONG_TOKEN = /\b[A-Za-z0-9+/_-]{28,}={0,2}\b/g;
const PAN = /\b[A-Z]{5}\d{4}[A-Z]\b/g;

/**
 * Removes the shapes of personal data and credentials from a string. It is intentionally
 * aggressive: a false positive costs a redacted word in a log line, a false negative costs
 * a customer's phone number in a log aggregator.
 */
export function scrub(value: string): string {
  return value
    .replace(EMAIL, '[email]')
    .replace(SCRYPT, '[hash]')
    .replace(JWT, '[jwt]')
    .replace(BEARER, 'Bearer [redacted]')
    .replace(PAN, '[pan]')
    .replace(PHONE, match => (match.replace(/\D/g, '').length >= 10 ? '[number]' : match))
    .replace(LONG_TOKEN, '[token]')
    .slice(0, 240);
}

/**
 * Correlation ids are high-entropy hex strings, which is exactly what the token scrubber
 * looks for. They are identifiers the log is supposed to carry, so they bypass the scrubber
 * and are truncated instead.
 */
const SAFE_ID_KEYS = new Set(['trace_id', 'span_id', 'parent_span_id', 'request_id', 'session_id_hash']);

const isAllowedKey = (key: string): boolean => {
  if (!/^[a-z][a-z0-9_]{0,48}$/.test(key)) return false;
  if (FORBIDDEN_FRAGMENTS.some(fragment => key.includes(fragment))) return false;
  return ALLOWED.has(key);
};

/** Drops unknown fields and scrubs the ones that survive. Returns the fields and a count. */
export function sanitize(fields: LogFields): { fields: Record<string, string | number | boolean | null>; dropped: number } {
  const clean: Record<string, string | number | boolean | null> = {};
  let dropped = 0;
  for (const [key, raw] of Object.entries(fields)) {
    if (!isAllowedKey(key) || raw === undefined) { dropped += 1; continue; }
    if (typeof raw === 'number') { clean[key] = Number.isFinite(raw) ? raw : null; continue; }
    if (typeof raw === 'boolean' || raw === null) { clean[key] = raw; continue; }
    if (SAFE_ID_KEYS.has(key) && typeof raw === 'string') { clean[key] = raw.slice(0, 64); continue; }
    if (Array.isArray(raw)) {
      clean[key] = scrub(raw.slice(0, 20).map(item => String(item)).join(','));
      continue;
    }
    clean[key] = scrub(String(raw));
  }
  return { fields: clean, dropped };
}

export type Logger = {
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
  child(context: LogFields): Logger;
};

export type LoggerOptions = {
  level?: LogLevel;
  /** Where a rendered line goes. Injectable so a test can read what was actually written. */
  sink?: (line: string) => void;
  context?: LogFields;
  now?: () => Date;
  service?: string;
};

/**
 * A logger that renders one JSON object per line. There is no formatting string anywhere,
 * so a value can never be interpreted as a format directive, and no field is concatenated
 * into a message.
 */
export function createLogger(options: LoggerOptions = {}): Logger {
  const level = options.level ?? 'info';
  const sink = options.sink ?? ((line: string) => { process.stdout.write(`${line}\n`); });
  const now = options.now ?? (() => new Date());
  const base = options.context ?? {};

  const emit = (entryLevel: LogLevel, event: string, fields: LogFields = {}): void => {
    if (LEVELS[entryLevel] < LEVELS[level]) return;
    const { fields: clean, dropped } = sanitize({ ...base, ...fields });
    const record: LogRecord = {
      ts: now().toISOString(),
      level: entryLevel,
      event: scrub(event),
      ...clean,
    };
    if (dropped) record.dropped_fields = dropped;
    if (options.service) record.component = options.service;
    try { sink(JSON.stringify(record)); } catch { /* A broken sink must not fail a request. */ }
  };

  const logger: Logger = {
    debug: (event, fields) => emit('debug', event, fields),
    info: (event, fields) => emit('info', event, fields),
    warn: (event, fields) => emit('warn', event, fields),
    error: (event, fields) => emit('error', event, fields),
    child: context => createLogger({ ...options, context: { ...base, ...context } }),
  };
  return logger;
}

/** A logger that writes nowhere. Used when a test wants the code path without the output. */
export const silentLogger: Logger = {
  debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined,
  child: () => silentLogger,
};
