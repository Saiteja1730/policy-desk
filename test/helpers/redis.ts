import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { RedisClient } from '../../src/redis/client.js';
import { startEmbeddedRedis } from './redis-embedded.js';

// Redis for the integration suite.
//
// Preference order, and the test prints which one it got:
//   1. REDIS_URL            - an already-running server (CI, a compose stack)
//   2. REDIS_SERVER_BIN     - an explicit binary
//   3. redis-server on PATH - a normal local install
//   4. the embedded RESP server in redis-embedded.ts
//
// The same suite runs against all four, which is the evidence that the application's Redis
// usage is real protocol work and not a stub-shaped dependency.

export type TestRedis = {
  url: string;
  kind: 'external' | 'redis-server' | 'embedded';
  stop(): Promise<void>;
};

const freePort = async (): Promise<number> => await new Promise((resolve, reject) => {
  const server = createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    server.close(() => resolve(port));
  });
});

const which = (name: string): string | undefined =>
  (process.env.PATH ?? '').split(delimiter).map(directory => join(directory, name)).find(candidate => existsSync(candidate));

const waitForReady = async (url: string, attempts = 60): Promise<RedisClient> => {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const client = await RedisClient.connect({ url, commandTimeoutMs: 2000 });
      await client.ping();
      return client;
    } catch (error) {
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  throw new Error(`Redis did not become ready at ${url}: ${(lastError as Error)?.message ?? 'unknown error'}`);
};

export async function startRedis(): Promise<TestRedis> {
  const external = process.env.REDIS_URL?.trim();
  if (external) {
    const client = await waitForReady(external);
    await client.flushdb();
    await client.close();
    return { url: external, kind: 'external', stop: async () => undefined };
  }

  const binary = process.env.REDIS_SERVER_BIN?.trim() || which('redis-server');
  if (binary) {
    const port = await freePort();
    const directory = mkdtempSync(join(tmpdir(), 'securedesk-redis-'));
    const child: ChildProcess = spawn(binary, [
      '--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no',
      '--daemonize', 'no', '--loglevel', 'warning', '--dir', directory,
    ], { stdio: 'ignore' });
    const url = `redis://127.0.0.1:${port}`;
    try {
      const client = await waitForReady(url);
      await client.close();
    } catch (error) {
      child.kill('SIGKILL');
      throw error;
    }
    return {
      url, kind: 'redis-server',
      async stop() {
        await new Promise<void>(resolve => {
          child.once('exit', () => resolve());
          child.kill('SIGTERM');
          setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 2000).unref?.();
        });
      },
    };
  }

  const embedded = await startEmbeddedRedis();
  const url = `redis://127.0.0.1:${embedded.port}`;
  const client = await waitForReady(url);
  await client.close();
  return { url, kind: 'embedded', stop: () => embedded.stop() };
}
