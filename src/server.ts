import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { closePools, makePools } from './db/pool.js';
import { corpus } from './policies.js';
import { qdrantSearch } from './search.js';
import { connectTools } from './mcp-client.js';
import { makeGenerator } from './graph.js';
import { makeVoice } from './voice.js';

// Process bootstrap. Everything that can fail is awaited before the port opens, so a
// half-configured instance never accepts a request.

const config = loadConfig();
for (const warning of config.warnings) {
  console.warn(JSON.stringify({ level: 'warn', event: 'config_warning', detail: warning }));
}
for (const name of config.ephemeralSecrets) {
  console.warn(JSON.stringify({ level: 'warn', event: 'ephemeral_secret', name, detail: 'generated for this process; sessions will not survive a restart' }));
}

const pools = makePools(config.database);

const { sections, collection } = await corpus();
const search = await qdrantSearch(config.qdrantUrl, collection, sections);

const tools = await connectTools({
  databaseReadUrl: config.database.read,
  // Write tools fail closed in the tool service if this is absent; the backend never writes
  // an employee record directly.
  databaseWriteUrl: config.database.write,
  assertionSecret: config.mcpAssertionSecret,
});

const apiKey = config.openai.apiKey;
const voice = apiKey ? makeVoice(apiKey) : undefined;
const generate = apiKey && config.openai.generation ? makeGenerator(apiKey, config.openai.chatModel) : undefined;

const app = createApp({
  config, pools, search, sections, tools, voice, generate,
  actions: { pools, tools, confirmationSecret: config.mcpAssertionSecret },
});

const server = app.listen(config.port, config.host, () => {
  console.log(JSON.stringify({ level: 'info', event: 'listening', port: config.port, host: config.host, policies: sections.length, collection }));
});
server.requestTimeout = 45_000;
server.headersTimeout = 50_000;

let closing = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    if (closing) return;
    closing = true;
    console.log(JSON.stringify({ level: 'info', event: 'shutdown', signal }));
    // Stop accepting work, then release the MCP child and every pool.
    server.close(() => {
      void tools.close()
        .catch(() => undefined)
        .finally(() => closePools(pools))
        .finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}
