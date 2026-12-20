import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import type { Logger } from './log.js';

// Tracing, in the OpenTelemetry data model, without the OpenTelemetry SDK.
//
// Why not the SDK: it is a large dependency with its own global provider, its own shutdown
// semantics and its own background exporter, and this application has exactly one tracer
// and one exporter. What matters for interoperability is the wire format and the identifiers,
// not the package. Spans here carry W3C trace ids (32 hex) and span ids (16 hex), a parent
// link, attributes, events and a status, and the exporter emits OTLP/HTTP JSON to
// `${OTEL_EXPORTER_OTLP_ENDPOINT}/v1/traces` - the same shape a Collector, Tempo or Jaeger
// accepts. If a future phase wants the full SDK, `SpanExporter` is the seam.
//
// The other reason is testability: a test can hand the tracer a MemoryExporter and assert
// the exact span tree the workflow produced, with no collector running.

export type SpanStatus = 'unset' | 'ok' | 'error';

export type SpanAttribute = string | number | boolean;

export type SpanData = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTimeMs: number;
  endTimeMs: number;
  durationMs: number;
  attributes: Record<string, SpanAttribute>;
  events: { name: string; atMs: number; attributes: Record<string, SpanAttribute> }[];
  status: SpanStatus;
  errorMessage?: string;
};

export type SpanExporter = {
  export(spans: readonly SpanData[]): void | Promise<void>;
  shutdown?(): void | Promise<void>;
};

const hex = (bytes: number): string => randomBytes(bytes).toString('hex');

export type Span = {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  setAttribute(key: string, value: SpanAttribute): Span;
  addEvent(name: string, attributes?: Record<string, SpanAttribute>): Span;
  setStatus(status: SpanStatus, errorMessage?: string): Span;
  /** Records an error from a thrown value and marks the span failed. */
  fail(error: unknown): Span;
  end(attributes?: Record<string, SpanAttribute>): SpanData;
  readonly ended: boolean;
};

export type TracerOptions = {
  serviceName?: string;
  exporter?: SpanExporter;
  logger?: Logger;
  now?: () => number;
  /** Keeps a bounded in-memory copy of recent spans for the trace viewer. */
  capacity?: number;
  sampleRatio?: number;
};

export type Tracer = {
  startSpan(name: string, attributes?: Record<string, SpanAttribute>): Span;
  /** Runs `fn` inside a span, ending it ok or failed and re-throwing. */
  withSpan<T>(name: string, attributes: Record<string, SpanAttribute>, fn: (span: Span) => Promise<T> | T): Promise<T>;
  /** The span that is currently open on this async context, if any. */
  current(): Span | undefined;
  /** Spans that ended, newest last, bounded by `capacity`. */
  recent(limit?: number): SpanData[];
  flush(): Promise<void>;
  shutdown(): Promise<void>;
};

const MAX_ATTRIBUTES = 40;
const MAX_ATTRIBUTE_LENGTH = 240;

/** Attributes are bounded: a span is a diagnostic, not a place to dump a document. */
function trimAttribute(value: SpanAttribute): SpanAttribute {
  if (typeof value === 'string' && value.length > MAX_ATTRIBUTE_LENGTH) return `${value.slice(0, MAX_ATTRIBUTE_LENGTH)}...`;
  return value;
}

export function createTracer(options: TracerOptions = {}): Tracer {
  const now = options.now ?? (() => Date.now());
  const serviceName = options.serviceName ?? 'securedesk-ai';
  const capacity = options.capacity ?? 200;
  const sampleRatio = Math.max(0, Math.min(1, options.sampleRatio ?? 1));
  const storage = new AsyncLocalStorage<Span>();
  const finished: SpanData[] = [];
  const open = new Set<Span>();

  const makeSpan = (name: string, parent: Span | undefined, attributes: Record<string, SpanAttribute>): Span => {
    const traceId = parent?.traceId ?? hex(16);
    const spanId = hex(8);
    const startTimeMs = now();
    // Attributes given at creation are part of the span. They used to be dropped here,
    // which made every attribute set at start time invisible to the exporter.
    const attrs: Record<string, SpanAttribute> = {};
    for (const [key, value] of Object.entries(attributes).slice(0, MAX_ATTRIBUTES)) attrs[key] = trimAttribute(value);
    let status: SpanStatus = 'unset';
    let errorMessage: string | undefined;
    const events: SpanData['events'] = [];
    let ended = false;
    let produced: SpanData | undefined;

    const span: Span = {
      traceId, spanId, name,
      ...(parent ? { parentSpanId: parent.spanId } : {}),
      get ended() { return ended; },
      setAttribute(key, value) {
        if (Object.keys(attrs).length >= MAX_ATTRIBUTES) return span;
        attrs[key] = trimAttribute(value);
        return span;
      },
      addEvent(eventName, eventAttributes = {}) {
        if (events.length >= 20) return span;
        const clean: Record<string, SpanAttribute> = {};
        for (const [key, value] of Object.entries(eventAttributes).slice(0, 10)) clean[key] = trimAttribute(value);
        events.push({ name: eventName, atMs: now(), attributes: clean });
        return span;
      },
      setStatus(next, message) {
        status = next;
        if (message) errorMessage = trimAttribute(message) as string;
        return span;
      },
      fail(error) {
        const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        status = 'error';
        errorMessage = trimAttribute(message) as string;
        return span;
      },
      end(extra) {
        if (produced) return produced;
        ended = true;
        if (extra) for (const [key, value] of Object.entries(extra)) {
          if (Object.keys(attrs).length < MAX_ATTRIBUTES) attrs[key] = trimAttribute(value);
        }
        const endTimeMs = now();
        const data: SpanData = {
          traceId, spanId, ...(parent ? { parentSpanId: parent.spanId } : {}), name,
          startTimeMs, endTimeMs, durationMs: Math.max(0, endTimeMs - startTimeMs),
          attributes: attrs, events,
          status: status === 'unset' ? 'ok' : status,
          ...(errorMessage ? { errorMessage } : {}),
        };
        produced = data;
        open.delete(span);
        if (Math.random() <= sampleRatio) {
          finished.push(data);
          while (finished.length > capacity) finished.shift();
        }
        options.exporter?.export([data]);
        return data;
      },
    };
    open.add(span);
    return span;
  };

  return {
    startSpan(name, attributes = {}) {
      return makeSpan(name, storage.getStore(), attributes);
    },
    async withSpan(name, attributes, fn) {
      const span = makeSpan(name, storage.getStore(), attributes);
      try {
        const result = await storage.run(span, () => fn(span));
        span.end();
        return result;
      } catch (error) {
        span.fail(error);
        span.end();
        throw error;
      }
    },
    current: () => storage.getStore(),
    recent(limit = 50) { return finished.slice(-limit); },
    async flush() { await options.exporter?.export(finished.slice()); },
    async shutdown() {
      for (const span of [...open]) span.end();
      await options.exporter?.shutdown?.();
    },
  };
}

/** Keeps spans in memory. The trace viewer reads the store, not this. Used by tests. */
export function memoryExporter(): SpanExporter & { spans: SpanData[] } {
  const spans: SpanData[] = [];
  return {
    spans,
    export(batch) { spans.push(...batch); },
  };
}

/**
 * Writes one structured line per span, through the scrubbing logger. Span attributes are
 * handed to the logger as fields and the logger's allowlist decides what survives, so a
 * span attribute that was never meant for a log line cannot become one.
 */
export function consoleExporter(logger: Logger): SpanExporter {
  return {
    export(batch) {
      for (const span of batch) {
        logger.info('span', {
          trace_id: span.traceId,
          span_id: span.spanId,
          parent_span_id: span.parentSpanId ?? null,
          route: span.name,
          duration_ms: Math.round(span.durationMs),
          status: span.status === 'error' ? 1 : 0,
          failure_reason: span.errorMessage ?? null,
          // OTel attribute names are dotted (`http.status_code`); the log allowlist is
          // snake_case, so the mapping is explicit rather than silently dropped.
          ...Object.fromEntries(Object.entries(span.attributes).map(([key, value]) => [key.replace(/\./g, '_'), value])),
        });
      }
    },
  };
}

/**
 * Sends OTLP/HTTP JSON. Batched, best effort, and incapable of failing a request: a slow or
 * broken collector is logged once and then skipped until the next successful flush.
 */
export function otlpHttpExporter(options: {
  endpoint: string;
  headers?: Record<string, string>;
  serviceName?: string;
  batchSize?: number;
  timeoutMs?: number;
  logger?: Logger;
  fetchImpl?: typeof fetch;
}): SpanExporter & { pending(): number } {
  const url = `${options.endpoint.replace(/\/+$/, '')}/v1/traces`;
  const batchSize = options.batchSize ?? 32;
  const timeoutMs = options.timeoutMs ?? 3000;
  const doFetch = options.fetchImpl ?? fetch;
  const queue: SpanData[] = [];
  let inFlight = false;
  let failing = false;

  const send = async (spans: SpanData[]): Promise<void> => {
    if (!spans.length) return;
    const body = JSON.stringify(toOtlp(spans, options.serviceName ?? 'securedesk-ai'));
    try {
      const response = await doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...options.headers },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new Error(`collector responded ${response.status}`);
      if (failing) { options.logger?.info('trace_export_recovered', { component: 'tracing' }); failing = false; }
    } catch (error) {
      // One line per outage, not one per span.
      if (!failing) {
        failing = true;
        options.logger?.warn('trace_export_failed', { component: 'tracing', reason: (error as Error).message.slice(0, 120) });
      }
    }
  };

  return {
    pending: () => queue.length,
    export(batch) {
      queue.push(...batch);
      if (queue.length >= batchSize && !inFlight) {
        inFlight = true;
        const drained = queue.splice(0, queue.length);
        void send(drained).finally(() => { inFlight = false; });
      }
    },
    async shutdown() {
      const drained = queue.splice(0, queue.length);
      await send(drained);
    },
  };
}

export type OtlpSpan = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: { key: string; value: Record<string, string | number | boolean> }[];
  events?: { name: string; timeUnixNano: string }[];
  status: { code: number; message?: string };
};

export type OtlpPayload = {
  resourceSpans: {
    resource: { attributes: { key: string; value: Record<string, string> }[] };
    scopeSpans: { scope: { name: string; version: string }; spans: OtlpSpan[] }[];
  }[];
};

const otlpValue = (value: SpanAttribute): Record<string, string | number | boolean> => {
  if (typeof value === 'boolean') return { boolValue: value };
  if (typeof value === 'number') return Number.isInteger(value) ? { intValue: value } : { doubleValue: value };
  return { stringValue: value };
};

/** The OTLP/HTTP JSON encoding of a batch of spans. Exported so a test can assert it. */
export function toOtlp(spans: readonly SpanData[], serviceName: string, scopeVersion = '8.0.0'): OtlpPayload {
  return {
    resourceSpans: [{
      resource: { attributes: [{ key: 'service.name', value: { stringValue: serviceName } }] },
      scopeSpans: [{
        scope: { name: 'securedesk.workflow', version: scopeVersion },
        spans: spans.map(span => ({
          traceId: span.traceId,
          spanId: span.spanId,
          ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
          name: span.name,
          kind: 1,
          startTimeUnixNano: `${Math.round(span.startTimeMs * 1e6)}`,
          endTimeUnixNano: `${Math.round(span.endTimeMs * 1e6)}`,
          attributes: Object.entries(span.attributes).map(([key, value]) => ({ key, value: otlpValue(value) })),
          ...(span.events.length ? { events: span.events.map(event => ({ name: event.name, timeUnixNano: `${Math.round(event.atMs * 1e6)}` })) } : {}),
          status: { code: span.status === 'error' ? 2 : 1, ...(span.errorMessage ? { message: span.errorMessage } : {}) },
        })),
      }],
    }],
  };
}
