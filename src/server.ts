import express, { type ErrorRequestHandler } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { buildAgent, makeGenerator } from './graph.js';
import { corpus } from './policies.js';
import { qdrantSearch } from './search.js';
import { connectLeaveTool } from './mcp-client.js';
import { makeVoice, supportedAudio, type Voice } from './voice.js';
import { normalize, redact } from './guardrails.js';
import type { Reply, Section } from './types.js';

const app = express();
app.disable('x-powered-by');
app.use((req,res,next) => {
  res.set({ 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; media-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store', 'Permissions-Policy': 'microphone=(self)' });
  const host = req.get('host') ?? '';
  const origin = req.get('origin');
  if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(host)
    || (origin && origin !== `http://${host}` && origin !== `https://${host}`)) {
    res.status(403).json({ error: 'This demo accepts same-origin local requests only.' }); return;
  }
  next();
});
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c] ?? c);
function policyPage(list: Section[]) {
  const title = escapeHtml(list[0]?.title ?? 'Policy');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} | PolicyDesk</title><link rel="stylesheet" href="/style.css"></head><body><main class="shell source-page"><a class="back" href="/">← Back to helpdesk</a><p class="eyebrow">SOURCE DOCUMENT · SYNTHETIC</p><h1>${title}</h1>${list.map(section => `<section class="panel excerpt" id="${escapeHtml(section.slug)}"><h2>${escapeHtml(section.heading)}</h2><p>${escapeHtml(section.body).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')}</p></section>`).join('')}</main></body></html>`;
}

const { sections, collection } = await corpus();
const search = await qdrantSearch(process.env.QDRANT_URL || 'http://127.0.0.1:6333', collection, sections);
const db = process.env.DATABASE_URL;
if (!db) throw Error('DATABASE_URL is required');
const mcp = await connectLeaveTool(db);
const key = process.env.OPENAI_API_KEY?.trim();
const voice: Voice | undefined = key ? makeVoice(key) : undefined;
const answer = buildAgent({ search, lookup: mcp.lookup,
  generate: key && process.env.USE_OPENAI_GENERATION === 'true' ? makeGenerator(key, process.env.OPENAI_CHAT_MODEL || 'gpt-4.1-mini') : undefined });
const input = z.object({ question: z.string().max(500).transform(normalize).pipe(z.string().min(1)) }).strict();
const uploads = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 0, parts: 2 } });
let active = 0;
let hits = 0;
let resetAt = Date.now() + 60_000;
// This is a single-user localhost demo. A small global limit still prevents accidental spend bursts.
app.use('/api', (req,res,next) => {
  if (req.method !== 'POST') { next(); return; }
  if (Date.now() >= resetAt) { hits = 0; resetAt = Date.now() + 60_000; }
  if (hits >= 30 || active >= 3) { res.status(429).json({ error: 'Too many requests. Please retry shortly.' }); return; }
  active++; hits++;
  let released = false;
  const release = () => { if (!released) { released = true; active--; } };
  res.once('finish', release); res.once('close', release);
  next();
});
app.get('/api/status', (_req,res) => { res.json({ voice: voice ? 'hosted' : 'browser', demoEmployee: 'E102' }); });
app.post('/api/chat', express.json({ limit: '4kb' }), async (req,res) => {
  const parsed = input.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Send one nonblank question of at most 500 characters.' }); return; }
  res.json(await answer(parsed.data.question));
});
app.post('/api/voice', uploads.single('audio'), async (req,res) => {
  if (!voice) { res.status(503).json({ error: 'Hosted voice is not configured. Use browser voice instead.' }); return; }
  if (!req.file?.size || !supportedAudio(req.file.mimetype)) { res.status(400).json({ error: 'Send a supported microphone recording.' }); return; }
  let parsed;
  try { parsed = input.safeParse({ question: await voice.transcribe(req.file.buffer, req.file.mimetype) }); }
  catch { res.status(502).json({ error: 'Could not transcribe audio. Try again, switch to browser voice, or type your question.' }); return; }
  if (!parsed.success) { res.status(400).json({ error: 'No usable speech detected. Try a short English question.' }); return; }
  const result = await answer(parsed.data.question);
  let audio: string | undefined;
  try { audio = await voice.speak(result.answer); } catch { /* Browser can speak the same safe text. */ }
  const transcript = result.route === 'blocked' ? '[blocked input]' : redact(parsed.data.question).clean;
  res.json({ ...result, transcript, audio } satisfies Reply & { transcript: string; audio?: string });
});
app.get('/policy/:name', (req,res) => {
  const list = sections.filter(s => s.doc === req.params.name);
  if (!list.length) { res.sendStatus(404); return; }
  res.type('html').send(policyPage(list));
});
app.use(express.static('public', { etag: false, maxAge: 0 }));
const errors: ErrorRequestHandler = (error, _req,res,_next) => {
  if (res.headersSent) { res.end(); return; }
  const bad = error instanceof multer.MulterError || error?.status === 400 || error?.status === 413;
  res.status(bad ? 400 : 500).json({ error: bad ? 'Invalid request or recording too large.' : 'Helpdesk request failed.' });
};
app.use(errors);
const port = Number(process.env.PORT || 3000);
const server = app.listen(port, process.env.HOST || '127.0.0.1', () => console.log(`PolicyDesk is ready on port ${port}`));
server.requestTimeout = 45_000;
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
  server.close(() => { void mcp.close().finally(() => process.exit(0)); });
});
