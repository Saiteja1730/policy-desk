import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

// The frontend, checked as files rather than by eye.
//
// Three things are asserted, and each one is a defect that has bitten this project or would
// be invisible until a browser refused it:
//   1. the page works under the CSP the server sends (`script-src 'self'; style-src 'self'`),
//      which forbids an inline script, an inline style attribute and an inline style block;
//   2. every asset a page references exists, so a rename cannot ship a broken page;
//   3. every element id a page's script reaches for exists in that page, so a typo cannot
//      ship a panel that silently never renders.

const PUBLIC = join(process.cwd(), 'public');
const PAGES = ['index.html', 'login.html', 'dashboard.html', 'admin.html', 'evaluation.html', 'security.html', 'traces.html'];

const read = async (file: string): Promise<string> => await readFile(join(PUBLIC, file), 'utf8');

void test('every page is present', async () => {
  const files = new Set(await readdir(PUBLIC));
  for (const page of PAGES) assert.ok(files.has(page), `${page} exists`);
  for (const asset of ['style.css', 'app-shell.js', 'app.js', 'dashboard.js', 'admin.js', 'evaluation.js', 'security.js', 'traces.js', 'login.js']) {
    assert.ok(files.has(asset), `${asset} exists`);
  }
});

void test('no page needs an inline script or style, which the CSP forbids', async () => {
  for (const page of PAGES) {
    const html = await read(page);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, `${page} has no inline script`);
    assert.doesNotMatch(html, /<style[\s>]/i, `${page} has no style block`);
    assert.doesNotMatch(html, /\sstyle\s*=/i, `${page} has no style attribute`);
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `${page} has no inline event handler`);
    assert.doesNotMatch(html, /javascript:/i, `${page} has no javascript: URL`);
  }
});

void test('every asset a page references exists', async () => {
  for (const page of PAGES) {
    const html = await read(page);
    for (const match of html.matchAll(/(?:src|href)="(\/[^"]*)"/g)) {
      const target = match[1] ?? '';
      if (target === '/' || target.startsWith('/policy') || target.endsWith('.html')) continue;
      await readFile(join(PUBLIC, target.replace(/^\//, '')), 'utf8');
    }
  }
});

void test('every id a page script reaches for exists in that page', async () => {
  const pairs: [string, string][] = [
    ['index.html', 'app.js'],
    ['dashboard.html', 'dashboard.js'],
    ['admin.html', 'admin.js'],
    ['evaluation.html', 'evaluation.js'],
    ['security.html', 'security.js'],
    ['traces.html', 'traces.js'],
    ['login.html', 'login.js'],
  ];
  for (const [page, script] of pairs) {
    const html = await read(page);
    const source = await read(script);
    const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]));
    for (const match of source.matchAll(/\$\$?\('#([A-Za-z0-9_-]+)'/g)) {
      const id = match[1] ?? '';
      assert.ok(ids.has(id), `${script} reaches for #${id}, which ${page} does not contain`);
    }
  }
});

void test('the shell offers each page to the role that may use it', async () => {
  const shell = await read('app-shell.js');
  for (const href of ['/', '/dashboard.html', '/admin.html', '/evaluation.html', '/security.html', '/traces.html']) {
    assert.match(shell, new RegExp(`href: '${href.replace(/[/.]/g, '\\$&')}'`), `${href} is in the navigation`);
  }
  // The assistant is for everyone; the admin page is not.
  assert.match(shell, /href: '\/admin\.html'[^}]*roles: \['hr_admin', 'it_admin'\]/);
});

void test('no page ships a placeholder or an unfinished marker', async () => {
  for (const page of PAGES) {
    const html = await read(page);
    assert.doesNotMatch(html, /\b(lorem ipsum|TODO|FIXME|coming soon)\b/i, `${page} has no placeholder`);
  }
  for (const script of ['app.js', 'dashboard.js', 'admin.js', 'evaluation.js', 'security.js', 'traces.js', 'app-shell.js']) {
    const source = await read(script);
    assert.doesNotMatch(source, /\b(TODO|FIXME)\b/, `${script} has no unfinished marker`);
  }
});

void test('sample data is labelled wherever it appears', async () => {
  for (const page of ['index.html', 'dashboard.html', 'admin.html', 'evaluation.html', 'security.html', 'traces.html']) {
    const html = await read(page);
    assert.match(html, /Fictional data|Fictional corpus/, `${page} labels its data as fictional`);
  }
});

void test('the evaluation dashboard has no hard-coded metric', async () => {
  const source = await read('evaluation.js');
  // Every number it shows must come from the payload. A literal like 92.6 would be an
  // invented result, so the file is not allowed to contain a decimal percentage.
  assert.doesNotMatch(source, /\b\d{1,3}\.\d%/, 'no literal percentage');
  assert.doesNotMatch(source, /0\.9\d{2,}/, 'no literal metric value');
  assert.match(source, /api\('\/api\/v1\/admin\/evaluation'\)/);
});
