import { z } from 'zod';
const formats: Record<string, string> = { 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'mp4', 'audio/wav': 'wav' };
export const supportedAudio = (mime: string) => formats[mime.split(';')[0] ?? ''] !== undefined;
export function makeVoice(apiKey: string) {
  const headers = { Authorization: `Bearer ${apiKey}` };
  const endpoint = 'https://api.openai.com/v1/audio';
  return {
    async transcribe(bytes: Buffer, mime: string) {
      const ext = formats[mime.split(';')[0] ?? ''];
      if (!ext) throw Error('Unsupported recording format');
      const form = new FormData();
      form.set('model', process.env.OPENAI_STT_MODEL || 'whisper-1');
      form.set('language', 'en');
      form.set('file', new Blob([Uint8Array.from(bytes)], { type: mime }), `utterance.${ext}`);
      const res = await fetch(`${endpoint}/transcriptions`, { method: 'POST', headers, body: form,
        redirect: 'error', signal: AbortSignal.timeout(18000) });
      if (!res.ok) throw Error('Speech recognition unavailable');
      return z.object({ text: z.string() }).parse(await res.json()).text;
    },
    async speak(text: string) {
      const res = await fetch(`${endpoint}/speech`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: process.env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts', voice: process.env.OPENAI_TTS_VOICE || 'alloy', input: text, response_format: 'mp3' }),
        redirect: 'error', signal: AbortSignal.timeout(18000) });
      if (!res.ok) throw Error('Speech synthesis unavailable');
      return Buffer.from(await res.arrayBuffer()).toString('base64');
    },
  };
}
export type Voice = ReturnType<typeof makeVoice>;
