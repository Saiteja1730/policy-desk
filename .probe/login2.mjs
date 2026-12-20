import { startDatabase } from '../dist/test/helpers/db.js';
import { startServer, testClient } from '../dist/test/helpers/app.js';
const db = await startDatabase();
const server = await startServer(db);
for (let i = 0; i < 6; i++) {
  const c = testClient(server.base);
  const res = await c.login(i === 0 ? 'rohan.mehta' : 'rohan.mehta', i === 1 ? 'wrong-pass' : 'SecureDesk#2026');
  console.log(i, res.status, (await res.text()).slice(0, 80));
}
await server.close(); await db.stop();
