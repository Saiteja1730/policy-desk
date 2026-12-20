// A small Prometheus client: counters, gauges and histograms, rendered in the text
// exposition format that a scrape expects.
//
// Hand-rolled for the same reason as the tracer - one registry, one endpoint, no background
// aggregation - and because the alternative hides the one thing that matters here: the label
// sets are declared up front, so a metric cannot accidentally acquire a label whose value is
// an employee id or a question. Labels are limited to the keys a metric declares, values are
// truncated, and the number of distinct label combinations per metric is capped.

export type LabelValue = string | number | boolean;

const NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const MAX_SERIES = 400;
const MAX_LABEL_LENGTH = 64;

export const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

const escapeLabel = (value: string): string => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

type MetricKind = 'counter' | 'gauge' | 'histogram';

type Series = { labels: Record<string, string>; value: number; buckets?: number[]; sum?: number; count?: number };

type Metric = {
  name: string;
  help: string;
  kind: MetricKind;
  labelNames: string[];
  buckets?: number[];
  series: Map<string, Series>;
};

const keyFor = (labels: Record<string, string>): string =>
  Object.keys(labels).sort().map(name => `${name}="${labels[name]}"`).join(',');

export type Metrics = {
  defineCounter(name: string, help: string, labelNames?: string[]): void;
  defineGauge(name: string, help: string, labelNames?: string[]): void;
  defineHistogram(name: string, help: string, labelNames?: string[], buckets?: number[]): void;
  inc(name: string, labels?: Record<string, LabelValue>, by?: number): void;
  set(name: string, value: number, labels?: Record<string, LabelValue>): void;
  observe(name: string, value: number, labels?: Record<string, LabelValue>): void;
  render(): string;
  /** The number of series held, so a test can assert the cardinality cap. */
  seriesCount(): number;
  reset(): void;
};

export function createMetrics(): Metrics {
  const metrics = new Map<string, Metric>();

  const define = (kind: MetricKind, name: string, help: string, labelNames: string[] = [], buckets?: number[]): void => {
    if (!NAME.test(name)) throw new Error(`invalid metric name: ${name}`);
    for (const label of labelNames) if (!LABEL_NAME.test(label)) throw new Error(`invalid label name: ${label}`);
    if (metrics.has(name)) return;
    metrics.set(name, { name, help, kind, labelNames, ...(buckets ? { buckets } : {}), series: new Map() });
  };

  const seriesFor = (metric: Metric, labels: Record<string, LabelValue> = {}): Series | undefined => {
    // Only declared labels are accepted. An undeclared label is dropped rather than
    // becoming an unbounded dimension.
    const clean: Record<string, string> = {};
    for (const name of metric.labelNames) {
      const raw = labels[name];
      if (raw === undefined) { clean[name] = ''; continue; }
      clean[name] = String(raw).slice(0, MAX_LABEL_LENGTH);
    }
    const key = keyFor(clean);
    const existing = metric.series.get(key);
    if (existing) return existing;
    if (metric.series.size >= MAX_SERIES) return undefined;
    const created: Series = {
      labels: clean, value: 0,
      ...(metric.kind === 'histogram' ? { buckets: new Array((metric.buckets ?? DEFAULT_BUCKETS).length).fill(0), sum: 0, count: 0 } : {}),
    };
    metric.series.set(key, created);
    return created;
  };

  return {
    defineCounter: (name, help, labels) => define('counter', name, help, labels),
    defineGauge: (name, help, labels) => define('gauge', name, help, labels),
    defineHistogram: (name, help, labels, buckets) => define('histogram', name, help, labels, buckets),

    inc(name, labels = {}, by = 1) {
      const metric = metrics.get(name);
      if (!metric || metric.kind === 'histogram') return;
      const series = seriesFor(metric, labels);
      if (series) series.value += by;
    },

    set(name, value, labels = {}) {
      const metric = metrics.get(name);
      if (!metric || metric.kind === 'histogram') return;
      const series = seriesFor(metric, labels);
      if (series) series.value = value;
    },

    observe(name, value, labels = {}) {
      const metric = metrics.get(name);
      if (!metric || metric.kind !== 'histogram') return;
      const series = seriesFor(metric, labels);
      if (!series?.buckets) return;
      const bounds = metric.buckets ?? DEFAULT_BUCKETS;
      for (let index = 0; index < bounds.length; index++) {
        if (value <= bounds[index]!) series.buckets[index] = (series.buckets[index] ?? 0) + 1;
      }
      series.sum = (series.sum ?? 0) + value;
      series.count = (series.count ?? 0) + 1;
    },

    render() {
      const lines: string[] = [];
      for (const metric of [...metrics.values()].sort((left, right) => left.name.localeCompare(right.name))) {
        lines.push(`# HELP ${metric.name} ${metric.help.replace(/\n/g, ' ')}`);
        lines.push(`# TYPE ${metric.name} ${metric.kind}`);
        const renderLabels = (labels: Record<string, string>, extra?: [string, string]): string => {
          const pairs = Object.entries(labels).map(([name, value]) => `${name}="${escapeLabel(value)}"`);
          if (extra) pairs.push(`${extra[0]}="${escapeLabel(extra[1])}"`);
          return pairs.length ? `{${pairs.join(',')}}` : '';
        };
        for (const series of [...metric.series.values()]) {
          if (metric.kind !== 'histogram') {
            lines.push(`${metric.name}${renderLabels(series.labels)} ${series.value}`);
            continue;
          }
          const bounds = metric.buckets ?? DEFAULT_BUCKETS;
          for (let index = 0; index < bounds.length; index++) {
            lines.push(`${metric.name}_bucket${renderLabels(series.labels, ['le', String(bounds[index])])} ${series.buckets?.[index] ?? 0}`);
          }
          lines.push(`${metric.name}_bucket${renderLabels(series.labels, ['le', '+Inf'])} ${series.count ?? 0}`);
          lines.push(`${metric.name}_sum${renderLabels(series.labels)} ${series.sum ?? 0}`);
          lines.push(`${metric.name}_count${renderLabels(series.labels)} ${series.count ?? 0}`);
        }
      }
      return `${lines.join('\n')}\n`;
    },

    seriesCount: () => [...metrics.values()].reduce((total, metric) => total + metric.series.size, 0),
    reset() { for (const metric of metrics.values()) metric.series.clear(); },
  };
}

/**
 * The application's metric definitions, in one place. Every label here is a code, a count or
 * a boolean: route names, intent labels, tool names, outcomes. No label is ever a question,
 * an employee id, an email address or a document body.
 */
export type AppMetrics = ReturnType<typeof createAppMetrics>;

export function createAppMetrics(metrics: Metrics = createMetrics()) {
  metrics.defineCounter('securedesk_http_requests_total', 'HTTP requests handled', ['method', 'route', 'status']);
  metrics.defineHistogram('securedesk_http_request_duration_seconds', 'HTTP request duration', ['route']);
  metrics.defineCounter('securedesk_chat_total', 'Chat requests by route', ['route']);
  metrics.defineCounter('securedesk_intent_total', 'Intent classifications', ['intent', 'action']);
  metrics.defineCounter('securedesk_retrieval_total', 'Retrieval attempts by method and outcome', ['method', 'outcome']);
  metrics.defineHistogram('securedesk_retrieval_duration_seconds', 'Retrieval duration', ['method']);
  metrics.defineCounter('securedesk_tool_calls_total', 'MCP tool calls by tool and outcome', ['tool', 'outcome']);
  metrics.defineCounter('securedesk_guardrail_total', 'Guardrail decisions', ['guard', 'outcome']);
  metrics.defineCounter('securedesk_auth_total', 'Authentication outcomes', ['event', 'outcome']);
  metrics.defineCounter('securedesk_cache_total', 'Retrieval cache lookups', ['result']);
  metrics.defineCounter('securedesk_index_jobs_total', 'Indexing jobs by outcome', ['outcome']);
  metrics.defineGauge('securedesk_corpus_sections', 'Active policy sections');
  metrics.defineGauge('securedesk_index_queue_depth', 'Index jobs waiting');
  metrics.defineGauge('securedesk_uptime_seconds', 'Process uptime');
  metrics.defineCounter('securedesk_trace_total', 'Request traces recorded', ['store', 'attribution']);
  metrics.defineCounter('securedesk_errors_total', 'Errors by code', ['code']);

  return {
    metrics,
    httpRequest(method: string, route: string, status: number, seconds: number): void {
      metrics.inc('securedesk_http_requests_total', { method, route, status }, 1);
      metrics.observe('securedesk_http_request_duration_seconds', seconds, { route });
    },
    chat(route: string): void { metrics.inc('securedesk_chat_total', { route }, 1); },
    intent(intent: string, action: string): void { metrics.inc('securedesk_intent_total', { intent, action }, 1); },
    retrieval(method: string, outcome: string, seconds: number): void {
      metrics.inc('securedesk_retrieval_total', { method, outcome }, 1);
      metrics.observe('securedesk_retrieval_duration_seconds', seconds, { method });
    },
    tool(tool: string, outcome: string): void { metrics.inc('securedesk_tool_calls_total', { tool, outcome }, 1); },
    guardrail(guard: string, outcome: string): void { metrics.inc('securedesk_guardrail_total', { guard, outcome }, 1); },
    auth(event: string, outcome: string): void { metrics.inc('securedesk_auth_total', { event, outcome }, 1); },
    cache(result: string): void { metrics.inc('securedesk_cache_total', { result }, 1); },
    indexJob(outcome: string): void { metrics.inc('securedesk_index_jobs_total', { outcome }, 1); },
    trace(store: string, attribution: string): void { metrics.inc('securedesk_trace_total', { store, attribution }, 1); },
    error(code: string): void { metrics.inc('securedesk_errors_total', { code }, 1); },
    setGauge(name: 'sections' | 'queue' | 'uptime', value: number): void {
      const map = { sections: 'securedesk_corpus_sections', queue: 'securedesk_index_queue_depth', uptime: 'securedesk_uptime_seconds' } as const;
      metrics.set(map[name], value);
    },
    render: () => metrics.render(),
  };
}
