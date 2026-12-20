import { connect, type Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';

// A small Redis client, written against the wire protocol rather than a library.
//
// Why hand-rolled: the application uses eight commands, and every one of them is part of
// RESP2, which has not changed in a decade. A 300-line client with no transitive
// dependencies is easier to audit than a dependency tree, and it lets the test suite start a
// real server, a stub, or nothing at all without a second implementation of the protocol.
//
// What it deliberately does not do: clustering, sentinel, RESP3 push types. A `rediss://`
// URL (a managed Redis such as Upstash) opens a TLS socket; everything above the socket is
// identical, so the protocol code below does not care which one it is.

export class RedisError extends Error {
  constructor(readonly reply: string, readonly command: string) {
    super(`${command} failed: ${reply}`);
    this.name = 'RedisError';
  }
}

export type RedisOptions = {
  url: string;
  /** Per-command deadline. A cache read that takes longer than this is a cache miss. */
  commandTimeoutMs?: number;
  connectTimeoutMs?: number;
};

type Waiter = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  command: string;
};

const CRLF = '\r\n';

export function encodeCommand(args: readonly (string | number)[]): Buffer {
  const parts: string[] = [`*${args.length}${CRLF}`];
  for (const arg of args) {
    const text = String(arg);
    parts.push(`$${Buffer.byteLength(text)}${CRLF}${text}${CRLF}`);
  }
  return Buffer.from(parts.join(''), 'utf8');
}

/** Parse one RESP2 reply. Returns undefined when the buffer does not hold a complete reply. */
export function parseReply(buffer: Buffer): { value: unknown; rest: Buffer } | undefined {
  if (!buffer.length) return undefined;
  const marker = String.fromCharCode(buffer[0]!);
  const lineEnd = buffer.indexOf(CRLF);
  if (lineEnd < 0) return undefined;
  const line = buffer.subarray(1, lineEnd).toString('utf8');
  const after = buffer.subarray(lineEnd + 2);
  switch (marker) {
    case '+': return { value: line, rest: after };
    case '-': return { value: { error: line }, rest: after };
    case ':': return { value: Number(line), rest: after };
    case '$': {
      const length = Number(line);
      if (length < 0) return { value: null, rest: after };
      if (after.length < length + 2) return undefined;
      return { value: after.subarray(0, length).toString('utf8'), rest: after.subarray(length + 2) };
    }
    case '*': {
      const count = Number(line);
      if (count < 0) return { value: null, rest: after };
      const items: unknown[] = [];
      let rest = after;
      for (let index = 0; index < count; index++) {
        const parsed = parseReply(rest);
        if (!parsed) return undefined;
        items.push(parsed.value);
        rest = parsed.rest;
      }
      return { value: items, rest };
    }
    default:
      throw new Error(`Unsupported Redis reply type ${JSON.stringify(marker)}`);
  }
}

export function parseRedisUrl(url: string): { host: string; port: number; username?: string; password?: string; db?: number; tls: boolean } {
  const parsed = new URL(url);
  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new Error(`Only redis:// and rediss:// URLs are supported, got ${parsed.protocol}`);
  }
  const db = parsed.pathname.replace(/^\//, '');
  return {
    host: parsed.hostname || '127.0.0.1',
    port: Number(parsed.port || 6379),
    username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    db: db ? Number(db) : undefined,
    tls: parsed.protocol === 'rediss:',
  };
}

/** One socket, plain or TLS. A managed Redis terminates TLS with a certificate for its own
 *  hostname, which is what `servername` is for. */
function openSocket(target: { host: string; port: number; tls: boolean }): Socket {
  return target.tls
    ? connectTls({ host: target.host, port: target.port, servername: target.host })
    : connect({ host: target.host, port: target.port });
}

export class RedisClient {
  private buffer: Buffer = Buffer.alloc(0);
  private waiters: Waiter[] = [];
  private closed = false;
  private readonly options: Required<RedisOptions>;

  private constructor(
    private readonly socket: Socket,
    options: RedisOptions,
    private readonly subscribers = new Map<string, (channel: string, message: string) => void>(),
    private readonly subscribed = false,
  ) {
    this.options = {
      url: options.url,
      commandTimeoutMs: options.commandTimeoutMs ?? 2000,
      connectTimeoutMs: options.connectTimeoutMs ?? 3000,
    };
  }

  static async connect(options: RedisOptions): Promise<RedisClient> {
    const target = parseRedisUrl(options.url);
    const socket = openSocket(target);
    socket.setNoDelay(true);
    const client = new RedisClient(socket, options);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Redis connect timed out after ${client.options.connectTimeoutMs}ms`)), client.options.connectTimeoutMs);
      socket.once('connect', () => { clearTimeout(timer); resolve(); });
      socket.once('error', error => { clearTimeout(timer); reject(error); });
    });
    socket.on('data', chunk => client.receive(chunk));
    socket.on('error', error => client.failAll(error));
    socket.on('close', () => { client.closed = true; client.failAll(new Error('Redis connection closed')); });
    if (target.password) {
      await client.command(target.username ? ['AUTH', target.username, target.password] : ['AUTH', target.password]);
    }
    if (target.db) await client.command(['SELECT', String(target.db)]);
    return client;
  }

  /** A second connection in subscribe mode: push messages are not replies to a command. */
  async subscriber(): Promise<RedisClient> {
    const target = parseRedisUrl(this.options.url);
    const socket = openSocket(target);
    socket.setNoDelay(true);
    const child = new RedisClient(socket, this.options, new Map(), true);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Redis subscriber connect timed out')), child.options.connectTimeoutMs);
      socket.once('connect', () => { clearTimeout(timer); resolve(); });
      socket.once('error', error => { clearTimeout(timer); reject(error); });
    });
    socket.on('data', chunk => child.receive(chunk));
    socket.on('error', error => child.failAll(error));
    socket.on('close', () => { child.closed = true; child.failAll(new Error('Redis subscriber closed')); });
    if (target.password) await child.command(target.username ? ['AUTH', target.username, target.password] : ['AUTH', target.password]);
    if (target.db) await child.command(['SELECT', String(target.db)]);
    return child;
  }

  private receive(chunk: Buffer): void {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    for (;;) {
      let parsed: { value: unknown; rest: Buffer } | undefined;
      try { parsed = parseReply(this.buffer); }
      catch (error) { this.failAll(error as Error); return; }
      if (!parsed) return;
      this.buffer = parsed.rest;
      this.deliver(parsed.value);
    }
  }

  private deliver(value: unknown): void {
    // Subscribe confirmations and published messages arrive unsolicited on the subscriber
    // connection. They are routed to the handler and never matched against a waiter.
    if (this.subscribed && Array.isArray(value)) {
      const [kind, channel, payload] = value as [string, string, string];
      if (kind === 'message' && channel) { this.subscribers.get(channel)?.(channel, String(payload)); return; }
      if (kind === 'subscribe' || kind === 'unsubscribe') {
        const waiter = this.waiters.shift();
        waiter && (clearTimeout(waiter.timer), waiter.resolve(value));
        return;
      }
    }
    const waiter = this.waiters.shift();
    if (!waiter) return;
    clearTimeout(waiter.timer);
    if (value && typeof value === 'object' && !Array.isArray(value) && 'error' in value) {
      waiter.reject(new RedisError(String((value as { error: string }).error), waiter.command));
      return;
    }
    waiter.resolve(value);
  }

  private failAll(error: Error): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) { clearTimeout(waiter.timer); waiter.reject(error); }
  }

  async command(args: readonly (string | number)[]): Promise<unknown> {
    if (this.closed) throw new Error('Redis connection is closed');
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter(waiter => waiter.timer !== timer);
        reject(new Error(`Redis command ${args[0]} timed out after ${this.options.commandTimeoutMs}ms`));
      }, this.options.commandTimeoutMs);
      this.waiters.push({ resolve, reject, timer, command: String(args[0]) });
      this.socket.write(encodeCommand(args));
    });
  }

  private async string(args: readonly (string | number)[]): Promise<string | null> {
    const value = await this.command(args);
    return value === null ? null : String(value);
  }

  private async number(args: readonly (string | number)[]): Promise<number> {
    return Number(await this.command(args));
  }

  async ping(): Promise<void> { await this.command(['PING']); }

  async get(key: string): Promise<string | null> { return await this.string(['GET', key]); }

  /** SET with optional expiry and NX. Returns false when NX refused the write. */
  async set(key: string, value: string, options: { exSeconds?: number; nx?: boolean } = {}): Promise<boolean> {
    const args: (string | number)[] = ['SET', key, value];
    if (options.exSeconds !== undefined) args.push('EX', Math.max(1, Math.round(options.exSeconds)));
    if (options.nx) args.push('NX');
    const reply = await this.command(args);
    return reply === 'OK';
  }

  async del(...keys: string[]): Promise<number> {
    if (!keys.length) return 0;
    return await this.number(['DEL', ...keys]);
  }

  async exists(key: string): Promise<number> { return await this.number(['EXISTS', key]); }

  async incr(key: string): Promise<number> { return await this.number(['INCR', key]); }

  async expire(key: string, seconds: number): Promise<boolean> { return Number(await this.command(['EXPIRE', key, Math.max(1, Math.round(seconds))])) === 1; }

  async ttl(key: string): Promise<number> { return await this.number(['TTL', key]); }

  async lpush(key: string, ...values: string[]): Promise<number> { return await this.number(['LPUSH', key, ...values]); }

  async llen(key: string): Promise<number> { return await this.number(['LLEN', key]); }

  async lrem(key: string, count: number, value: string): Promise<number> { return await this.number(['LREM', key, count, value]); }

  async lrange(key: string, start: number, stop: number): Promise<string[]> {
    const value = await this.command(['LRANGE', key, start, stop]);
    return Array.isArray(value) ? value.map(item => String(item)) : [];
  }

  async rpoplpush(source: string, destination: string): Promise<string | null> {
    return await this.string(['RPOPLPUSH', source, destination]);
  }

  /** Blocking pop with a server-side timeout. The client deadline is that timeout plus slack. */
  async brpoplpush(source: string, destination: string, timeoutSeconds: number): Promise<string | null> {
    const value = await this.command(['BRPOPLPUSH', source, destination, Math.max(1, Math.round(timeoutSeconds))]);
    return value === null ? null : String(value);
  }

  async zadd(key: string, score: number, member: string): Promise<number> { return await this.number(['ZADD', key, score, member]); }

  async zrem(key: string, ...members: string[]): Promise<number> { return await this.number(['ZREM', key, ...members]); }

  async zrangebyscore(key: string, min: number | string, max: number | string, limit?: number): Promise<string[]> {
    const args: (string | number)[] = ['ZRANGEBYSCORE', key, min, max];
    if (limit !== undefined) args.push('LIMIT', 0, limit);
    const value = await this.command(args);
    return Array.isArray(value) ? value.map(item => String(item)) : [];
  }

  async zcard(key: string): Promise<number> { return await this.number(['ZCARD', key]); }

  async sadd(key: string, ...members: string[]): Promise<number> { return await this.number(['SADD', key, ...members]); }

  async srem(key: string, ...members: string[]): Promise<number> { return await this.number(['SREM', key, ...members]); }

  async smembers(key: string): Promise<string[]> {
    const value = await this.command(['SMEMBERS', key]);
    return Array.isArray(value) ? value.map(item => String(item)) : [];
  }

  /** Full SCAN iteration. Bounded by the caller's pattern; used only for cache invalidation. */
  async scanAll(match: string, count = 500): Promise<string[]> {
    let cursor = '0';
    const keys: string[] = [];
    do {
      const reply = await this.command(['SCAN', cursor, 'MATCH', match, 'COUNT', count]);
      if (!Array.isArray(reply)) break;
      cursor = String(reply[0]);
      const batch = Array.isArray(reply[1]) ? reply[1].map(item => String(item)) : [];
      keys.push(...batch);
    } while (cursor !== '0');
    return keys;
  }

  async publish(channel: string, message: string): Promise<number> { return await this.number(['PUBLISH', channel, message]); }

  async subscribe(channels: readonly string[], handler: (channel: string, message: string) => void): Promise<void> {
    for (const channel of channels) this.subscribers.set(channel, handler);
    await this.command(['SUBSCRIBE', ...channels]);
  }

  async flushdb(): Promise<void> { await this.command(['FLUSHDB']); }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error('Redis client closed'));
    await new Promise<void>(resolve => { this.socket.once('close', () => resolve()); this.socket.end(); });
    this.socket.destroy();
  }
}
