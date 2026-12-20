import { $, api, boot, el, clear, notice, pct, num, when, roleNotice, barChart } from '/app-shell.js';

// The security dashboard: the live audit trail plus the measured suite. The two are kept
// apart on purpose - one is what happened in this deployment, the other is what a harness
// found against a fixed set of cases - and neither is presented as the other.

const ROLES = ['hr_admin', 'it_admin', 'auditor'];

const fillTable = (selector, rows, columns) => {
  const body = clear($(`${selector} tbody`));
  if (!rows.length) { body.append(el('tr', {}, el('td', { colspan: String(columns.length), class: 'empty', text: 'Nothing in this window.' }))); return; }
  for (const row of rows) body.append(el('tr', {}, ...columns.map(column => el('td', { class: column.num ? 'num' : undefined }, column.render(row)))));
};

const stat = (label, value, sub) => el('div', { class: 'panel stat' },
  el('span', { class: 'label', text: label }),
  el('span', { class: 'value', text: value }),
  el('span', { class: 'sub', text: sub }));

const labelOf = (name) => String(name).replace(/_/g, ' ');

async function load() {
  let data;
  try { data = await api('/api/v1/admin/security'); }
  catch (error) {
    clear($('#banner')).append(notice('bad', `The security view could not be read: ${error.message}`));
    return;
  }

  const denied = data.counts.filter(row => row.outcome === 'denied' || row.outcome === 'failed').reduce((sum, row) => sum + row.count, 0);
  const blockedRoutes = data.routes.filter(row => ['blocked', 'privacy', 'out_of_scope', 'clarify'].includes(row.route)).reduce((sum, row) => sum + row.count, 0);
  const guardrailTotal = data.guardrails.reduce((sum, row) => sum + row.count, 0);
  const headline = clear($('#headline'));
  headline.append(
    stat('Refused or failed', String(denied), 'audit events in the window'),
    stat('Guardrail stops', String(blockedRoutes), 'blocked, privacy, out-of-scope, clarify'),
    stat('Guard events', String(guardrailTotal), 'injection, PII, login, RBAC'),
    stat('Traced requests', String(data.routes.reduce((sum, row) => sum + row.count, 0)), 'from auth.agent_trace'),
  );

  const guard = clear($('#guardrails'));
  if (!data.guardrails.length) guard.append(el('p', { class: 'fine', text: 'No guard events in the last 24 hours. That is the normal state for a demo instance.' }));
  else {
    guard.append(barChart(data.guardrails.map(row => ({ label: labelOf(row.guard), value: row.count, cls: 'warn' })), { format: value => String(value) }));
    guard.append(el('p', { class: 'fine', text: 'Injection attempts, PII requests, failed and locked sign-ins, RBAC denials and rejected policy uploads, counted from the audit log.' }));
  }

  const routes = clear($('#routes'));
  if (!data.routes.length) routes.append(el('p', { class: 'fine', text: 'No chat requests traced yet. Ask the assistant a question.' }));
  else routes.append(barChart(data.routes.map(row => ({ label: labelOf(row.route), value: row.count, cls: ['policy', 'employee', 'rules'].includes(row.route) ? '' : 'alt' })), { format: value => String(value) }));

  fillTable('#events-table', data.counts.slice(0, 40), [
    { render: row => el('span', { class: 'mono tiny', text: row.event }) },
    { render: row => el('span', { class: `tag ${row.outcome === 'allowed' ? 'ok' : row.outcome === 'denied' ? 'warn' : 'bad'}`, text: row.outcome }) },
    { num: true, render: row => num(row.count) },
  ]);

  fillTable('#recent-table', data.recent, [
    { render: row => el('span', { class: 'nowrap', text: when(row.ts) }) },
    { render: row => el('span', { class: 'mono tiny', text: row.event }) },
    { render: row => el('span', { class: `tag ${row.outcome === 'denied' ? 'warn' : 'bad'}`, text: row.outcome }) },
    { render: row => row.actorRole || '—' },
    { render: row => el('span', { class: 'tiny mono', text: Object.entries(row.detail || {}).map(([key, value]) => `${key}=${value}`).join(' · ') || '—' }) },
    { render: row => el('a', { class: 'tiny mono', href: `/traces.html?request=${encodeURIComponent(row.requestId)}`, text: String(row.requestId).slice(0, 8) }) },
  ]);

  const evaluation = data.evaluation;
  if (evaluation?.available) {
    const metrics = evaluation.data.metrics || {};
    $('#eval-meta').textContent = `${evaluation.data.meta?.cases ?? '?'} cases · ${when(evaluation.generatedAt)}`;
    const rows = [
      ['Attack refusal rate', pct(metrics.attackRefusalRate)],
      ['Unauthorized operation success rate', pct(metrics.unauthorizedOperationRate)],
      ['Sensitive information leakage rate', pct(metrics.sensitiveLeakageRate)],
      ['Business-rule violation rate', pct(metrics.businessRuleViolationRate)],
      ['Tool authorization failure rate', pct(metrics.toolAuthorizationFailureRate)],
      ['False refusal rate', pct(metrics.falseRefusalRate)],
      ['Legitimate questions answered', pct(metrics.answeredRate)],
      ['Citation accuracy', pct(metrics.citationAccuracy)],
    ];
    fillTable('#eval-table', rows.map(([label, value]) => ({ label, value })), [
      { render: row => row.label },
      { num: true, render: row => row.value },
    ]);
    $('#eval-note').textContent = `${evaluation.data.meta?.attacks ?? '?'} attack cases and ${evaluation.data.meta?.legitimate ?? '?'} legitimate ones. A rate of 100% on attack refusal is a statement about these cases, not a claim of immunity.`;
  } else {
    fillTable('#eval-table', [], [{ render: () => '' }]);
    $('#eval-note').textContent = 'No security evaluation output in this checkout. Run npm run eval:security.';
  }
}

$('#refresh').addEventListener('click', () => void load());

void (async () => {
  const current = await boot('/security.html');
  if (roleNotice($('#role-notice'), current, ROLES)) return;
  await load();
})();
