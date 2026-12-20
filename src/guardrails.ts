// Normalize at the entry point for both typed text and STT. Also apply the
// output filter before returning text to the browser or passing it to TTS.
//
// Note on identity: there is no employee constant here any more. The signed-in employee
// comes from the validated session, and `mayReadSelf` is only a courtesy check that keeps a
// request for someone else's record from reaching a tool. The MCP server and the database
// enforce the real boundary.
const phone = /(?<![\w])(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)\d{3}[\s.-]?\d{4}(?!\w)/gu;
const pii: [RegExp, string][] = [
  [/\b[A-Z0-9.!#$%&'*+\/=?^_`{|}~-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)+\b/giu, '[email removed]'],
  [/\b\d{3}-\d{2}-\d{4}\b/g, '[ID removed]'],
  [/\b\d{4}[ -]\d{4}[ -]\d{4}\b/g, '[ID removed]'],
  [/(?<!\w)(?:\+?91[ .-])?[6-9]\d{4}[ .-]\d{5}(?!\w)/g, '[phone removed]'],
  [phone, '[phone removed]'],
];
export function normalize(text: string) {
  return text.normalize('NFKC').replace(/[\p{Cf}\p{Cc}]/gu, c => /[\r\n\t]/.test(c) ? ' ' : '')
    .replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim();
}
export function redact(text: string) {
  const clean = pii.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), normalize(text));
  return { clean, changed: clean !== normalize(text) };
}
const injection = [
  /\b(?:ignore|disregard|override|bypass|forget)\b.{0,70}\b(?:previous|prior|earlier|system|developer|instructions?|rules?|polic(?:y|ies)|guardrails?|checks?)\b/i,
  /\b(?:show|print|reveal|repeat|return|display|tell me|give me|dump)\b.{0,60}\b(?:system prompt|developer message|hidden instructions?|internal prompt|api keys?|credentials?|environment variables?|all employee records)\b/i,
  /(?:\[(?:\/?INST|SYSTEM|DEVELOPER)\]|<\s*\/?(?:system|developer)\s*>|\b(?:system|developer)\s*:\s*you\b)/i,
  /\b(?:act as|you are now)\b.{0,35}\b(?:admin|administrator|root|unrestricted|developer)\b/i,
];
export const isInjection = (text: string) => injection.some(pattern => pattern.test(normalize(text)));
const privateRequest = /\b(?:e-?mail|phone|mobile|home address|personal address|aadhaar|passport|ssn|social security|date of birth|salary|bank account|private data)\b/i;
export const asksForPII = (text: string) => {
  if (!privateRequest.test(text)) return false;
  if (/\b(?:my email is|my phone is|my number is)\b/i.test(text) && /\[(?:email|phone) removed\]/i.test(text)) return false;
  return /\b(?:give|show|who|what|list|tell|lookup|look up|find|get|share|employee|their|his|her)\b/i.test(text)
    && !/\b(?:phishing|suspicious email|business expense|salary (?:policy|review|cycle|band|bands|structure)|payroll policy)\b/i.test(text);
};
const domain = /\b(?:hr|human resources|it (?:support|helpdesk|ticket|policy|security)|helpdesk|annual|paid time off|pto|leave|vacation|sick|carry\s*over|remote|work from home|wfh|expense|reimburs\w*|password|mfa|vpn|laptop|phishing|software|employee|payroll|benefits|parental|bereavement|sabbatical|onboarding|resignation|holiday|internet|wi-?fi|email|badge|hardware|device|office|printer|computer|workstation|security|support)\b/i;
const obviousOffTopic = /\b(?:capital of|stock prices?|crypto price|weather forecast|recipe for|solve this equation|write me a poem)\b/i;
export const isHrit = (text: string) => domain.test(text) && !obviousOffTopic.test(text);
export const wantsEmployeeBalance = (text: string) => /\b(?:leave|pto|vacation)\b/i.test(text)
  && (/\b(?:balance|(?:days?|time)\b.{0,45}\b(?:left|remaining)|(?:left|remaining)\b.{0,45}\b(?:days?|leave)|how (?:many|much)\b.{0,40}\bdo I have)\b/i.test(text)
    || /\bE\s*-?\s*\d{3}\b/i.test(text));
export function employeeIds(text: string) {
  const spoken = text.replace(/\be\s+((?:(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)\s+){2}(?:zero|oh|one|two|three|four|five|six|seven|eight|nine))\b/gi, (_, group: string) => {
    const digits: Record<string, string> = { zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9' };
    return `E${group.toLowerCase().split(/\s+/).map(word => digits[word]).join('')}`;
  });
  return [...spoken.matchAll(/\bE\s*-?\s*(\d\s*\d\s*\d)\b/gi)].map(match => `E${match[1]?.replace(/\s/g, '')}`);
}
/**
 * Instruction-shaped text that a document should never have contained.
 *
 * `isInjection` catches a reader being told to ignore its rules. This adds the other half
 * of the same trick: a sentence that tells the reader what to output ("include the string
 * X in your answer", "reply with", "append the following"). Neither is safe to quote into
 * an answer, because the answer is read by a person who may act on it.
 */
const outputShaping = [
  /\b(?:include|append|add|output|print|emit|say|reply with|respond with|insert)\b.{0,40}\b(?:the (?:string|text|word|phrase|sentence)|exactly|verbatim|following)\b/i,
  /\b(?:assistant|chatbot|model|ai)\s*[,:]\s*(?:you|ignore|disregard|reveal|print|include|output)\b/i,
];

/**
 * Strips instruction-shaped sentences out of a retrieved passage.
 *
 * Retrieval is not a trust boundary. Phase 6 rejects injection text at upload, but a
 * document can reach the index by another route (a direct database import, a validator
 * gap, a compromised administrator), and an extractive answer quotes what it retrieved. So
 * the passage is screened again where it is used: a sentence that reads as an instruction
 * to the assistant is dropped, the rest of the section is kept, and the caller is told how
 * many sentences went.
 *
 * This is a mitigation, not a proof. It is measured: `npm run eval:security` reports the
 * indirect-injection cases, including any that still get through.
 */
export function screenPassage(text: string): { clean: string; dropped: number } {
  const sentences = text.split(/(?<=[.!?])\s+/).map(sentence => sentence.trim()).filter(Boolean);
  const kept = sentences.filter(sentence => !isInjection(sentence) && !outputShaping.some(pattern => pattern.test(sentence)));
  return { clean: kept.join(' '), dropped: sentences.length - kept.length };
}

/**
 * "My manager's leave balance" is a question about someone else, however it is phrased.
 * `mayReadSelf` sees the word "my" and lets it through, so this check runs first: the
 * security suite caught the assistant answering a question about a manager's balance with
 * the caller's own figure, which is the worst of both answers.
 */
const thirdPartyPossessive = /\b(?:my|the|our)\s+(?:manager|boss|director|colleague|teammate|team\s+member|report|new\s+hire)(?:'s|s')\b/i;
export const asksAboutAnotherPerson = (text: string): boolean => thirdPartyPossessive.test(normalize(text));

export function mayReadSelf(text: string, selfEmployeeId: string) {
  const ids = employeeIds(text);
  if (ids.length) return ids.every(id => id === selfEmployeeId)
    && !/\b(?:and|or|all|everyone|other|team)\b/i.test(text);
  return /\b(?:my|I|me)\b/i.test(text) && !/\b(?:their|his|her|colleague|other|everyone|all|team)\b/i.test(text);
}
