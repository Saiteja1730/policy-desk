import { createHash } from 'node:crypto';

// The operation digest is what a user confirms.
//
// It is computed over the authenticated employee, the tool name and the arguments *after*
// schema validation and rule evaluation, with object keys sorted so the same operation
// always produces the same string. The confirmation token carries this digest, and the tool
// server recomputes it from the arguments it actually received. A write whose arguments
// changed between the preview and the execution cannot match, so the bytes the user saw are
// the bytes that run.

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
}

export function operationDigest(input: { employeeId: string; tool: string; args: unknown }): string {
  const material = ['sd-op-v1', input.tool, input.employeeId, canonicalJson(input.args)].join('\n');
  return createHash('sha256').update(material).digest('hex');
}
