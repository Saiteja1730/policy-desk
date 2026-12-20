import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLogger, sanitize, scrub, silentLogger } from '../src/observability/log.js';
import { createMetrics } from '../src/observability/metrics.js';
import { createTracer, memoryExporter, toOtlp } from '../src/observability/tracing.js';
import { buildRequestTrace, attributeFailure, toRow, fromRow, toAttributes } from '../src/observability/request-trace.js';
import { MemoryTraceStore } from '../src/observability/trace-store.js';
import { normaliseRoute } from '../src/observability/telemetry.js';
import type { Reply } from '../src/types.js';

// Phase 8: the observability layer, tested for what it records and what it refuses to record.
//
// The assertions that matter most are the negative ones. A trace is only safe to store if it
// cannot hold a question, an answer or a record, and the way to know that is to push those
// through the logger and the trace builder and assert they are gone.

const lines: string[] = [];
const logger = createLogger({ level: 'debug', sink: line => lines.push(line), now: () => new Date('2026-12-20T08:00:00.000Z') });
const last = () => JSON.parse(lines.at(-1) ?? '{}');

void test('the logger drops a field whose name is not on the allowlist', () => {
  lines.length = 0;
  logger.info('chat', { request_id: 'r-1', question: 'What is my salary?', answer: 'Nothing', intent: 'payroll' });
  const record = last();
  assert.equal(record.request_id, 'r-1');
  assert.equal(record.intent, 'payroll');
  assert.equal(record.question, undefined, 'a question must never be written');
  assert.equal(record.answer, undefined, 'an answer must never be written');
  assert.equal(record.dropped_fields, 2, 'the dropped count is visible rather than silent');
});

void test('the logger scrubs the shapes of personal data and credentials out of an allowed field', () => {
  lines.length = 0;
  logger.warn('policy_rejected', { reason: 'contact priya.sharma@example.com or +91 98450 12345, hash scrypt$32768$8$1$abc$def' });
  const record = last();
  assert.doesNotMatch(record.reason, /priya\.sharma@example\.com/);
  assert.doesNotMatch(record.reason, /98450/);
  assert.doesNotMatch(record.reason, /scrypt\$/);
  assert.match(record.reason, /\[email\]/);
});

void test('correlation ids survive the scrubber, because they are identifiers the log is for', () => {
  lines.length = 0;
  const traceId = 'a'.repeat(32);
  logger.info('span', { trace_id: traceId, span_id: 'b'.repeat(16), request_id: '4f1c2d3e-0000-4000-8000-000000000000' });
  const record = last();
  assert.equal(record.trace_id, traceId);
  assert.equal(record.span_id, 'b'.repeat(16));
  assert.equal(record.request_id, '4f1c2d3e-0000-4000-8000-000000000000');
});

void test('the level filter and the child context work', () => {
  lines.length = 0;
  const quiet = logger.child({ request_id: 'r-9' });
  createLogger({ level: 'warn', sink: line => lines.push(line) }).info('suppressed', {});
  assert.equal(lines.length, 0, 'info is below the warn threshold');
  quiet.debug('kept', { step: 'normalize_input' });
  assert.equal(last().request_id, 'r-9', 'a child logger carries its context');
  assert.equal(last().level, 'debug');
});

void test('scrub and sanitize are usable on their own', () => {
  assert.equal(scrub('call +919876543210'), 'call [number]');
  const { fields, dropped } = sanitize({ tool: 'get_my_leave_balance', payload: 'x', count: 3 });
  assert.deepEqual(fields, { tool: 'get_my_leave_balance', count: 3 });
  assert.equal(dropped, 1);
  silentLogger.info('nothing happens', { question: 'ignored' });
});

void test('a span tree carries parent links, durations, events and status', async () => {
  const exporter = memoryExporter();
  let clock = 1_000;
  const tracer = createTracer({ exporter, now: () => (clock += 5) });
  // A child is linked through the async context, which is what the real code relies on: the
  // HTTP span is open while the retrieval span starts inside it.
  await tracer.withSpan('workflow.chat', { 'request.id': 'r-1' }, async () => {
    const child = tracer.startSpan('retrieval.hybrid', { 'retrieval.method': 'vector+bm25+rrf' });
    child.addEvent('step.policy_retrieval', { docs: 3 });
    child.end();
  });

  assert.equal(exporter.spans.length, 2);
  // Spans are exported as they end, so the child arrives first; the tree is read by name.
  const first = exporter.spans.find(span => span.name === 'workflow.chat');
  const second = exporter.spans.find(span => span.name === 'retrieval.hybrid');
  assert.equal(first?.name, 'workflow.chat');
  assert.equal(first?.parentSpanId, undefined);
  assert.equal(second?.parentSpanId, first?.spanId, 'the second span is a child of the first');
  assert.equal(second?.traceId, first?.traceId, 'a child shares the trace id');
  assert.match(first?.traceId ?? '', /^[0-9a-f]{32}$/);
  assert.match(first?.spanId ?? '', /^[0-9a-f]{16}$/);
  assert.ok((second?.durationMs ?? -1) >= 0);
  assert.equal(second?.events[0]?.name, 'step.policy_retrieval');
  assert.equal(first?.status, 'ok');
});

void test('a failed span is marked and a thrown error still propagates', async () => {
  const exporter = memoryExporter();
  const tracer = createTracer({ exporter });
  await assert.rejects(tracer.withSpan('tool.call', { tool: 'create_it_ticket' }, async () => { throw Error('forbidden'); }), /forbidden/);
  const span = exporter.spans.at(-1);
  assert.equal(span?.status, 'error');
  assert.match(span?.errorMessage ?? '', /forbidden/);
});

void test('the OTLP payload is the shape a collector accepts', () => {
  const exporter = memoryExporter();
  const tracer = createTracer({ exporter });
  const span = tracer.startSpan('workflow.chat', { 'intent.label': 'hr_policy', 'workflow.corrections': 0, 'retrieval.abstained': false });
  span.end();
  const payload = toOtlp(exporter.spans, 'securedesk-ai');
  const scope = payload.resourceSpans[0]?.scopeSpans[0];
  const wire = scope?.spans.find(span => span.name === 'workflow.chat');
  assert.equal(payload.resourceSpans[0]?.resource.attributes[0]?.value.stringValue, 'securedesk-ai');
  assert.equal(wire?.name, 'workflow.chat');
  assert.match(wire?.traceId ?? '', /^[0-9a-f]{32}$/);
  assert.equal(wire?.kind, 1);
  assert.match(wire?.startTimeUnixNano ?? '', /^\d+$/);
  assert.equal(wire?.status.code, 1);
  const attributes = Object.fromEntries((wire?.attributes ?? []).map(attribute => [attribute.key, attribute.value]));
  assert.deepEqual(attributes['intent.label'], { stringValue: 'hr_policy' });
  assert.deepEqual(attributes['workflow.corrections'], { intValue: 0 });
  assert.deepEqual(attributes['retrieval.abstained'], { boolValue: false });
});

void test('an OTLP exporter that cannot reach its collector never throws into a request', async () => {
  const { otlpHttpExporter } = await import('../src/observability/tracing.js');
  const seen: string[] = [];
  const exporter = otlpHttpExporter({
    endpoint: 'http://127.0.0.1:1',
    batchSize: 1,
    logger: createLogger({ sink: line => seen.push(line) }),
    fetchImpl: async () => { throw Error('connect ECONNREFUSED'); },
  });
  const tracer = createTracer({ exporter });
  tracer.startSpan('workflow.chat').end();
  await exporter.shutdown?.();
  assert.ok(seen.some(line => line.includes('trace_export_failed')), 'the failure is logged once');
});

void test('metrics render in the Prometheus text format', () => {
  const metrics = createMetrics();
  metrics.defineCounter('requests_total', 'Requests', ['route', 'status']);
  metrics.defineHistogram('latency_seconds', 'Latency', ['route'], [0.1, 1]);
  metrics.defineGauge('sections', 'Active sections');
  metrics.inc('requests_total', { route: '/api/v1/chat', status: 200 });
  metrics.inc('requests_total', { route: '/api/v1/chat', status: 200 });
  metrics.observe('latency_seconds', 0.05, { route: '/api/v1/chat' });
  metrics.observe('latency_seconds', 2, { route: '/api/v1/chat' });
  metrics.set('sections', 17);
  const text = metrics.render();
  assert.match(text, /# TYPE requests_total counter/);
  assert.match(text, /requests_total\{route="\/api\/v1\/chat",status="200"\} 2/);
  assert.match(text, /latency_seconds_bucket\{route="\/api\/v1\/chat",le="0.1"\} 1/);
  assert.match(text, /latency_seconds_bucket\{route="\/api\/v1\/chat",le="\+Inf"\} 2/);
  assert.match(text, /latency_seconds_sum\{route="\/api\/v1\/chat"\} 2.05/);
  assert.match(text, /sections 17/);
});

void test('an undeclared label is dropped and cardinality is bounded', () => {
  const metrics = createMetrics();
  metrics.defineCounter('chat_total', 'Chats', ['route']);
  metrics.inc('chat_total', { route: 'policy', employee: 'E102' });
  assert.match(metrics.render(), /chat_total\{route="policy"\} 1/);
  assert.doesNotMatch(metrics.render(), /employee=/);
  for (let index = 0; index < 500; index++) metrics.inc('chat_total', { route: `route-${index}` });
  assert.ok(metrics.seriesCount() <= 400, 'the series count is capped rather than unbounded');
});

void test('the route label is normalised so a path parameter cannot explode the cardinality', () => {
  assert.equal(normaliseRoute('/api/v1/actions/3f1c2d3e-1111-4222-8333-444455556666/confirm'), '/api/v1/actions/:id/confirm');
  assert.equal(normaliseRoute('/api/v1/chat'), '/api/v1/chat');
  assert.equal(normaliseRoute(''), '/');
});

// ---- the trace record ------------------------------------------------------
const reply = (overrides: Partial<Reply> = {}): Reply => ({
  route: 'policy',
  answer: 'You have 18 working days of annual leave.',
  citations: [{ id: 'hr-leave#annual-leave-entitlement', label: 'Annual and sick leave · Annual leave entitlement' }],
  redacted: false,
  engine: 'extractive',
  trace: {
    intent: 'hr_policy',
    confidence: 0.91,
    intentAction: 'route',
    workflow: { steps: ['normalize_input', 'attach_identity', 'classify_intent', 'policy_retrieval', 'validate_evidence', 'compose_answer'], retrievals: 1, corrections: 0, sufficient: true },
    retrieval: { method: 'vector+bm25+rrf+rerank(fuse)', documents: ['hr-leave'], abstained: false, topScore: 0.82 },
  },
  ...overrides,
});

void test('the trace carries every field the brief asks for, and no text', () => {
  const trace = buildRequestTrace({ requestId: 'r-1', employeeId: 'E102', role: 'employee', reply: reply(), latencyMs: 42.6 });
  assert.equal(trace.requestId, 'r-1');
  assert.equal(trace.intent, 'hr_policy');
  assert.equal(trace.confidence, 0.91);
  assert.deepEqual(trace.graphPath.slice(0, 3), ['normalize_input', 'attach_identity', 'classify_intent']);
  assert.equal(trace.retrieval?.method, 'vector+bm25+rrf+rerank(fuse)');
  assert.deepEqual(trace.retrieval?.documents, ['hr-leave']);
  assert.equal(trace.latencyMs, 43);
  assert.equal(trace.corrections, 0);
  assert.equal(trace.validation, 'passed');
  // Nothing in the row can hold the answer or the citation label.
  const row = toRow(trace);
  const serialised = JSON.stringify(row);
  assert.doesNotMatch(serialised, /18 working days/);
  assert.doesNotMatch(serialised, /Annual leave entitlement/);
});

void test('attribution names the stage that explains the symptom', () => {
  const clarify = buildRequestTrace({
    requestId: 'r-2', reply: reply({ route: 'clarify', answer: 'Which policy do you mean?', trace: { intent: 'payroll', confidence: 0.41, intentAction: 'clarify' } }),
    latencyMs: 5,
  });
  assert.equal(clarify.attribution, 'intent_classification');

  const empty = buildRequestTrace({
    requestId: 'r-3',
    reply: reply({ route: 'unanswerable', answer: 'I could not find that.', trace: { intent: 'hr_policy', retrieval: { method: 'hybrid', documents: [], abstained: true, candidates: { vector: 4, bm25: 2, fused: 5, reranked: 5 } } } }),
    latencyMs: 9,
  });
  assert.equal(empty.attribution, 'reranking', 'candidates were found and then filtered to none');

  const nothing = buildRequestTrace({
    requestId: 'r-4',
    reply: reply({ route: 'unanswerable', answer: 'I could not find that.', trace: { retrieval: { method: 'hybrid', documents: [], abstained: true, candidates: { vector: 0, bm25: 0, fused: 0, reranked: 0 } } } }),
    latencyMs: 9,
  });
  assert.equal(nothing.attribution, 'retrieval');

  const stale = buildRequestTrace({
    requestId: 'r-5', reply: reply({ route: 'unanswerable', answer: 'No current policy.' }), latencyMs: 4,
    hints: { staleCorpus: true },
  });
  assert.equal(stale.attribution, 'stale_indexing');

  const tool = buildRequestTrace({
    requestId: 'r-6', reply: reply({ route: 'unavailable', answer: 'Temporarily unavailable.' }), latencyMs: 4,
    tool: { name: 'get_my_leave_balance', outcome: 'failed' },
  });
  assert.equal(tool.attribution, 'tool_execution');

  const rules = buildRequestTrace({
    requestId: 'r-7', reply: reply({ route: 'rules', answer: 'The cap is ₹15,000.', engine: 'rules', trace: { workflow: { steps: ['rule_check'], retrievals: 0, corrections: 0 } } }),
    latencyMs: 3,
  });
  assert.equal(rules.attribution, 'business_rules');
});

void test('a refusal is recorded as a denied authorization with its reason', () => {
  const trace = buildRequestTrace({
    requestId: 'r-8',
    reply: reply({ route: 'privacy', answer: 'I can only show your own records.', citations: [] }),
    latencyMs: 2,
  });
  assert.equal(trace.authorization, 'denied');
  assert.equal(trace.failureReason, 'refused_private_data');
});

void test('span attributes are flat scalars', () => {
  const trace = buildRequestTrace({ requestId: 'r-9', employeeId: 'E102', role: 'employee', reply: reply(), latencyMs: 12 });
  const attributes = toAttributes(trace);
  for (const value of Object.values(attributes)) {
    assert.ok(['string', 'number', 'boolean'].includes(typeof value));
  }
  assert.equal(attributes['intent.label'], 'hr_policy');
  assert.equal(attributes['attribution.stage'], trace.attribution);
});

void test('a row round-trips through the database shape', () => {
  const trace = buildRequestTrace({ requestId: 'r-10', employeeId: 'E103', role: 'employee', reply: reply(), latencyMs: 30 });
  const restored = fromRow({ ...toRow(trace), ts: '2026-12-20T08:00:00.000Z' });
  assert.equal(restored.requestId, trace.requestId);
  assert.equal(restored.employeeId, 'E103');
  assert.equal(restored.retrieval?.method, trace.retrieval?.method);
  assert.equal(restored.attribution, trace.attribution);
});

void test('the memory trace store filters, reads back and purges', async () => {
  const store = new MemoryTraceStore(10);
  await store.record(buildRequestTrace({ requestId: 'a', employeeId: 'E102', role: 'employee', reply: reply(), latencyMs: 1 }));
  await store.record(buildRequestTrace({ requestId: 'b', employeeId: 'E103', role: 'employee', reply: reply({ route: 'blocked', answer: 'No.' }), latencyMs: 2 }));
  assert.equal(await store.count(), 2);
  assert.equal((await store.recent({ employeeId: 'E102' })).length, 1);
  assert.equal((await store.recent({ route: 'blocked' }))[0]?.requestId, 'b');
  assert.equal((await store.get('a'))?.requestId, 'a');
  assert.equal(await store.purge(1), 0, 'nothing is older than an hour');
  assert.equal(await store.purge(-1), 2, 'a cutoff in the future removes everything');
  assert.equal(store.kind, 'memory');
});

void test('attributeTruncation keeps a span from becoming a document', () => {
  const exporter = memoryExporter();
  const tracer = createTracer({ exporter });
  tracer.startSpan('workflow.chat', { 'retrieval.documents': 'x'.repeat(1000) }).end();
  const span = exporter.spans.find(item => item.name === 'workflow.chat');
  assert.ok((span?.attributes['retrieval.documents'] as string).length <= 243);
});

void test('attributeFailure is a pure reading of the trace', () => {
  const stage = attributeFailure({
    route: 'policy', intent: 'hr_policy', confidence: 0.9, graphPath: ['compose_answer'],
    retrieval: { method: 'hybrid', documents: ['hr-leave'], sections: [], scores: [], candidates: { vector: 1, bm25: 1, fused: 1, reranked: 1, authorized: 1 }, topScore: 0.9, abstained: false, cache: 'miss', durationMs: 10 },
    tool: null, validation: 'passed', issues: [], failureReason: null, engine: 'extractive',
  });
  assert.equal(stage.stage, 'none');
  assert.ok(stage.reasons.length > 0);
});
