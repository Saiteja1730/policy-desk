import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Config } from '../config.js';
import { createLogger, type Logger } from './log.js';
import { createAppMetrics, createMetrics, type AppMetrics } from './metrics.js';
import { consoleExporter, createTracer, otlpHttpExporter, type Span, type Tracer } from './tracing.js';
import { MemoryTraceStore, PgTraceStore, type TraceStore } from './trace-store.js';
import type { RequestTrace } from './request-trace.js';
import type { Pool } from 'pg';

// One object that carries the three observability surfaces, so a route can instrument itself
// with `telemetry.span(...)` and a request can end with `telemetry.record(trace)` without
// reaching for module-level singletons. Tests build their own instance, which is why none of
// this is global.

export type Telemetry = {
  logger: Logger;
  tracer: Tracer;
  metrics: AppMetrics;
  traces: TraceStore;
  /** Stores, counts and closes out a finished request trace. Never throws. */
  record(trace: RequestTrace): Promise<void>;
  /** Runs `fn` inside a child span of the current request span. */
  span<T>(name: string, attributes: Record<string, string | number | boolean>, fn: (span: Span) => Promise<T>): Promise<T>;
  /** Express middleware: root span, latency histogram, request counter, in-flight counter. */
  middleware(): RequestHandler;
  /** Prometheus exposition, with the scrape rules this app needs. */
  metricsHandler(config: Config): RequestHandler;
  inFlight(): number;
  startUptime(): () => void;
  shutdown(): Promise<void>;
};

export type TelemetryOptions = {
  config: Config;
  /** The pool that may insert traces (`auth` in the app). A test may pass none. */
  tracePool?: Pool;
  /** The pool that may read them (`audit`). Defaults to the write pool for a test harness. */
  traceReadPool?: Pool;
  logger?: Logger;
  sink?: (line: string) => void;
  now?: () => number;
};

export function createTelemetry(options: TelemetryOptions): Telemetry {
  const { config } = options;
  const logger = options.logger ?? createLogger({
    level: config.logLevel,
    ...(options.sink ? { sink: options.sink } : {}),
    service: 'securedesk-ai',
  });
  const metrics = createAppMetrics(createMetrics());

  const exporters = [consoleExporter(logger)];
  if (config.otel.endpoint) {
    exporters.push(otlpHttpExporter({
      endpoint: config.otel.endpoint,
      serviceName: config.otel.serviceName,
      ...(config.otel.headers ? { headers: config.otel.headers } : {}),
      logger,
    }));
  }
  const tracer = createTracer({
    serviceName: config.otel.serviceName,
    logger,
    ...(options.now ? { now: options.now } : {}),
    exporter: { export: batch => { for (const exporter of exporters) void exporter.export(batch); } },
  });

  const traces: TraceStore = config.traceStore === 'memory' || !options.tracePool
    ? new MemoryTraceStore()
    : new PgTraceStore({ write: options.tracePool, read: options.traceReadPool ?? options.tracePool }, logger);

  let inFlight = 0;

  const record = async (trace: RequestTrace): Promise<void> => {
    try {
      await traces.record(trace);
      metrics.trace(traces.kind, trace.attribution);
    } catch (error) {
      logger.warn('trace_record_failed', { component: 'tracing', reason: (error as Error).message.slice(0, 120) });
    }
    logger.info('request_trace', {
      request_id: trace.requestId,
      employee_id: trace.employeeId,
      role: trace.role,
      route: trace.route,
      intent: trace.intent ?? 'none',
      confidence: trace.confidence ?? 0,
      intent_action: trace.intentAction ?? 'none',
      graph_path: trace.graphPath.join('>'),
      retrieval_method: trace.retrieval?.method ?? 'none',
      documents: trace.retrieval?.documents ?? [],
      top_score: trace.retrieval?.topScore ?? 0,
      abstained: trace.retrieval?.abstained ?? false,
      tool: trace.tool?.name ?? 'none',
      tool_outcome: trace.tool?.outcome ?? 'none',
      authorization: trace.authorization,
      validation: trace.validation,
      latency_ms: trace.latencyMs,
      corrections: trace.corrections,
      engine: trace.engine ?? 'none',
      failure_reason: trace.failureReason ?? 'none',
      attribution: trace.attribution,
      attribution_reasons: trace.attributionReasons,
    });
  };

  return {
    logger, tracer, metrics, traces, record,
    span: (name, attributes, fn) => tracer.withSpan(name, attributes, fn),
    inFlight: () => inFlight,

    middleware(): RequestHandler {
      return (req: Request, res: Response, next: NextFunction) => {
        const started = process.hrtime.bigint();
        const span = tracer.startSpan(`http.${req.method.toLowerCase()}`, {
          'http.method': req.method,
          'http.route': req.path.split('/').slice(0, 4).join('/'),
        });
        inFlight += 1;
        res.on('finish', () => {
          inFlight -= 1;
          const seconds = Number(process.hrtime.bigint() - started) / 1e9;
          const route = normaliseRoute(`${req.baseUrl}${req.route?.path ?? ''}` || req.path);
          metrics.httpRequest(req.method, route, res.statusCode, seconds);
          span.setAttribute('http.status_code', res.statusCode);
          span.setAttribute('http.route', route);
          if (res.statusCode >= 500) span.setStatus('error', `http ${res.statusCode}`);
          span.end();
        });
        res.on('close', () => { if (!res.writableEnded) span.setStatus('error', 'client_closed'); });
        next();
      };
    },

    metricsHandler(config: Config): RequestHandler {
      return (req, res, next) => {
        if (!config.metrics.enabled) { res.status(404).json({ error: 'Metrics are disabled.' }); return; }
        // A scrape has no session. Two ways to authorize it: a bearer token, or a loopback
        // caller. Anything else is refused, so a deployment that binds to 0.0.0.0 does not
        // publish its internals to the network by accident.
        const token = config.metrics.token;
        const address = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
        const loopback = address === '127.0.0.1' || address === '::1';
        if (token) {
          const header = req.get('authorization') ?? '';
          if (header !== `Bearer ${token}`) { res.status(401).json({ error: 'Metrics require a bearer token.' }); return; }
        } else if (!loopback) {
          res.status(403).json({ error: 'Metrics are available from the local host only unless METRICS_TOKEN is set.' });
          return;
        }
        res.setHeader('content-type', 'text/plain; version=0.0.4; charset=utf-8');
        res.setHeader('cache-control', 'no-store');
        res.send(metrics.render());
        next?.();
      };
    },

    startUptime() {
      const started = Date.now();
      metrics.setGauge('uptime', Math.round((Date.now() - started) / 1000));
      const timer = setInterval(() => metrics.setGauge('uptime', Math.round((Date.now() - started) / 1000)), 15_000);
      timer.unref?.();
      return () => clearInterval(timer);
    },

    async shutdown() {
      await tracer.shutdown();
    },
  };
}

/**
 * Collapses ids out of a path so a metric label has bounded cardinality: `/api/actions/<uuid>`
 * is one series, not one per action. This is the difference between a useful histogram and a
 * memory leak that looks like a dashboard.
 */
export function normaliseRoute(path: string): string {
  return path
    .split('/')
    .map(segment => (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment) ? ':id' : segment))
    .join('/') || '/';
}
