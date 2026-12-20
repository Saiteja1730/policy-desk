import { $, api, boot, el, clear, notice, num, when } from '/app-shell.js';

// The employee dashboard. Every panel comes from /api/v1/me/overview, which reads each
// section through the MCP tool service under the signed-in employee's identity. A section
// that fails shows as unavailable rather than blanking the page.

const fill = (tableId, rows, columns) => {
  const body = clear($(`${tableId} tbody`));
  if (!rows.length) {
    body.append(el('tr', {}, el('td', { colspan: String(columns.length), class: 'empty', text: 'Nothing here yet.' })));
    return;
  }
  for (const row of rows) {
    // The rendered value is a child, not a `text` property: a cell may hold an element (a
    // link to the policy section), and `text` would stringify it to its href.
    body.append(el('tr', {}, ...columns.map(column => el('td', { class: column.num ? 'num' : undefined }, column.render(row)))));
  }
};

const stat = (label, value, sub, cls) => el('div', { class: 'panel stat' },
  el('span', { class: 'label', text: label }),
  el('span', { class: 'value', text: value }),
  sub ? el('span', { class: `sub ${cls || ''}`.trim(), text: sub }) : null);

void (async () => {
  const current = await boot('/dashboard.html');
  const name = current.employee.fullName.split(' ')[0];
  $('#greeting').textContent = `Good to see you, ${name}`;

  let overview;
  try { overview = await api('/api/v1/me/overview'); }
  catch (error) {
    $('.content').prepend(notice('bad', `The dashboard could not load: ${error.message}${error.requestId ? ` (request ${error.requestId})` : ''}`));
    return;
  }

  const leave = overview.leave.data;
  const tickets = overview.tickets.data || [];
  const requests = overview.history.data || [];
  const holidays = overview.holidays.data || [];
  const policies = overview.policies || [];
  const payslips = overview.payslips.data || [];

  const stats = clear($('#stats'));
  stats.append(
    stat('Annual leave left', leave ? `${leave.annualDaysLeft} days` : 'Unavailable',
      leave ? `of ${leave.annualEntitlement}, as of ${leave.asOf}` : 'The tool service did not answer',
      leave ? '' : 'muted'),
    stat('Open tickets', String(tickets.filter(ticket => ticket.status !== 'closed' && ticket.status !== 'resolved').length),
      `${tickets.length} total on your account`),
    stat('Leave requests', String(requests.length), 'submitted by you'),
    stat('Holidays', String(holidays.length), 'in the company calendar'),
  );

  $('#leave-count').textContent = `${requests.length}`;
  fill('#leave-table', requests, [
    { render: row => row.leaveType || row.leave_type || '—' },
    { render: row => row.startDate || row.start_date || '—' },
    { render: row => row.endDate || row.end_date || '—' },
    { render: row => row.status || '—' },
    { num: true, render: row => String(row.days ?? row.workingDays ?? '—') },
  ]);
  if (overview.history.error) $('#leave-note').textContent = 'Leave history is temporarily unavailable.';
  else if (!requests.length) $('#leave-note').textContent = 'No requests yet. Ask the assistant to prepare one, or use the form on the assistant page.';

  $('#ticket-count').textContent = `${tickets.length}`;
  fill('#ticket-table', tickets, [
    { render: row => row.subject || '—' },
    { render: row => row.category || '—' },
    { render: row => row.status || '—' },
    { render: row => (row.createdAt || row.created_at ? when(row.createdAt || row.created_at) : '—') },
  ]);
  if (overview.tickets.error) $('#ticket-note').textContent = 'Tickets are temporarily unavailable.';
  else if (!tickets.length) $('#ticket-note').textContent = 'No IT tickets on your account.';

  fill('#holiday-table', holidays, [
    { render: row => row.date || row.holidayDate || row.holiday_date || '—' },
    { render: row => row.name || '—' },
    { render: row => row.region || '—' },
  ]);

  $('#policy-count').textContent = `${policies.length}`;
  fill('#policy-table', policies, [
    { render: row => row.title },
    { render: row => el('a', { href: row.url, target: '_blank', rel: 'noopener noreferrer', text: row.heading || row.slug || 'Open section' }) },
    { render: row => row.version || '—' },
    { render: row => row.effectiveDate || '—' },
  ]);

  $('#payslip-count').textContent = `${payslips.length}`;
  fill('#payslip-table', payslips, [
    { render: row => row.period || row.month || '—' },
    { num: true, render: row => num(Number(row.grossInr ?? row.gross ?? 0)) },
    { num: true, render: row => num(Number(row.netInr ?? row.net ?? 0)) },
    { render: row => row.currency || 'INR' },
  ]);
})();
