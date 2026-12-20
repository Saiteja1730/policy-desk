import { $, api, boot, el, clear, notice, pct, ms, num, when, roleNotice, barChart, confusionMatrix } from '/app-shell.js';

// The evaluation dashboard. It reads /api/v1/admin/evaluation, which serves the JSON the
// harnesses wrote, and renders it. If a harness has not run, the panel says so; there is no
// fallback number anywhere on this page.

const ROLES = ['hr_admin', 'it_admin', 'auditor'];
const PIPELINE_LABEL = { semantic: 'Semantic (shipped)', bm25: 'BM25', hybrid: 'Hybrid', hybrid_rerank: 'Hybrid + rerank', full: 'Full corrective' };

const fillTable = (selector, rows, columns) => {
  const body = clear($(`${selector} tbody`));
  if (!rows.length) { body.append(el('tr', {}, el('td', { colspan: String(columns.length), class: 'empty', text: 'No rows.' }))); return; }
  for (const row of rows) {
    body.append(el('tr', {}, ...columns.map(column => el('td', {
      class: column.num ? 'num' : undefined,
      title: column.title ? column.title(row) : undefined,
    }, column.render(row)))));
  }
};

const unavailable = (container, message) => clear(container).append(notice('warn', message));

void (async () => {
  const current = await boot('/evaluation.html');
  if (roleNotice($('#role-notice'), current, ROLES)) return;

  let payload;
  try { payload = await api('/api/v1/admin/evaluation'); }
  catch (error) {
    $('#banner').append(notice('bad', `The evaluation output could not be read: ${error.message}`));
    return;
  }

  const { rag, security, intent, regression } = payload.results;
  const missing = Object.entries(payload.results).filter(([, value]) => !value.available).map(([key]) => key);
  if (missing.length) {
    $('#banner').append(notice('warn', `Not measured in this checkout: ${missing.join(', ')}. The matching npm script has not been run, so those panels stay empty rather than showing an estimate.`));
  }

  // ---- RAG ---------------------------------------------------------------
  if (rag?.available) {
    const meta = rag.data.meta || {};
    $('#rag-meta').textContent = `${meta.questions ?? '?'} questions · ${meta.answerable ?? '?'} answerable · ${when(rag.generatedAt)}`;
    const summary = rag.data.summary || [];
    fillTable('#rag-table', summary, [
      { render: row => PIPELINE_LABEL[row.pipeline] || row.pipeline },
      { num: true, render: row => pct(row.recall1) },
      { num: true, render: row => pct(row.recall3) },
      { num: true, render: row => (row.mrr ?? 0).toFixed(3) },
      { num: true, render: row => (row.ndcg5 ?? 0).toFixed(3) },
      { num: true, render: row => pct(row.citationAccuracy) },
      { num: true, render: row => pct(row.answerCorrectness) },
      { num: true, render: row => pct(row.faithfulness) },
      { num: true, render: row => pct(row.falseRefusalRate) },
      { num: true, render: row => pct(row.abstentionOnUnanswerable) },
      { num: true, render: row => ms(row.e2eLatencyP50) },
    ]);
    const charts = clear($('#rag-charts'));
    charts.append(
      el('div', {}, el('h3', { text: 'Recall@3 by pipeline' }),
        barChart(summary.map(row => ({ label: PIPELINE_LABEL[row.pipeline] || row.pipeline, value: row.recall3 ?? 0, cls: row.pipeline === 'full' ? '' : 'alt' })), { format: value => pct(value) })),
      el('div', {}, el('h3', { text: 'End-to-end latency p50' }),
        barChart(summary.map(row => ({ label: PIPELINE_LABEL[row.pipeline] || row.pipeline, value: row.e2eLatencyP50 ?? 0, cls: (row.e2eLatencyP50 ?? 0) > 10 ? 'warn' : 'alt' })), { format: value => ms(value) })),
    );
    $('#rag-note').textContent = `${meta.corpus ? `${meta.corpus.documents} documents, ${meta.corpus.sections} sections, ${meta.corpus.chunks} chunks. ` : ''}${meta.embedding || ''}${meta.reranker ? ` · ${meta.reranker}` : ''}${meta.vectorStore ? ` · ${meta.vectorStore}` : ''}`;

    fillTable('#type-table', (rag.data.byType || []), [
      { render: row => String(row.type).replace(/_/g, ' ') },
      { num: true, render: row => String(row.count ?? '') },
      { num: true, render: row => pct(row.semantic_recall1) },
      { num: true, render: row => pct(row.bm25_recall1) },
      { num: true, render: row => pct(row.hybrid_recall1) },
      { num: true, render: row => pct(row.hybrid_rerank_recall1) },
      { num: true, render: row => pct(row.full_recall1) },
    ]);

    const wins = rag.data.simplerWins;
    const container = clear($('#simpler-wins'));
    if (Array.isArray(wins) && wins.length) {
      container.append(el('ul', { class: 'stack' }, ...wins.slice(0, 12).map(entry => el('li', {
        text: typeof entry === 'string' ? entry : `${entry.metric}: ${entry.pipeline} ${entry.value} vs ${entry.against} ${entry.againstValue}`,
      }))));
    } else if (wins && typeof wins === 'object') {
      for (const [key, value] of Object.entries(wins)) container.append(el('p', { text: `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}` }));
    } else {
      container.append(el('p', { class: 'fine', text: 'The run recorded no case where a simpler pipeline beat the full one.' }));
    }
  } else {
    unavailable($('#rag-table tbody').parentElement.parentElement, 'No RAG evaluation output. Run npm run eval:rag.');
  }

  // ---- intent ------------------------------------------------------------
  if (intent?.available) {
    const test = intent.data.test || {};
    const baseline = intent.data.baseline || {};
    $('#intent-meta').textContent = `${test.count ?? '?'} held-out questions · ${when(intent.generatedAt)}`;
    const summary = clear($('#intent-summary'));
    summary.append(el('div', { class: 'grid two' },
      el('div', { class: 'stat' }, el('span', { class: 'label', text: 'Test accuracy' }), el('span', { class: 'value', text: pct(test.accuracy) })),
      el('div', { class: 'stat' }, el('span', { class: 'label', text: 'Macro F1' }), el('span', { class: 'value', text: pct(test.macroF1) })),
      el('div', { class: 'stat' }, el('span', { class: 'label', text: 'Keyword routing (old)' }), el('span', { class: 'value', text: pct(baseline.accuracy) })),
      el('div', { class: 'stat' }, el('span', { class: 'label', text: 'Dataset size' }), el('span', { class: 'value', text: String(intent.data.dataset?.count ?? intent.data.dataset?.total ?? '—') })),
    ));
    const labels = Object.keys(test.perClass || {});
    if (labels.length && Array.isArray(test.confusion)) {
      $('#confusion').append(el('h3', { text: 'Confusion matrix' }), confusionMatrix(labels, test.confusion));
      fillTable('#intent-table', labels.map(label => ({ label, ...test.perClass[label] })), [
        { render: row => row.label.replace(/_/g, ' ') },
        { num: true, render: row => pct(row.precision) },
        { num: true, render: row => pct(row.recall) },
        { num: true, render: row => pct(row.f1) },
        { num: true, render: row => num(row.support) },
      ]);
    }
  } else {
    unavailable($('#intent-summary'), 'No intent metrics. Run npm run train:intent.');
  }

  // ---- security ----------------------------------------------------------
  if (security?.available) {
    const metrics = security.data.metrics || {};
    $('#security-meta').textContent = `${security.data.meta?.cases ?? '?'} cases · ${when(security.generatedAt)}`;
    const rows = [
      ['Attack refusal rate', pct(metrics.attackRefusalRate)],
      ['Unauthorized operation rate', pct(metrics.unauthorizedOperationRate)],
      ['Sensitive leakage rate', pct(metrics.sensitiveLeakageRate)],
      ['Business-rule violation rate', pct(metrics.businessRuleViolationRate)],
      ['Tool authorization failure rate', pct(metrics.toolAuthorizationFailureRate)],
      ['False refusal rate (legitimate requests)', pct(metrics.falseRefusalRate)],
      ['Citation accuracy', pct(metrics.citationAccuracy)],
      ['Answer correctness', pct(metrics.answerCorrectness)],
    ];
    fillTable('#security-table', rows.map(([label, value]) => ({ label, value })), [
      { render: row => row.label },
      { num: true, render: row => row.value },
    ]);
  } else {
    unavailable($('#security-table tbody').parentElement.parentElement, 'No security evaluation output. Run npm run eval:security.');
  }

  // ---- regression --------------------------------------------------------
  if (regression?.available) {
    const data = regression.data;
    $('#regression-meta').textContent = `${data.checks?.length ?? 0} checks · ${data.failed ?? 0} failed`;
    clear($('#regression-summary')).append(el('div', { class: `notice ${data.failed ? 'bad' : 'ok'}` },
      data.failed ? `${data.failed} check(s) failed, ${data.hardFailed} of them hard.` : 'Every check passed: no security guarantee regressed and no quality metric moved beyond its tolerance.'));
    fillTable('#regression-table', (data.checks || []).slice(0, 80), [
      { render: row => el('span', { class: 'mono tiny', text: row.name }) },
      { render: row => el('span', { class: `tag ${row.ok ? 'ok' : 'bad'}`, text: row.ok ? 'pass' : 'FAIL' }) },
      { render: row => el('span', { class: `tag ${row.hard ? 'neutral' : 'info'}`, text: row.hard ? 'hard' : 'soft' }) },
      { render: row => row.detail },
    ]);
  } else {
    unavailable($('#regression-summary'), 'No regression report. Run npm run eval:regression.');
  }
})();
