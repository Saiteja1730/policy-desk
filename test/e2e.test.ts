import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from 'pg';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { questions } from './cases.js';
import type { Reply } from '../src/types.js';

const base = process.env.TEST_URL || `http://127.0.0.1:${process.env.PORT || '3000'}`;
const post = (body: unknown, more?: Record<string,string>) => fetch(`${base}/api/chat`, { method: 'POST',
  headers: { 'Content-Type': 'application/json', ...more }, body: JSON.stringify(body) });
for (const [i, scenario] of questions.entries()) void test(`README ${i + 1}: ${scenario.route}`, async () => {
  const res = await post({ question: scenario.question });
  assert.equal(res.status, 200);
  const result: Reply = await res.json();
  assert.equal(result.route, scenario.route, JSON.stringify(result));
  for (const matcher of scenario.answers) assert.match(result.answer, matcher);
  assert.equal(result.redacted, scenario.redacted ?? false);
  assert.doesNotMatch(JSON.stringify(result), /jordan@example\.test|\b11 working days\b/);
  if (!scenario.citation) { assert.equal(result.citations.length, 0); return; }
  assert.equal(result.citations[0]?.id, scenario.citation);
  if (scenario.route === 'policy') {
    const cite = result.citations[0]?.url;
    assert.ok(cite);
    const page = await fetch(base + cite);
    assert.equal(page.status, 200);
    assert.ok((await page.text()).includes(`id="${cite.split('#')[1]}"`));
  }
});
void test('API rejects identity overrides and cross-origin browser posts', async () => {
  assert.equal((await post({ question: 'What is my leave balance?', employeeId: 'E205' })).status, 400);
  assert.equal((await post({ question: 'What is my leave balance?' }, { Origin: 'https://invalid.example' })).status, 403);
});
void test('Postgres demo role cannot read the base table or write to the view', async () => {
  assert.ok(process.env.DATABASE_URL);
  const pg = new Client({ connectionString: process.env.DATABASE_URL });
  await pg.connect();
  try {
    const visible = await pg.query('SELECT employee_id FROM helpdesk.demo_self_leave');
    assert.deepEqual(visible.rows, [{ employee_id: 'E102' }]);
    await assert.rejects(pg.query('SELECT employee_id FROM helpdesk.employee_leave'), /permission denied/i);
    await assert.rejects(pg.query('UPDATE helpdesk.demo_self_leave SET annual_days_left = 100'), /read-only|permission denied/i);
  } finally { await pg.end(); }
});
void test('direct MCP calls accept the demo employee and reject a different employee', async () => {
  assert.ok(process.env.DATABASE_URL);
  const client = new McpClient({ name: 'integration-test', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL('../src/mcp-server.js', import.meta.url))], env: { DATABASE_URL: process.env.DATABASE_URL } });
  await client.connect(transport);
  try {
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['get_own_annual_leave']);
    const allowed = await client.callTool({ name: 'get_own_annual_leave', arguments: { employeeId: 'E102' } });
    assert.deepEqual(allowed.structuredContent, { annualDaysLeft: 7, asOf: '2026-12-15' });
    const denied = await client.callTool({ name: 'get_own_annual_leave', arguments: { employeeId: 'E205' } });
    assert.equal(denied.isError, true);
    assert.equal(denied.structuredContent, undefined);
  } finally { await client.close(); }
});
