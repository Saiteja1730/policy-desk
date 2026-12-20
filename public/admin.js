import { $, api, boot, el, clear, notice, when, roleNotice } from '/app-shell.js';

// Policy administration. Every action here is a real API call with the session's CSRF token;
// the server decides whether this role may touch this category, and the page only renders
// what the API returned.

const ADMIN_ROLES = ['hr_admin', 'it_admin'];
const status = (id, text) => { $(id).textContent = text; };

const card = (label, value, sub) => el('div', { class: 'panel stat' },
  el('span', { class: 'label', text: label }),
  el('span', { class: 'value', text: value }),
  el('span', { class: 'sub', text: sub }));

let current = null;

function renderWorkflow(data) {
  const list = clear($('#workflow-kv'));
  const status_ = data.status;
  if (!status_) {
    list.append(el('dt', { text: 'Status' }), el('dd', { text: 'The indexing pipeline is not configured in this process (Redis unavailable, or a read-only harness).' }));
    return;
  }
  const entries = [
    ['Corpus', `${status_.corpus.sections} sections · ${status_.corpus.chunks} chunks · ${status_.corpus.activeVersions} active versions`],
    ['Corpus epoch', String(status_.corpus.epoch)],
    ['Retrieval', `${status_.retrieval.method} · cache ${status_.retrieval.cache}`],
    ['Reranker', status_.retrieval.reranker],
    ['Embedding model', status_.models.embedding],
    ['Intent classifier', status_.models.intent],
    ['Coverage judge', status_.models.judge],
    ['Generator', status_.models.generator],
    ['Bounds', `maxRetrievals ${status_.bounds.maxRetrievals} · evidence budget ${status_.bounds.evidenceBudgetChars} chars · corrections ${status_.bounds.maxCorrections}`],
    ['Index worker', status_.indexWorker],
    ['Trace retention', `${data.traceRetentionHours} h · request timeout ${data.requestTimeoutMs} ms · rate limit ${data.rateLimitPerMinute}/min`],
    ['Version', data.version],
  ];
  for (const [term, value] of entries) list.append(el('dt', { text: term }), el('dd', { text: value }));
}

function renderStatus(data) {
  const cards = clear($('#status-cards'));
  const documents = data.documents || [];
  const counts = data.jobs?.counts || {};
  const depth = data.jobs?.depth || { pending: 0, processing: 0, delayed: 0, dead: 0 };
  cards.append(
    card('Documents', String(documents.length), `${documents.filter(document => document.activeVersionId).length} with an active version`),
    card('Corpus epoch', String(data.corpusEpoch), 'increments on every activation'),
    card('Queued jobs', String((depth.pending || 0) + (depth.delayed || 0)), `${depth.processing || 0} processing, ${depth.dead || 0} dead`),
    card('Succeeded', String(counts.succeeded || 0), `${counts.failed || 0} failed`),
  );

  $('#doc-count').textContent = `${documents.length}`;
  const body = clear($('#doc-table tbody'));
  if (!documents.length) {
    body.append(el('tr', {}, el('td', { colspan: '6', class: 'empty', text: 'No documents registered yet.' })));
  }
  for (const document of documents) {
    body.append(el('tr', {},
      el('td', {}, el('button', { class: 'ghost small', type: 'button', text: document.documentId, onclick: () => void loadVersions(document.documentId) })),
      el('td', { text: document.title || '—' }),
      el('td', {}, el('span', { class: 'tag neutral', text: document.accessLevel || 'internal' })),
      el('td', { text: document.activeVersion || '—' }),
      el('td', {}, document.retiredAt
        ? el('span', { class: 'tag bad', text: 'retired' })
        : document.activeVersionId ? el('span', { class: 'tag ok', text: 'active' }) : el('span', { class: 'tag warn', text: 'no active version' })),
      el('td', {}, el('button', { class: 'secondary small', type: 'button', text: 'Versions', onclick: () => void loadVersions(document.documentId) })),
    ));
  }

  const jobs = data.jobs?.recent || [];
  $('#job-count').textContent = `${jobs.length}`;
  const jobBody = clear($('#job-table tbody'));
  if (!jobs.length) jobBody.append(el('tr', {}, el('td', { colspan: '7', class: 'empty', text: 'No indexing jobs recorded.' })));
  for (const job of jobs) {
    jobBody.append(el('tr', {},
      el('td', { text: job.documentId }),
      el('td', { text: job.kind }),
      el('td', {}, el('span', { class: `tag ${job.status === 'succeeded' ? 'ok' : job.status === 'failed' ? 'bad' : 'warn'}`, text: job.status })),
      el('td', { class: 'num', text: `${job.attempts}/${job.maxAttempts}` }),
      el('td', { class: 'mono tiny', text: job.lastError ? String(job.lastError).slice(0, 90) : '—' }),
      el('td', { class: 'nowrap', text: when(job.updatedAt || job.createdAt) }),
      el('td', {}, job.status === 'failed'
        ? el('button', { class: 'secondary small', type: 'button', text: 'Retry', onclick: () => void retryJob(job.id) })
        : null),
    ));
  }
}

async function loadVersions(documentId) {
  $('#version-doc').textContent = documentId;
  const container = clear($('#versions'));
  container.append(el('p', { class: 'fine', text: 'Loading…' }));
  try {
    const detail = await api(`/api/v1/admin/policies/${encodeURIComponent(documentId)}`);
    clear(container);
    if (!detail.versions.length) { container.append(el('p', { class: 'empty', text: 'No versions for this document.' })); return; }
    const table = el('table', {},
      el('thead', {}, el('tr', {}, ...['Version', 'Effective', 'Status', 'Chunks', 'Actions'].map(label => el('th', { text: label })))),
    );
    const tbody = el('tbody');
    for (const version of detail.versions) {
      const activate = version.status === 'indexed'
        ? el('button', {
          class: 'primary small', type: 'button', text: 'Activate',
          onclick: () => void activateVersion(documentId, version.id, version.version),
        })
        : el('span', { class: 'fine', text: version.status === 'active' ? 'in force' : 'not activatable' });
      tbody.append(el('tr', {},
        el('td', { text: version.version }),
        el('td', { text: version.effectiveDate }),
        el('td', {}, el('span', { class: `tag ${version.status === 'active' ? 'ok' : version.status === 'failed' ? 'bad' : 'neutral'}`, text: version.status })),
        el('td', { class: 'num', text: String(version.chunkCount ?? version.chunks ?? '—') }),
        el('td', {}, activate),
      ));
    }
    table.append(tbody);
    container.append(el('div', { class: 'table-wrap' }, table));
    container.append(el('p', { class: 'fine', text: 'Only a version whose index is proven complete can be activated. Activating increments the corpus epoch and deletes cached answers from the previous epoch.' }));
  } catch (error) {
    clear(container).append(notice('bad', error.message));
  }
}

async function activateVersion(documentId, versionId, version) {
  status('#admin-status', `Activating ${documentId} ${version}…`);
  try {
    const result = await api(`/api/v1/admin/policies/${encodeURIComponent(documentId)}/versions/${versionId}/activate`, { method: 'POST' });
    status('#admin-status', result.alreadyActive
      ? `${documentId} ${version} was already active.`
      : `${documentId} ${version} is now active (epoch ${result.epoch}, ${result.cacheEntriesRemoved} cached answers dropped).`);
    await refresh();
    await loadVersions(documentId);
  } catch (error) { status('#admin-status', error.message); }
}

async function retryJob(jobId) {
  status('#admin-status', 'Requeueing the job…');
  try {
    await api(`/api/v1/admin/policies/jobs/${jobId}/retry`, { method: 'POST' });
    status('#admin-status', 'Job requeued.');
    await refresh();
  } catch (error) { status('#admin-status', error.message); }
}

async function refresh() {
  try {
    const [statusData, workflow] = await Promise.all([api('/api/v1/admin/policies'), api('/api/v1/admin/workflow')]);
    renderStatus(statusData);
    renderWorkflow(workflow);
  } catch (error) {
    $('#status-cards').replaceChildren(notice('bad', `Could not read the policy status: ${error.message}`));
  }
}

$('#refresh').addEventListener('click', () => void refresh());

$('#reindex').addEventListener('click', async () => {
  status('#admin-status', 'Queueing a reindex…');
  try {
    const result = await api('/api/v1/admin/reindex', { method: 'POST' });
    status('#admin-status', `${result.queued} version(s) queued, ${result.alreadyQueued} already queued at this epoch.`);
    await refresh();
  } catch (error) { status('#admin-status', error.message); }
});

$('#flush').addEventListener('click', async () => {
  status('#admin-status', 'Flushing…');
  try {
    const result = await api('/api/v1/admin/cache/flush', { method: 'POST' });
    status('#admin-status', `${result.removed} cache entr${result.removed === 1 ? 'y' : 'ies'} removed.`);
  } catch (error) { status('#admin-status', error.message); }
});

$('#upload-form').addEventListener('submit', async event => {
  event.preventDefault();
  const file = $('#up-file').files[0];
  if (!file) { status('#upload-status', 'Choose a Markdown or PDF file.'); return; }
  const form = new FormData();
  form.append('file', file);
  form.append('documentId', $('#up-doc').value.trim());
  form.append('title', $('#up-title').value.trim());
  form.append('version', $('#up-version').value.trim());
  form.append('effectiveDate', $('#up-effective').value);
  form.append('category', $('#up-category').value);
  form.append('accessLevel', $('#up-access').value);
  status('#upload-status', 'Uploading…');
  try {
    const response = await fetch('/api/v1/admin/policies/upload', {
      method: 'POST',
      headers: { 'x-csrf-token': document.cookie.split('; ').find(row => row.startsWith('sd_csrf='))?.slice('sd_csrf='.length) ?? '' },
      body: form,
      signal: AbortSignal.timeout(60000),
    });
    const body = await response.json().catch(() => ({}));
    if (response.status === 401) { window.location.assign('/login.html'); return; }
    if (!response.ok) {
      const reasons = Array.isArray(body.reasons) ? ` ${body.reasons.join(' ')}` : '';
      status('#upload-status', `${body.error || 'Upload failed.'}${reasons}`);
      return;
    }
    status('#upload-status', body.duplicate
      ? 'That content already exists as a version; nothing was queued.'
      : `Queued version ${body.version.version} (job ${String(body.job?.id || '').slice(0, 8)}). It is not active until you activate it.`);
    await refresh();
    await loadVersions(body.version.documentId);
  } catch (error) { status('#upload-status', error.message); }
});

void (async () => {
  current = await boot('/admin.html');
  if (roleNotice($('#role-notice'), current, ADMIN_ROLES)) {
    for (const button of document.querySelectorAll('button')) button.disabled = true;
    $('#status-cards').replaceChildren();
    return;
  }
  await refresh();
})();
