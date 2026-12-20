import { createServer, type Server, type Socket } from 'node:net';

// A small RESP2 server for tests, used only when no real redis-server binary is available.
//
// It implements exactly the commands the application issues, with the semantics those
// commands have in Redis: lists are LPUSH/RPOPLPUSH, the delayed set is a sorted set, the
// cache is strings with an expiry, and PUBLISH fans out to subscribers. The suite runs
// against a real server when one exists (REDIS_URL or a redis-server binary), and the report
// says which. Keeping this here means the tests are still runnable on a machine with neither,
// without pretending a stub is Redis.

type Entry = { value: string; expiresAt?: number };

type State = {
  strings: Map<string, Entry>;
  lists: Map<string, string[]>;
  sets: Map<string, Set<string>>;
  zsets: Map<string, Map<string, number>>;
  channels: Map<string, Set<Socket>>;
  subscriptions: Map<Socket, Set<string>>;
};

const fresh = (): State => ({
  strings: new Map(), lists: new Map(), sets: new Map(), zsets: new Map(),
  channels: new Map(), subscriptions: new Map(),
});

const bulk = (value: string | null): Buffer =>
  value === null ? Buffer.from('$-1\r\n') : Buffer.concat([Buffer.from(`$${Buffer.byteLength(value)}\r\n`), Buffer.from(value), Buffer.from('\r\n')]);
const integer = (value: number): Buffer => Buffer.from(`:${value}\r\n`);
const simple = (value: string): Buffer => Buffer.from(`+${value}\r\n`);
const error = (value: string): Buffer => Buffer.from(`-${value}\r\n`);
const array = (values: (string | null)[]): Buffer =>
  Buffer.concat([Buffer.from(`*${values.length}\r\n`), ...values.map(value => bulk(value))]);
const nil = bulk(null);

function parse(buffer: Buffer): { args: string[]; rest: Buffer } | undefined {
  if (buffer.length < 1 || buffer[0] !== 0x2a) return undefined;
  const lineEnd = buffer.indexOf('\r\n');
  if (lineEnd < 0) return undefined;
  const count = Number(buffer.subarray(1, lineEnd).toString());
  let rest = buffer.subarray(lineEnd + 2);
  const args: string[] = [];
  for (let index = 0; index < count; index++) {
    if (rest.length < 1 || rest[0] !== 0x24) return undefined;
    const end = rest.indexOf('\r\n');
    if (end < 0) return undefined;
    const length = Number(rest.subarray(1, end).toString());
    if (rest.length < end + 2 + length + 2) return undefined;
    args.push(rest.subarray(end + 2, end + 2 + length).toString());
    rest = rest.subarray(end + 2 + length + 2);
  }
  return { args, rest };
}

const globToRegExp = (pattern: string): RegExp => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);

export type EmbeddedRedis = { port: number; stop(): Promise<void> };

export async function startEmbeddedRedis(): Promise<EmbeddedRedis> {
  const state = fresh();
  const sockets = new Set<Socket>();
  const alive = (entry: Entry | undefined): boolean => !!entry && (!entry.expiresAt || entry.expiresAt > Date.now());
  const read = (key: string): string | undefined => {
    const entry = state.strings.get(key);
    if (!entry) return undefined;
    if (!alive(entry)) { state.strings.delete(key); return undefined; }
    return entry.value;
  };
  const list = (key: string): string[] => state.lists.get(key) ?? [];
  const execute = (args: string[], socket: Socket): Buffer | Promise<Buffer> | undefined => {
    const command = (args[0] ?? '').toUpperCase();
    switch (command) {
      case 'PING': return simple('PONG');
      case 'SELECT': return simple('OK');
      case 'FLUSHDB': {
        state.strings.clear(); state.lists.clear(); state.sets.clear(); state.zsets.clear();
        return simple('OK');
      }
      case 'GET': return bulk(read(args[1] ?? '') ?? null);
      case 'SET': {
        const [, key = '', value = ''] = args;
        const nx = args.some(arg => arg.toUpperCase() === 'NX');
        const exIndex = args.findIndex(arg => ['EX', 'PX'].includes(arg.toUpperCase()));
        if (nx && read(key) !== undefined) return nil;
        const entry: Entry = { value };
        if (exIndex > 0) {
          const amount = Number(args[exIndex + 1] ?? 0);
          entry.expiresAt = Date.now() + (args[exIndex]!.toUpperCase() === 'PX' ? amount : amount * 1000);
        }
        state.strings.set(key, entry);
        return simple('OK');
      }
      case 'DEL': {
        let removed = 0;
        for (const key of args.slice(1)) {
          if (read(key) !== undefined) { state.strings.delete(key); removed++; }
          if (state.lists.delete(key)) removed++;
          if (state.sets.delete(key)) removed++;
          if (state.zsets.delete(key)) removed++;
        }
        return integer(removed);
      }
      case 'EXISTS': return integer(read(args[1] ?? '') !== undefined ? 1 : 0);
      case 'INCR': {
        const next = Number(read(args[1] ?? '') ?? '0') + 1;
        state.strings.set(args[1] ?? '', { value: String(next) });
        return integer(next);
      }
      case 'EXPIRE': {
        const key = args[1] ?? '';
        const seconds = Number(args[2] ?? 0);
        const entry = state.strings.get(key);
        if (!entry || !alive(entry)) return integer(0);
        entry.expiresAt = Date.now() + seconds * 1000;
        return integer(1);
      }
      case 'TTL': {
        const entry = state.strings.get(args[1] ?? '');
        if (!entry || !alive(entry)) return integer(-2);
        return integer(entry.expiresAt ? Math.ceil((entry.expiresAt - Date.now()) / 1000) : -1);
      }
      case 'LPUSH': {
        const key = args[1] ?? '';
        const values = args.slice(2);
        state.lists.set(key, [...values, ...list(key)]);
        return integer(list(key).length);
      }
      case 'RPOP': {
        const key = args[1] ?? '';
        const values = list(key);
        const value = values.pop();
        if (value === undefined) return nil;
        state.lists.set(key, values);
        return bulk(value);
      }
      case 'LLEN': return integer(list(args[1] ?? '').length);
      case 'LRANGE': {
        const values = list(args[1] ?? '');
        const normalise = (index: number): number => (index < 0 ? values.length + index : index);
        const from = Math.max(0, normalise(Number(args[2] ?? 0)));
        const to = Math.min(values.length - 1, normalise(Number(args[3] ?? -1)));
        return array(values.slice(from, to + 1));
      }
      case 'LREM': {
        const key = args[1] ?? '';
        const count = Number(args[2] ?? 0);
        const value = args[3] ?? '';
        let values = list(key);
        let removed = 0;
        if (count === 0) {
          const before = values.length;
          values = values.filter(item => item !== value);
          removed = before - values.length;
        } else {
          const indexes = values.map((item, index) => (item === value ? index : -1)).filter(index => index >= 0);
          const targets = (count > 0 ? indexes.slice(0, count) : indexes.slice(count)).reverse();
          for (const index of targets) { values.splice(index, 1); removed++; }
        }
        state.lists.set(key, values);
        return integer(removed);
      }
      case 'RPOPLPUSH': {
        const [source = '', destination = ''] = [args[1] ?? '', args[2] ?? ''];
        const from = list(source);
        const value = from.pop();
        if (value === undefined) return nil;
        state.lists.set(source, from);
        state.lists.set(destination, [value, ...list(destination)]);
        return bulk(value);
      }
      case 'BRPOPLPUSH': {
        const [source = '', destination = '', timeout = '0'] = [args[1] ?? '', args[2] ?? '', args[3] ?? '0'];
        const deadline = Date.now() + Number(timeout) * 1000;
        return new Promise<Buffer>(resolve => {
          const attempt = (): void => {
            const from = list(source);
            const value = from.pop();
            if (value !== undefined) {
              state.lists.set(source, from);
              state.lists.set(destination, [value, ...list(destination)]);
              resolve(bulk(value));
              return;
            }
            if (Date.now() >= deadline) { resolve(nil); return; }
            setTimeout(attempt, 20);
          };
          attempt();
        });
      }
      case 'ZADD': {
        const key = args[1] ?? '';
        const score = Number(args[2] ?? 0);
        const member = args[3] ?? '';
        const set = state.zsets.get(key) ?? new Map<string, number>();
        const added = set.has(member) ? 0 : 1;
        set.set(member, score);
        state.zsets.set(key, set);
        return integer(added);
      }
      case 'ZREM': {
        const set = state.zsets.get(args[1] ?? '') ?? new Map<string, number>();
        let removed = 0;
        for (const member of args.slice(2)) if (set.delete(member)) removed++;
        return integer(removed);
      }
      case 'ZCARD': return integer((state.zsets.get(args[1] ?? '') ?? new Map()).size);
      case 'ZRANGEBYSCORE': {
        const set = state.zsets.get(args[1] ?? '') ?? new Map<string, number>();
        const min = args[2] === '-inf' ? -Infinity : Number(args[2]);
        const max = args[3] === '+inf' ? Infinity : Number(args[3]);
        let members = [...set.entries()].filter(([, score]) => score >= min && score <= max)
          .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0])).map(([member]) => member);
        const limitIndex = args.findIndex(arg => arg.toUpperCase() === 'LIMIT');
        if (limitIndex > 0) {
          const offset = Number(args[limitIndex + 1] ?? 0);
          const count = Number(args[limitIndex + 2] ?? 0);
          members = members.slice(offset, count > 0 ? offset + count : undefined);
        }
        return array(members);
      }
      case 'SADD': {
        const key = args[1] ?? '';
        const set = state.sets.get(key) ?? new Set<string>();
        let added = 0;
        for (const member of args.slice(2)) if (!set.has(member)) { set.add(member); added++; }
        state.sets.set(key, set);
        return integer(added);
      }
      case 'SREM': {
        const set = state.sets.get(args[1] ?? '') ?? new Set<string>();
        let removed = 0;
        for (const member of args.slice(2)) if (set.delete(member)) removed++;
        return integer(removed);
      }
      case 'SMEMBERS': return array([...(state.sets.get(args[1] ?? '') ?? new Set<string>())]);
      case 'SCAN': {
        const matchIndex = args.findIndex(arg => arg.toUpperCase() === 'MATCH');
        const pattern = matchIndex > 0 ? globToRegExp(args[matchIndex + 1] ?? '*') : /^.*$/;
        const keys = [...state.strings.keys(), ...state.lists.keys(), ...state.sets.keys(), ...state.zsets.keys()]
          .filter(key => pattern.test(key));
        return Buffer.concat([Buffer.from('*2\r\n'), bulk('0'), array(keys)]);
      }
      case 'PUBLISH': {
        const channel = args[1] ?? '';
        const message = args[2] ?? '';
        let receivers = 0;
        for (const socketId of state.channels.get(channel) ?? []) {
          socketId.write(Buffer.concat([Buffer.from('*3\r\n'), bulk('message'), bulk(channel), bulk(message)]));
          receivers++;
        }
        return integer(receivers);
      }
      case 'SUBSCRIBE': {
        const channels = args.slice(1);
        const owned = state.subscriptions.get(socket) ?? new Set<string>();
        const replies: Buffer[] = [];
        for (const channel of channels) {
          owned.add(channel);
          const listeners = state.channels.get(channel) ?? new Set<Socket>();
          listeners.add(socket);
          state.channels.set(channel, listeners);
          replies.push(Buffer.concat([Buffer.from('*3\r\n'), bulk('subscribe'), bulk(channel), integer(owned.size)]));
        }
        state.subscriptions.set(socket, owned);
        socket.write(Buffer.concat(replies));
        return undefined;
      }
      case 'QUIT': socket.end(); return simple('OK');
      default: return error(`ERR unknown command '${command}'`);
    }
  };

  const server: Server = createServer(socket => {
    sockets.add(socket);
    let buffer: Buffer = Buffer.alloc(0);
    socket.on('data', chunk => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      for (;;) {
        const parsed = parse(buffer);
        if (!parsed) return;
        buffer = parsed.rest;
        try {
          const reply = execute(parsed.args, socket);
          if (reply instanceof Promise) void reply.then(value => socket.write(value));
          else if (reply) socket.write(reply);
        } catch (failure) {
          socket.write(error(`ERR ${(failure as Error).message}`));
        }
      }
    });
    socket.on('close', () => {
      sockets.delete(socket);
      for (const channel of state.subscriptions.get(socket) ?? []) state.channels.get(channel)?.delete(socket);
      state.subscriptions.delete(socket);
    });
    socket.on('error', () => undefined);
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    port,
    async stop() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
