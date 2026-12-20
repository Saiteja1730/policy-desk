const $ = selector => document.querySelector(selector);
const form = $('#form'), input = $('#question'), mic = $('#mic'), mode = $('#voice-mode');
const recognitionClass = window.SpeechRecognition || window.webkitSpeechRecognition;
const supportsTts = 'speechSynthesis' in window;
const hostedAvailable = Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
let busy = false, recording = null, recognition = null, displayed = null, player = null;
const routeLabels = {
  policy: 'Policy source', employee: 'Employee record', blocked: 'Blocked', privacy: 'Privacy refusal',
  out_of_scope: 'Outside HR / IT', unanswerable: 'No supporting policy', unavailable: 'Temporarily unavailable',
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
    // The server synthesizes only the graph's redacted answer; no arbitrary TTS endpoint.
    try { player = new Audio(`data:audio/mpeg;base64,${displayed.audio}`); await player.play(); return; } catch { /* Browser fallback. */ }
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
  $('#route').textContent = routeLabels[result.route] || 'Answer';
  $('#answer').textContent = result.answer;
  $('#transcript').hidden = !result.transcript;
  $('#transcript').textContent = result.transcript ? `Heard: ${result.transcript}` : '';
  $('#redacted').hidden = !result.redacted;
  const citations = $('#citations'); citations.replaceChildren();
  if (result.citations.length) {
    const list = document.createElement('ul'); list.className = 'sources'; list.setAttribute('aria-label','Sources');
    for (const cite of result.citations) {
      const item = document.createElement('li');
      const local = typeof cite.url === 'string' && /^\/policy\/[a-z-]+#[a-z0-9-]+$/.test(cite.url);
      const target = document.createElement(local ? 'a' : 'span');
      target.className = 'source'; target.textContent = cite.label;
      if (local) { target.href = cite.url; target.target = '_blank'; target.rel = 'noopener noreferrer'; }
      item.append(target); list.append(item);
    }
    citations.append(list);
  }
  $('#listen').hidden = !supportsTts && !result.audio;
  if (fromVoice && $('#auto-speak').checked) void play();
}
const csrfToken = () => document.cookie.split('; ').find(row => row.startsWith('sd_csrf='))?.slice('sd_csrf='.length) ?? '';
async function request(path, body, headers) {
  const res = await fetch(path, { method: 'POST', headers: { ...headers, 'x-csrf-token': csrfToken() }, body, signal: AbortSignal.timeout(55000) });
  // A missing or revoked session sends the user back to the sign-in page rather than
  // leaving a broken console behind.
  if (res.status === 401) { window.location.assign('/login.html'); throw Error('Your session ended. Sign in again.'); }
  const result = await res.json();
  if (!res.ok) throw Error(result.error || 'The request failed.');
  return result;
}
fetch('/api/auth/session', { headers: { accept: 'application/json' } })
  .then(res => res.ok ? res.json() : Promise.reject(res.status))
  .then(session => { $('#who').textContent = `${session.employee.fullName} · ${session.employee.role.replace('_', ' ')}`; })
  .catch(() => window.location.assign('/login.html'));
document.querySelector('#signout').addEventListener('click', async () => {
  try { await request('/api/auth/logout', undefined, {}); } finally { window.location.assign('/login.html'); }
});
async function ask(question, fromVoice) {
  if (busy || !question.trim()) return;
  stopAudio(); busyState(true); status('Checking the helpdesk…');
  try { show(await request('/api/chat', JSON.stringify({ question }), { 'Content-Type': 'application/json' }), fromVoice); status(''); }
  catch (error) { status(error.message || 'Could not reach the helpdesk.'); }
  finally { busyState(false); }
}
form.addEventListener('submit', event => { event.preventDefault(); const value = input.value; input.value = ''; void ask(value, false); });
for (const example of document.querySelectorAll('.example')) example.addEventListener('click', () => {
  if (busy || recording || recognition) return;
  input.value = example.dataset.question; input.focus();
});
$('#listen').addEventListener('click', () => void play());
function browserVoice() {
  if (recognition) { recognition.stop(); return; }
  if (!recognitionClass) { status('Speech recognition is not supported here. Use Chrome or configure hosted voice.'); return; }
  const rec = new recognitionClass(); recognition = rec;
  rec.lang = 'en-US'; rec.continuous = false; rec.interimResults = false; rec.maxAlternatives = 1;
  rec.onstart = () => { mic.textContent = 'Stop listening'; status('Listening. Ask one short question.'); };
  rec.onresult = event => { const text = event.results[0]?.[0]?.transcript; if (text) void ask(text, true); };
  rec.onerror = event => status(`Could not recognize speech (${event.error}). Check microphone permission or try hosted voice.`);
  rec.onend = () => { recognition = null; mic.textContent = 'Use microphone'; busyState(busy); if ($('#status').textContent.startsWith('Listening')) status('No speech was recognized. Try again.'); };
  try { stopAudio(); rec.start(); busyState(false); }
  catch { recognition = null; busyState(false); status('Microphone could not start. Check permissions.'); }
}
async function hostedVoice() {
  if (recording) { if (recording.state === 'recording') recording.stop(); return; }
  busyState(true);
  let stream;
  try {
    stopAudio(); stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const recorder = new MediaRecorder(stream); recording = recorder;
    const chunks = [];
    recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
    const timer = setTimeout(() => { if (recorder.state === 'recording') recorder.stop(); }, 20000);
    recorder.onstop = async () => {
      clearTimeout(timer); stream.getTracks().forEach(track => track.stop()); recording = null;
      busyState(true); mic.textContent = 'Use microphone'; status('Transcribing and checking the helpdesk…');
      try {
        const audio = new Blob(chunks, { type: recorder.mimeType.split(';')[0] });
        const data = new FormData(); data.append('audio', audio, 'recording');
        show(await request('/api/voice', data), true); status('');
      } catch (error) { status(error.message || 'Voice request failed.'); }
      finally { busyState(false); }
    };
    recorder.start(); mic.textContent = 'Stop and send'; status('Recording. Stop to send, or wait up to 20 seconds.'); busyState(false);
  } catch { stream?.getTracks().forEach(track => track.stop()); recording = null; busyState(false); status('Could not start your microphone. Check permissions or try browser speech.'); }
}
mic.addEventListener('click', () => { if (!busy) { if (mode.value === 'hosted') void hostedVoice(); else browserVoice(); } });
function describeVoice() {
  $('#voice-note').textContent = mode.value === 'hosted'
    ? 'Hosted STT sends raw audio to OpenAI before redaction. Use synthetic data only.'
    : 'Browser speech may use a network service. Use synthetic data only.';
  busyState(busy);
}
mode.addEventListener('change', describeVoice);
fetch('/api/status').then(res => res.json()).then(config => {
  if (config.voice === 'hosted' && hostedAvailable) {
    mode.add(new Option('Hosted OpenAI speech', 'hosted'));
    mode.value = 'hosted';
  }
  describeVoice();
}).catch(() => describeVoice());
describeVoice();
