import { loadConfig } from './config.js';
import { hashPassword, MIN_PASSWORD_LENGTH, passwordPolicyIssues } from './auth/passwords.js';
import { makePool } from './db/pool.js';

// Seeds the fictional demo accounts.
//
// There is deliberately no public self-registration: an HR/IT helpdesk for a company is not
// a site people sign themselves up to. Accounts are provisioned (here, by a script that an
// administrator runs; in production, by the identity provider or an HR admin screen).
//
// Passwords are documented in the README because every account, policy and record in this
// repository is fictional. They are demo credentials, not a template for production.

export const DEMO_PASSWORD = 'SecureDesk#2026';

export const DEMO_ACCOUNTS: { username: string; employeeId: string; role: string }[] = [
  { username: 'rohan.mehta', employeeId: 'E102', role: 'employee' },
  { username: 'amara.rao', employeeId: 'E101', role: 'employee' },
  { username: 'sneha.iyer', employeeId: 'E103', role: 'employee' },
  { username: 'ananya.gupta', employeeId: 'E105', role: 'hr_admin' },
  { username: 'vikram.nair', employeeId: 'E104', role: 'it_admin' },
  { username: 'meera.joshi', employeeId: 'E107', role: 'auditor' },
];

export async function seedCredentials(databaseUrl: string, password = DEMO_PASSWORD): Promise<number> {
  const issues = passwordPolicyIssues(password);
  if (issues.length) throw new Error(`Demo password does not satisfy policy: ${issues.join(', ')} (minimum ${MIN_PASSWORD_LENGTH} characters)`);
  const pool = makePool(databaseUrl, 2);
  try {
    let written = 0;
    for (const account of DEMO_ACCOUNTS) {
      const hash = await hashPassword(password);
      const result = await pool.query(
        `INSERT INTO auth.credential (employee_id, password_hash, algorithm, must_change)
         VALUES ($1, $2, 'scrypt', false)
         ON CONFLICT (employee_id) DO UPDATE SET password_hash = EXCLUDED.password_hash, failed_attempts = 0, locked_until = NULL
         RETURNING employee_id`,
        [account.employeeId, hash],
      );
      if (result.rowCount === 1) written++;
    }
    return written;
  } finally {
    await pool.end();
  }
}

const isMain = process.argv[1] && process.argv[1].endsWith('seed.js');
if (isMain) {
  const config = loadConfig();
  const written = await seedCredentials(config.database.auth);
  console.log(JSON.stringify({ level: 'info', event: 'seed_complete', credentials: written, accounts: DEMO_ACCOUNTS.map(a => `${a.username} (${a.role})`) }));
}
