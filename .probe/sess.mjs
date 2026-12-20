import { startDatabase } from '../dist/test/helpers/db.js';
import { startServer, testClient } from '../dist/test/helpers/app.js';
import { verifySessionToken } from '../dist/src/auth/jwt.js';
import { loadSession } from '../dist/src/auth/sessions.js';
const db = await startDatabase();
const server = await startServer(db);
const c = testClient(server.base);
const res = await c.login('rohan.mehta', 'SecureDesk#2026');
console.log('login', res.status);
const sid = c.cookies.get('sd_session');
console.log('cookie keys', [...c.cookies.keys()], 'sid len', sid?.length);
try { const claims = verifySessionToken(sid, server.config.sessionSecret); console.log('claims ok', claims.sub, claims.sid.length); 
  const row = await loadSession(server.pools.auth, claims.sid, 30);
  console.log('session row', row ? { id: row.employee_id, role: row.role, status: row.status } : null);
} catch (e) { console.log('verify/load failed:', e.message); }
const me = await c.request('/api/me');
console.log('me', me.status, (await me.text()).slice(0,120));
await server.close(); await db.stop();
