import { $, api, boot, el, clear, notice, pct, ms, when, roleNotice } from '/app-shell.js';

// The trace viewer. It shows the observable execution - the stages, what each decided, and
// the span timings - never a model's private reasoning, because none is recorded and none is
// needed to answer "which stage produced this answer".

const ROLES = ['hr_admin', 'it_admin', 'auditor'];
const STAGE_LABEL = {
  none: 'No failing stage', intent_classification: 'Intent classification', retrieval: 'Retrieval',
  stale_indexing: 'Stale indexing', reranking: 'Reranking', tool_execution: 'Tool execution',
  business_rules: 'Business rules', generation: 'Generation', output_validation: 'Output validation',
};
const STAGE_HELP = {
  intent_classification: 'The request reached the wrong handler, or the classifier was not confident enough to route it.',
  retrieval: 'The right section was not retrieved at all, or the sufficiency check refused it.',
  stale_indexing: 'A document the question names has no current, active version in the corpus.',
  reranking: 'A candidate was found and then ranked below the cut by the cross-encoder.',
  tool_execution: 'The MCP tool failed or refused, so a record could not be read or written.',
  business_rules: 'The deterministic rule engine could not resolve the question for that date.',
  generation: 'Evidence was sufficient and the answer text came from the model path.',
  output_validation: 'The composed answer was rejected by the output validator.',
  none: 'Nothing failed on this request; the answer was composed from authorized evidence.',
};

const fillTable = (selector, rows, columns, emptyText = 'Nothing to show.') => {
  const body = clear($(`${selector} tbody`));
  if (!rows.length) { body.append(el('tr', {}, el('td', { colspan: String(columns.length), class: 'empty', text: emptyText }))); return; }
  for (const row of rows) body.append(el('tr', {}, ...columns.map(column => el('td', { class: column.num ? 'num' : undefined }, column.render(row)))));
};

function renderDetail(trace, spans) {
  $('#detail-panel').hidden = false;
  $('#detail-title').textContent = `Request ${trace.requestId}`;
  $('#detail-route').textContent = trace.route;

  const kv = clear($('#detail-kv'));
  const rows = [
    ['When', trace.ts ? when(trace.ts) : '—'],
    ['Employee', trace.employeeId ? `${trace.employeeId} (${trace.role})` : '—'],
    ['Route', trace.route],
    ['Intent', trace.intent ? `${trace.intent} (${trace.intentAction || 'route'}, ${trace.confidence !== null ? pct(trace.confidence) : 'no confidence'})` : 'not classified'],
    ['Retrieval', trace.retrieval ? `${trace.retrieval.method} · ${trace.retrieval.documents.length} document(s) · abstained ${trace.retrieval.abstained ? 'yes' : 'no'} · cache ${trace.retrieval.cache}` : 'not used'],
    ['Documents', trace.retrieval?.documents?.join(', ') || '—'],
    ['Tool', trace.tool ? `${trace.tool.name} (${trace.tool.outcome})` : 'none'],
    ['Authorization', trace.authorization],
    ['Validation', trace.validation],
    ['Engine', trace.engine || '—'],
    ['Corrections', String(trace.corrections)],
    ['Latency', ms(trace.latencyMs)],
    ['Failure reason', trace.failureReason || 'none'],
  ];
  for (const [term, value] of rows) kv.append(el('dt', { text: term }), el('dd', { text: value }));

  const attribution = clear($('#detail-attribution'));
  const stage = trace.attribution || 'none';
  // For a refused request the attribution is 'none' because no later stage failed; the reason
  // is what actually happened, so it leads and the generic sentence does not contradict it.
  const refusal = ['blocked', 'privacy', 'out_of_scope', 'clarify', 'escalate'].includes(trace.route);
  attribution.append(el('div', { class: `notice ${stage === 'none' ? (refusal ? 'warn' : 'ok') : 'warn'}` },
    el('strong', { text: refusal ? `${STAGE_LABEL[stage] || stage}: stopped before an answer. ` : `${STAGE_LABEL[stage] || stage}. ` }),
    refusal ? '' : (STAGE_HELP[stage] || '')));
  if (trace.attributionReasons?.length) {
    attribution.append(el('ul', { class: 'stack tiny' }, ...trace.attributionReasons.map(reason => el('li', { text: reason }))));
  }

  const timeline = clear($('#detail-timeline'));
  const steps = trace.graphPath?.length ? trace.graphPath : ['(no lifecycle steps recorded)'];
  steps.forEach((step, index) => {
    timeline.append(el('li', { class: index === steps.length - 1 && stage !== 'none' ? 'fail' : 'ok' },
      el('span', { class: 'marker', 'aria-hidden': 'true' }),
      el('div', {},
        el('div', { class: 'step-name', text: step }),
        el('div', { class: 'step-detail', text: describeStep(step, trace) }))));
  });

  fillTable('#detail-scores', (trace.retrieval?.scores || []), [
    { render: row => el('span', { class: 'mono tiny', text: row.id }) },
    { num: true, render: row => (row.fused ?? 0).toFixed(4) },
    { num: true, render: row => (row.rerank ?? 0).toFixed(4) },
  ], 'This request did not retrieve, or the scores were not recorded.');

  fillTable('#detail-spans', (spans || []), [
    { render: row => el('span', { class: 'mono tiny', text: row.name }) },
    { num: true, render: row => ms(row.durationMs) },
    { render: row => el('span', { class: `tag ${row.status === 'error' ? 'bad' : 'ok'}`, text: row.status }) },
    { render: row => el('span', { class: 'mono tiny', text: Object.entries(row.attributes || {}).map(([key, value]) => `${key}=${value}`).join(' · ') || '—' }) },
  ], 'No spans are held for this request in this process. The summary above is from the trace table, which survives a restart; spans do not.');
}

function describeStep(step, trace) {
  switch (step) {
    case 'normalize_input': return 'Input redacted and normalised before anything else ran.';
    case 'attach_identity': return 'Identity taken from the validated session, never from the request body.';
    case 'analyze_risk': return 'Injection and PII checks, plus the deterministic escalation topics.';
    case 'classify_intent': return trace.intent ? `Classifier chose ${trace.intent} at ${pct(trace.confidence)} confidence.` : 'Keyword or rule route, no classifier decision.';
    case 'policy_retrieval': return trace.retrieval ? `${trace.retrieval.method} returned ${trace.retrieval.documents.length} document(s).` : 'Retrieval ran.';
    case 'validate_evidence': return 'Coverage judge and structural checks decided whether the evidence is sufficient.';
    case 'correct_retrieval': return 'Query rewritten from the evidence found so far, then retrieved again.';
    case 'compose_answer': return trace.engine === 'model' ? 'Answer composed by the model, then validated against the evidence.' : 'Answer composed extractively from the cited section.';
    case 'validate_output': return `Output validation: ${trace.validation}.`;
    case 'format_citations': return 'Citations resolved to the sections actually retrieved.';
    case 'audit_log': return 'Trace and audit row written.';
    case 'personal_data': return trace.tool ? `${trace.tool.name} returned the caller's own record.` : 'Own-record lookup.';
    case 'rule_check': return 'Deterministic rule engine computed the answer.';
    case 'prepare_write': return 'A write was prepared, not executed; confirmation is a separate request.';
    case 'multi_step': return 'A multi-part question was answered part by part.';
    case 'escalate': return 'Escalated to a person without a lookup.';
    case 'insufficient_evidence': return 'The evidence was insufficient, so the answer says so.';
    default: return '';
  }
}

async function loadList() {
  const params = new URLSearchParams();
  if ($('#filter-route').value) params.set('route', $('#filter-route').value);
  if ($('#filter-attribution').value) params.set('attribution', $('#filter-attribution').value);
  params.set('limit', '50');
  try {
    const data = await api(`/api/v1/admin/traces?${params}`);
    $('#store-tag').textContent = `${data.count} trace(s) · ${data.store} store`;
    fillTable('#trace-table', data.traces, [
      { render: row => el('span', { class: 'nowrap tiny', text: when(row.ts) }) },
      { render: row => el('span', { class: 'mono tiny', text: String(row.requestId).slice(0, 8) }) },
      { render: row => el('span', { class: 'tag neutral', text: row.route }) },
      { render: row => row.intent || '—' },
      { num: true, render: row => (row.confidence !== null ? pct(row.confidence, 0) : '—') },
      { render: row => el('span', { class: 'tiny', text: row.retrieval ? row.retrieval.method : '—' }) },
      { num: true, render: row => String(row.retrieval?.documents?.length ?? 0) },
      { num: true, render: row => ms(row.latencyMs) },
      { render: row => (['blocked', 'privacy', 'out_of_scope', 'clarify', 'escalate'].includes(row.route)
        ? el('span', { class: 'tag warn', text: 'guardrail / routing' })
        : el('span', { class: `tag ${row.attribution === 'none' ? 'ok' : 'warn'}`, text: STAGE_LABEL[row.attribution] || row.attribution })) },
      { render: row => el('button', { class: 'secondary small', type: 'button', text: 'Open', onclick: () => void loadDetail(row.requestId) }) },
    ], 'No traces yet. Ask the assistant a question, then refresh.');
  } catch (error) {
    clear($('#banner')).append(notice('bad', `Traces could not be read: ${error.message}`));
  }
}

async function loadDetail(requestId) {
  try {
    const data = await api(`/api/v1/admin/traces/${encodeURIComponent(requestId)}`);
    renderDetail(data.trace, data.spans);
    history.replaceState(null, '', `/traces.html?request=${encodeURIComponent(requestId)}`);
    $('#detail-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (error) {
    clear($('#banner')).append(notice('bad', `That trace could not be read: ${error.message}`));
  }
}

$('#filters').addEventListener('submit', event => { event.preventDefault(); void loadList(); });
$('#refresh').addEventListener('click', () => void loadList());

void (async () => {
  const current = await boot('/traces.html');
  if (roleNotice($('#role-notice'), current, ROLES)) return;
  await loadList();
  const requested = new URLSearchParams(window.location.search).get('request');
  if (requested) await loadDetail(requested);
})();
