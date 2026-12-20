import { startDatabase } from '../dist/test/helpers/db.js';
import { startServer } from '../dist/test/helpers/app.js';
try {
  const db = await startDatabase();
  console.log('db up', db.port);
  const server = await startServer(db);
  console.log('server up', server.base);
  const r = await fetch(server.base + '/healthz'); console.log('health', r.status, await r.text());
  await server.close(); await db.stop();
} catch (e) { console.error('BOOT FAILED:', e); process.exit(1); }
