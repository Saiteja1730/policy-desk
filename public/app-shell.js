// The shared shell for every page: navigation, the session, API calls and the small chart
// primitives. Plain modules, no build step, and no inline script or style anywhere, because
// the app serves `script-src 'self'; style-src 'self'` and anything else would be blocked.

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

/** Elements are built with DOM calls, so no user or server string is ever parsed as HTML. */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'html') throw Error('html is not allowed: build nodes instead');
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else node.setAttribute(key, String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

export const clear = (node) => { while (node.firstChild) node.removeChild(node.firstChild); return node; };

// ---- session and API ------------------------------------------------------
export class ApiError extends Error {
  constructor(status, body) {
    super(body?.error || `Request failed (${status})`);
    this.status = status;
    this.code = body?.code || 'error';
    this.requestId = body?.requestId;
    this.details = body?.details;
  }
}

const csrfToken = () => document.cookie.split('; ').find(row => row.startsWith('sd_csrf='))?.slice('sd_csrf='.length) ?? '';

/**
 * One fetch wrapper: CSRF header, JSON in and out, a timeout, and a session that has ended
 * sends the browser to the sign-in page instead of leaving a broken panel behind.
 */
export async function api(path, options = {}) {
  const headers = { accept: 'application/json', ...(options.headers || {}) };
  if (options.json !== undefined) headers['content-type'] = 'application/json';
  // The effective method decides, not the literal one: a call that passes a body but no
  // method is a POST, and a POST without the CSRF header is refused by the server.
  const method = options.method || (options.json !== undefined ? 'POST' : 'GET');
  if (method !== 'GET' && method !== 'HEAD') headers['x-csrf-token'] = csrfToken();
  const response = await fetch(path, {
    method,
    headers,
    body: options.json !== undefined ? JSON.stringify(options.json) : options.body,
    signal: AbortSignal.timeout(options.timeoutMs || 30000),
    credentials: 'same-origin',
  });
  if (response.status === 401) { window.location.assign('/login.html'); throw new ApiError(401, { error: 'Your session ended. Sign in again.' }); }
  const type = response.headers.get('content-type') || '';
  const body = type.includes('application/json') ? await response.json().catch(() => ({})) : {};
  if (!response.ok) throw new ApiError(response.status, body);
  return body;
}

export async function session() {
  try { return await api('/api/v1/auth/session'); }
  catch (error) { if (error.status !== 401) throw error; return null; }
}

export const PAGES = [
  { href: '/', label: 'Assistant', glyph: '◆', group: 'Work', roles: null },
  { href: '/dashboard.html', label: 'My workspace', glyph: '▤', group: 'Work', roles: null },
  { href: '/admin.html', label: 'Policy administration', glyph: '⚙', group: 'Administration', roles: ['hr_admin', 'it_admin'] },
  { href: '/evaluation.html', label: 'AI evaluation', glyph: '◔', group: 'Quality', roles: ['hr_admin', 'it_admin', 'auditor'] },
  { href: '/security.html', label: 'Security', glyph: '⛨', group: 'Quality', roles: ['hr_admin', 'it_admin', 'auditor'] },
  { href: '/traces.html', label: 'Agent traces', glyph: '≡', group: 'Quality', roles: ['hr_admin', 'it_admin', 'auditor'] },
];

const ROLE_LABEL = { employee: 'Employee', hr_admin: 'HR administrator', it_admin: 'IT administrator', auditor: 'Auditor' };

/**
 * Builds the sidebar and returns the session. A page a role cannot use is not offered in the
 * navigation at all; the API refuses it anyway, and the page shows a notice if it is opened
 * by URL.
 */
export async function boot(active) {
  const current = await session();
  if (!current) { window.location.assign('/login.html'); throw Error('signed out'); }
  const role = current.employee.role;

  const sidebar = $('#sidebar');
  if (sidebar) {
    clear(sidebar).append(
      el('a', { class: 'brand', href: '/' },
        el('span', { class: 'brand-mark', 'aria-hidden': 'true', text: 'S' }),
        el('span', {}, 'SecureDesk AI', el('small', { text: 'Policy assistant' }))),
      buildNav(role, active),
      el('div', { class: 'sidebar-foot' },
        el('div', { class: 'who' },
          el('strong', { text: current.employee.fullName }),
          el('span', { text: ROLE_LABEL[role] || role }),
          el('span', { class: 'tiny', text: `Employee ${current.employee.employeeId}` })),
        el('button', { class: 'secondary small', type: 'button', text: 'Sign out', onclick: signOut })),
    );
  }
  const who = $('#who');
  if (who) who.textContent = `${current.employee.fullName} · ${ROLE_LABEL[role] || role}`;
  return current;
}

function buildNav(role, active) {
  const nav = el('nav', { class: 'nav', 'aria-label': 'Sections' });
  let group = null;
  for (const page of PAGES) {
    if (page.roles && !page.roles.includes(role)) continue;
    if (page.group !== group) {
      group = page.group;
      nav.append(el('div', { class: 'nav-label', text: group }));
    }
    const link = el('a', { href: page.href },
      el('span', { class: 'glyph', 'aria-hidden': 'true', text: page.glyph }),
      el('span', { text: page.label }));
    if (page.href === active) link.setAttribute('aria-current', 'page');
    nav.append(link);
  }
  return nav;
}

async function signOut() {
  try { await api('/api/v1/auth/logout', { method: 'POST' }); } finally { window.location.assign('/login.html'); }
}

export const canUse = (current, roles) => !roles || roles.includes(current.employee.role);

/** Renders a "your role cannot see this" panel instead of a broken page. */
export function roleNotice(container, current, roles) {
  if (canUse(current, roles)) return false;
  clear(container).append(
    el('div', { class: 'notice warn' },
      el('strong', { text: 'This page is for HR and IT administrators. ' }),
      `You are signed in as ${ROLE_LABEL[current.employee.role] || current.employee.role}. `,
      'The API refuses these reads for your role as well, so nothing is shown rather than a partial view.'),
  );
  return true;
}

// ---- formatting -----------------------------------------------------------
export const pct = (value, digits = 1) => (typeof value === 'number' && Number.isFinite(value) ? `${(value * 100).toFixed(digits)}%` : '—');
export const ms = (value) => (typeof value === 'number' && Number.isFinite(value) ? (value >= 1000 ? `${(value / 1000).toFixed(1)} s` : `${Math.round(value)} ms`) : '—');
export const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('en-IN') : '—');
export const when = (iso) => {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
};
export const timeOnly = (iso) => {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
};

export function notice(kind, message) {
  return el('div', { class: `notice ${kind}`, text: message });
}

export function sampleFlag(text = 'Sample data') {
  return el('span', { class: 'sample-flag', title: 'Every policy, employee and record in this deployment is fictional.', text });
}

// ---- charts (inline SVG, no library) -------------------------------------
/**
 * A horizontal bar chart. `items` is `[{ label, value, cls }]`; `format` renders the value.
 * Values are drawn against the largest one, so a chart of small numbers still reads.
 */
export function barChart(items, options = {}) {
  const width = 640, rowHeight = 26, labelWidth = options.labelWidth ?? 190, gap = 6;
  const height = Math.max(rowHeight, items.length * (rowHeight + gap));
  const max = Math.max(0.0001, ...items.map(item => Math.abs(item.value)));
  const plot = width - labelWidth - 62;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'chart');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', options.label || 'Bar chart');
  const format = options.format || ((value) => String(value));
  items.forEach((item, index) => {
    const y = index * (rowHeight + gap);
    const barWidth = Math.max(1, (Math.abs(item.value) / max) * plot);
    const group = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    const label = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    label.setAttribute('x', '0'); label.setAttribute('y', String(y + 17));
    label.setAttribute('class', 'label'); label.textContent = item.label;
    const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    rect.setAttribute('x', String(labelWidth)); rect.setAttribute('y', String(y + 5));
    rect.setAttribute('width', String(barWidth)); rect.setAttribute('height', String(rowHeight - 10));
    rect.setAttribute('rx', '3');
    rect.setAttribute('class', `bar ${item.cls || ''}`.trim());
    const value = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    value.setAttribute('x', String(labelWidth + barWidth + 6)); value.setAttribute('y', String(y + 17));
    value.setAttribute('class', 'value'); value.textContent = format(item.value);
    group.append(label, rect, value);
    svg.append(group);
  });
  return svg;
}

/** A confusion matrix as a grid of shaded cells. `values[row][column]`. */
export function confusionMatrix(labels, values) {
  const max = Math.max(1, ...values.flat());
  const grid = el('div', { class: 'matrix' });
  grid.style.gridTemplateColumns = `minmax(92px, 1fr) repeat(${labels.length}, minmax(34px, 1fr))`;
  grid.append(el('div', { class: 'head', text: 'actual \\ predicted' }));
  for (const label of labels) grid.append(el('div', { class: 'head', text: label.slice(0, 10) }));
  labels.forEach((rowLabel, row) => {
    grid.append(el('div', { class: 'head', text: rowLabel.slice(0, 14) }));
    labels.forEach((_, column) => {
      const value = values[row]?.[column] ?? 0;
      const weight = value / max;
      const cell = el('div', { class: 'cell', text: String(value), title: `${rowLabel} → ${labels[column]}: ${value}` });
      cell.style.background = value ? `rgba(23, 73, 196, ${0.1 + weight * 0.75})` : '#f4f6fb';
      cell.style.color = weight > 0.55 ? '#fff' : 'var(--ink)';
      grid.append(cell);
    });
  });
  return grid;
}

/** A single-line meter, used where a table cell needs to show a proportion. */
export function meter(value, cls = '') {
  const track = el('div', { class: 'meter-track', 'aria-hidden': 'true' });
  const fill = el('div', { class: `meter-fill ${cls}`.trim() });
  fill.style.width = `${Math.max(0, Math.min(1, value)) * 100}%`;
  track.append(fill);
  return track;
}
