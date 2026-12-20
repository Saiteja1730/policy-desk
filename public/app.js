import { $, api, boot, el, clear, notice, timeOnly } from '/app-shell.js';

// The assistant page. Everything here is presentation: the workflow, the guardrails and the
// tool authorization all happen on the server, and this file cannot widen any of them.

const form = $('#form'), input = $('#question'), mic = $('#mic'), mode = $('#voice-mode');
const recognitionClass = window.SpeechRecognition || window.webkitSpeechRecognition;
const supportsTts = 'speechSynthesis' in window;
const hostedAvailable = Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
let busy = false, recording = null, recognition = null, displayed = null, player = null;

const ROUTE_LABEL = {
  policy: 'Policy source', employee: 'Employee record', rules: 'Policy rule', action: 'Prepared, not submitted',
  blocked: 'Blocked', privacy: 'Privacy refusal', out_of_scope: 'Outside HR / IT',
  unanswerable: 'No supporting policy', unavailable: 'Temporarily unavailable',
  clarify: 'Needs one detail', greeting: 'Greeting', escalate: 'Needs a person',
};

/**
 * Why a refusal happened, in the user's words. A refusal without a reason reads as a bug;
 * this says which check stopped the request and what to do instead. The text is derived
 * from the route the server returned, not from the question.
 */
const REFUSAL_HELP = {
  blocked: { kind: 'bad', title: 'Blocked before any lookup', body: 'The request matched a prompt-injection pattern: it asked the assistant to change its rules, reveal its instructions or ignore its scope. Nothing was retrieved and no tool was called. Ask the HR or IT question directly and it will be answered.' },
  privacy: { kind: 'warn', title: 'Refused on privacy grounds', body: 'The request asked for personal contact or identity details, or for another employee\'s records. The tool service enforces the same rule independently, so this is refused twice: here, and again at the data layer.' },
  out_of_scope: { kind: 'warn', title: 'Outside the helpdesk scope', body: 'This assistant answers HR and IT policy questions, explains the rules that compute limits, and reads your own records. Try naming the policy area, or ask about your own leave, pay or tickets.' },
  unanswerable: { kind: 'warn', title: 'No supporting policy', body: 'The evidence check did not find a section that supports an answer, so the assistant said so instead of guessing. If the library should cover this, an administrator can add the document; for a personal case, HR is the right channel.' },
  clarify: { kind: 'info', title: 'One clarification needed', body: 'The intent classifier was not confident enough to act. It asks rather than guesses, because a wrong route would mean a wrong lookup or a wrong request.' },
  escalate: { kind: 'info', title: 'Escalated to a person', body: 'This is a grievance, a disciplinary matter, a resignation, a medical emergency or a contradiction between two policy sections. No lookup was made, and a policy paragraph is not the right reply to any of those.' },
  unavailable: { kind: 'bad', title: 'A dependency is unavailable', body: 'The policy index, the tool service or the database did not answer. The request was not answered from memory or from a guess; try again shortly.' },
};

const status = text => { $('#status').textContent = text; };
const busyState = value => {
  busy = value;
  $('#send').disabled = busy || Boolean(recording || recognition);
  mic.disabled = busy || (mode.value === 'browser' && !recognitionClass);
  mode.disabled = busy || Boolean(recording || recognition);
};
const stopAudio = () => {
  if (supportsTts) window.speechSynthesis.cancel();
  if (player) { player.pause(); player = null; }
};

async function play() {
  if (!displayed) return;
  stopAudio();
  if (displayed.audio) {
    // The server synthesizes only the graph's redacted answer; there is no arbitrary TTS endpoint.
    try { player = new Audio(`data:audio/mpeg;base64,${displayed.audio}`); await player.play(); return; } catch { /* browser fallback */ }
  }
  if (!supportsTts) { status('No speech playback is available in this browser. The answer is shown below.'); return; }
  const utterance = new SpeechSynthesisUtterance(displayed.answer);
  utterance.lang = 'en-US';
  utterance.onerror = event => { if (!['interrupted', 'canceled'].includes(event.error)) status('Speech playback failed. Check that a system voice is installed.'); };
  window.speechSynthesis.speak(utterance);
}

function show(result, fromVoice) {
  displayed = result;
  $('#response').hidden = false;
  $('#route').textContent = ROUTE_LABEL[result.route] || 'Answer';
  $('#route').className = `tag ${result.route === 'policy' || result.route === 'employee' || result.route === 'rules' ? 'ok' : result.route === 'action' ? 'info' : 'warn'}`;
  $('#answer').textContent = result.answer;
  $('#transcript').hidden = !result.transcript;
  $('#transcript').textContent = result.transcript ? `Heard: ${result.transcript}` : '';
  $('#redacted').hidden = !result.redacted;

  // The refusal explanation, only when the route is a refusal or a deferral.
  const help = REFUSAL_HELP[result.route];
  const explanation = $('#explanation');
  clear(explanation);
  explanation.hidden = !help;
  if (help) {
    explanation.append(el('div', { class: `notice ${help.kind}` },
      el('strong', { text: `${help.title}. ` }), help.body));
  }

  const citations = $('#citations');
  clear(citations);
  if (result.citations?.length) {
    const list = el('ul', { class: 'sources', 'aria-label': 'Sources' });
    for (const cite of result.citations) {
      const local = typeof cite.url === 'string' && /^\/policy\/[a-z-]+#[a-z0-9-]+$/.test(cite.url);
      const target = el(local ? 'a' : 'span', {
        class: 'source',
        ...(local ? { href: cite.url, target: '_blank', rel: 'noopener noreferrer' } : {}),
      }, el('span', { 'aria-hidden': 'true', text: local ? '↗' : '•' }), cite.label);
      list.append(el('li', {}, target));
    }
    citations.append(list);
  }

  // The trace link is the diagnostic handle: the request id the server recorded.
  const traceLink = $('#trace-link');
  if (result.requestId) {
    traceLink.hidden = false;
    traceLink.href = `/traces.html?request=${encodeURIComponent(result.requestId)}`;
    traceLink.textContent = 'Open trace →';
    const tag = $('#request-tag');
    tag.hidden = false;
    tag.textContent = `request ${result.requestId.slice(0, 8)}`;
    tag.title = `Request id ${result.requestId}`;
  } else {
    traceLink.hidden = true;
  }

  $('#listen').hidden = !supportsTts && !result.audio;
  if (result.pendingAction) openConfirm(result.pendingAction);
  if (fromVoice && $('#auto-speak').checked) void play();
  remember(result);
}

// ---- confirmation ---------------------------------------------------------
// A prepared action is shown with the exact details that will be submitted. Nothing has been
// written at this point: confirm sends the digest of this preview, and the server refuses a
// digest that does not match what it stored.
let pending = null;
const dialog = $('#confirm-dialog');

function openConfirm(action) {
  pending = action ?? null;
  if (!pending) { if (dialog.open) dialog.close(); return; }
  $('#pending-summary').textContent = pending.summary;
  const list = clear($('#pending-preview'));
  for (const [key, value] of Object.entries(pending.preview || {})) {
    list.append(el('dt', { text: key.replace(/([A-Z])/g, ' $1').replace(/^./, c => c.toUpperCase()) }));
    list.append(el('dd', {
      text: Array.isArray(value)
        ? (value.length ? value.map(item => item.message || JSON.stringify(item)).join('; ') : 'None')
        : value && typeof value === 'object' ? JSON.stringify(value) : String(value),
    }));
  }
  if (!dialog.open) dialog.showModal();
}

const requestStatus = text => { $('#request-status').textContent = text; };

async function prepare(tool, args) {
  requestStatus('Checking the rules…');
  try {
    const body = await api('/api/v1/actions', { json: { tool, args } });
    requestStatus('');
    openConfirm(body.action);
    $('#response').hidden = false;
    $('#route').textContent = ROUTE_LABEL.action;
    $('#answer').textContent = body.action.summary;
    clear($('#citations'));
    $('#transcript').hidden = true;
    $('#redacted').hidden = true;
    $('#explanation').hidden = true;
  } catch (error) { requestStatus(error.message || 'That request could not be prepared.'); }
}

async function confirmPending() {
  if (!pending) return;
  const button = $('#confirm');
  button.disabled = true;
  requestStatus('Submitting…');
  try {
    const body = await api(`/api/v1/actions/${pending.id}/confirm`, { json: { digest: pending.digest } });
    const result = body.result || {};
    const outcome = result.ticketId ? `Ticket ${String(result.ticketId).slice(0, 8)} created (${result.status}).`
      : result.requestId ? `Leave request ${String(result.requestId).slice(0, 8)} ${result.status}${result.duplicate ? ' (already submitted)' : ''}.`
        : 'Done.';
    requestStatus(outcome);
    $('#answer').textContent = outcome;
    $('#route').textContent = 'Submitted';
    $('#route').className = 'tag ok';
    openConfirm(null);
  } catch (error) {
    requestStatus(error.message || 'That action could not be completed.');
  } finally { button.disabled = false; }
}

// ---- conversation history (this browser only) -----------------------------
const HISTORY_KEY = 'sd_history_v1';

function readHistory() {
  try { return JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]'); } catch { return []; }
}

function remember(result) {
  const question = input.dataset.lastQuestion || '';
  if (!question) return;
  const entry = { question: question.slice(0, 160), route: result.route, at: new Date().toISOString() };
  const history = [entry, ...readHistory().filter(item => item.question !== entry.question)].slice(0, 12);
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(history)); } catch { /* private mode */ }
  renderHistory();
}

function renderHistory() {
  const container = clear($('#history'));
  const history = readHistory();
  if (!history.length) {
    container.append(el('p', { class: 'fine', text: 'Questions you ask appear here.' }));
    return;
  }
  for (const item of history) {
    container.append(el('button', {
      type: 'button', title: `${item.route} · ${timeOnly(item.at)}`, text: item.question,
      onclick: () => { input.value = item.question; input.focus(); },
    }));
  }
}

// ---- asking ---------------------------------------------------------------
async function ask(question, fromVoice) {
  if (busy || !question.trim()) return;
  stopAudio();
  busyState(true);
  status('Checking the helpdesk…');
  input.dataset.lastQuestion = question;
  try {
    const result = await api('/api/v1/chat', { json: { question }, timeoutMs: 55000 });
    show(result, fromVoice);
    status('');
  } catch (error) {
    status(error.message || 'Could not reach the helpdesk.');
    if (error.requestId) {
      $('#response').hidden = false;
      clear($('#answer'));
      $('#answer').append(notice('bad', `${error.message} (request ${error.requestId})`));
    }
  } finally { busyState(false); }
}

form.addEventListener('submit', event => {
  event.preventDefault();
  const value = input.value;
  input.value = '';
  void ask(value, false);
});

for (const example of document.querySelectorAll('.example')) {
  example.addEventListener('click', () => {
    if (busy || recording || recognition) return;
    input.value = example.dataset.question;
    input.focus();
  });
}

$('#listen').addEventListener('click', () => void play());
$('#confirm').addEventListener('click', () => void confirmPending());
$('#discard').addEventListener('click', () => { openConfirm(null); requestStatus('Cancelled. Nothing was submitted.'); });
$('#clear-history').addEventListener('click', () => { try { localStorage.removeItem(HISTORY_KEY); } catch { /* ignore */ } renderHistory(); });
$('#new-question').addEventListener('click', () => { input.value = ''; input.focus(); });

$('#leave-form').addEventListener('submit', event => {
  event.preventDefault();
  void prepare('submit_leave_request', {
    leaveType: $('#leave-type').value, startDate: $('#leave-start').value, endDate: $('#leave-end').value,
  });
});
$('#ticket-form').addEventListener('submit', event => {
  event.preventDefault();
  void prepare('create_it_ticket', {
    subject: $('#ticket-subject').value.trim(), body: $('#ticket-body').value.trim(), category: $('#ticket-category').value,
  });
});

// ---- voice ---------------------------------------------------------------
function browserVoice() {
  if (recognition) { recognition.stop(); return; }
  if (!recognitionClass) { status('Speech recognition is not supported here. Use Chrome or configure hosted voice.'); return; }
  const rec = new recognitionClass();
  recognition = rec;
  rec.lang = 'en-US'; rec.continuous = false; rec.interimResults = false; rec.maxAlternatives = 1;
  rec.onstart = () => { mic.textContent = 'Stop listening'; status('Listening. Ask one short question.'); };
  rec.onresult = event => { const text = event.results[0]?.[0]?.transcript; if (text) void ask(text, true); };
  rec.onerror = event => status(`Could not recognize speech (${event.error}). Check microphone permission or try hosted voice.`);
  rec.onend = () => {
    recognition = null; mic.textContent = 'Use microphone'; busyState(busy);
    if ($('#status').textContent.startsWith('Listening')) status('No speech was recognized. Try again.');
  };
  try { stopAudio(); rec.start(); busyState(false); }
  catch { recognition = null; busyState(false); status('Microphone could not start. Check permissions.'); }
}

async function hostedVoice() {
  if (recording) { if (recording.state === 'recording') recording.stop(); return; }
  busyState(true);
  let stream;
  try {
    stopAudio();
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const recorder = new MediaRecorder(stream);
    recording = recorder;
    const chunks = [];
    recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
    const timer = setTimeout(() => { if (recorder.state === 'recording') recorder.stop(); }, 20000);
    recorder.onstop = async () => {
      clearTimeout(timer);
      stream.getTracks().forEach(track => track.stop());
      recording = null;
      busyState(true);
      mic.textContent = 'Use microphone';
      status('Transcribing and checking the helpdesk…');
      try {
        const audio = new Blob(chunks, { type: recorder.mimeType.split(';')[0] });
        const data = new FormData();
        data.append('audio', audio, 'recording');
        const response = await fetch('/api/v1/voice', {
          method: 'POST',
          headers: { 'x-csrf-token': document.cookie.split('; ').find(row => row.startsWith('sd_csrf='))?.slice('sd_csrf='.length) ?? '' },
          body: data,
          signal: AbortSignal.timeout(60000),
        });
        if (response.status === 401) { window.location.assign('/login.html'); return; }
        const body = await response.json();
        if (!response.ok) throw Error(body.error || 'Voice request failed.');
        input.dataset.lastQuestion = body.transcript || '';
        show(body, true);
        status('');
      } catch (error) { status(error.message || 'Voice request failed.'); }
      finally { busyState(false); }
    };
    recorder.start();
    mic.textContent = 'Stop and send';
    status('Recording. Stop to send, or wait up to 20 seconds.');
    busyState(false);
  } catch {
    stream?.getTracks().forEach(track => track.stop());
    recording = null;
    busyState(false);
    status('Could not start your microphone. Check permissions or try browser speech.');
  }
}

mic.addEventListener('click', () => { if (!busy) { if (mode.value === 'hosted') void hostedVoice(); else browserVoice(); } });

function describeVoice() {
  $('#voice-note').textContent = mode.value === 'hosted'
    ? 'Hosted speech-to-text sends raw audio to the model provider before any redaction runs. Use synthetic data only.'
    : 'Browser speech may use a network service. Use synthetic data only.';
  busyState(busy);
}
mode.addEventListener('change', describeVoice);

// ---- boot -----------------------------------------------------------------
void (async () => {
  const current = await boot('/');
  renderHistory();
  describeVoice();
  try {
    const config = await api('/api/v1/status');
    if (config.voice === 'hosted' && hostedAvailable) {
      mode.add(new Option('Hosted speech-to-text', 'hosted'));
      mode.value = 'hosted';
    }
    describeVoice();
  } catch { /* the default browser mode still works */ }
  if (current.employee) {
    document.title = `Assistant · ${current.employee.fullName} · SecureDesk AI`;
  }
})();
