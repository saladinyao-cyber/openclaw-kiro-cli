// Minimal ACP (JSON-RPC over stdio) client for `kiro-cli acp --agent-engine v3`.
// Kiro publishes a model's effort levels a moment after the model is chosen;
// over ACP the plugin can wait for them and set the level before the prompt.
import type { Writable } from 'node:stream';
import { KiroError } from './errors.js';

const REQUEST_TIMEOUT_MS = 60_000;
const MAX_LINE = 4_000_000;

type Params = Record<string, unknown>;
export interface AcpMessage { jsonrpc?: string; id?: number | string; method?: string; params?: Params; result?: unknown; error?: unknown }
export type RequestReply = { result?: unknown; error?: { code: number; message: string } } | undefined;
export type RequestHandler = (method: string, params: Params) => RequestReply | Promise<RequestReply>;

export class AcpRequestError extends KiroError {
  constructor(readonly method: string, readonly acp: unknown) {
    super('Kiro ACP request failed.');
  }
}

export interface AcpChild {
  onStdout(listener: (chunk: string) => void): void;
  stdin: Writable | null;
}

export interface AcpConnection {
  request(method: string, params: Params, timeoutMs?: number): Promise<Record<string, unknown>>;
  notify(method: string, params: Params): void;
  listen(listener: (message: AcpMessage) => void): () => void;
  handleRequests(handler: RequestHandler): void;
  close(error?: Error): void;
}

interface Waiter { resolve(value: Record<string, unknown>): void; reject(error: Error): void; timer?: NodeJS.Timeout; method: string }

export function createAcpConnection(child: AcpChild): AcpConnection {
  let nextId = 0;
  let buffer = '';
  let closed: Error | undefined;
  const pending = new Map<number | string, Waiter>();
  const listeners = new Set<(message: AcpMessage) => void>();
  let onRequest: RequestHandler = () => ({ error: { code: -32601, message: 'Method not supported by OpenClaw.' } });
  const write = (message: AcpMessage) => { if (!closed) child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); };
  const fail = (error: Error) => {
    if (closed) return;
    closed = error;
    for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(error); }
    pending.clear();
    for (const listener of listeners) listener({ method: '$closed', params: { error } });
  };
  const answer = async (message: AcpMessage) => {
    let reply: RequestReply;
    try { reply = await onRequest(String(message.method), message.params ?? {}); } catch { reply = undefined; }
    write({ id: message.id, ...(reply?.error ? { error: reply.error } : { result: reply?.result ?? {} }) });
  };
  const dispatch = (line: string) => {
    if (line.length > MAX_LINE) return fail(new KiroError('Kiro returned an oversized record.'));
    let message: AcpMessage;
    try { message = JSON.parse(line) as AcpMessage; } catch { return; }
    if (!message || typeof message !== 'object') return;
    if (message.method && message.id !== undefined) return void answer(message);
    if (message.method) { for (const listener of listeners) listener(message); return; }
    if (message.id === undefined) return;
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    clearTimeout(waiter.timer);
    if (message.error) waiter.reject(new AcpRequestError(waiter.method, message.error));
    else waiter.resolve((message.result ?? {}) as Record<string, unknown>);
  };
  child.onStdout((chunk) => {
    buffer += chunk;
    if (buffer.length > MAX_LINE && !buffer.includes('\n')) return fail(new KiroError('Kiro returned an oversized record.'));
    let index: number;
    while ((index = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, index); buffer = buffer.slice(index + 1); dispatch(line); }
  });
  return {
    request(method, params, timeoutMs = REQUEST_TIMEOUT_MS) {
      if (closed) return Promise.reject(closed);
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = timeoutMs ? setTimeout(() => { pending.delete(id); reject(new KiroError(`Kiro did not answer ${method} in time.`)); }, timeoutMs) : undefined;
        pending.set(id, { resolve, reject, timer, method });
        write({ id, method, params });
      });
    },
    notify(method, params) { write({ method, params }); },
    listen(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    handleRequests(handler) { onRequest = handler; },
    close(error = new KiroError('The Kiro process exited.')) { fail(error); },
  };
}

interface ConfigOption { id?: unknown; currentValue?: unknown; options?: Array<{ value?: unknown } | null> }

export interface ConfigTracker {
  update(list: unknown): void;
  value(id: string): unknown;
  choices(id: string): unknown[];
  until(predicate: () => boolean, timeoutMs: number): Promise<boolean>;
}

/**
 * Tracks the session's config options (mode, model, effortLevel) from both
 * set_config_option responses and config_option_update notifications.
 */
export function configTracker(): ConfigTracker {
  const options = new Map<string, { value: unknown; choices: unknown[] }>();
  const waiters = new Set<() => void>();
  return {
    update(list) {
      for (const item of Array.isArray(list) ? list as ConfigOption[] : []) {
        if (item?.id) options.set(String(item.id), { value: item.currentValue, choices: (item.options ?? []).map((o) => o?.value) });
      }
      for (const wake of waiters) wake();
    },
    value: (id) => options.get(id)?.value,
    choices: (id) => options.get(id)?.choices ?? [],
    // Resolves true once predicate holds, false on timeout.
    until(predicate, timeoutMs) {
      if (predicate()) return Promise.resolve(true);
      return new Promise((resolve) => {
        const done = (ok: boolean) => { clearTimeout(timer); waiters.delete(check); resolve(ok); };
        const check = () => { if (predicate()) done(true); };
        const timer = setTimeout(() => done(predicate()), timeoutMs);
        waiters.add(check);
      });
    },
  };
}

interface PermissionParams {
  sessionId?: unknown;
  options?: Array<{ kind?: unknown; optionId?: unknown } | null>;
  _meta?: { kiro?: { mcpTool?: { identity?: { serverName?: unknown; toolName?: unknown } } } };
}

/**
 * Grants only tools served by the OpenClaw MCP bridge and allowed this turn;
 * everything else (built-ins, other servers, unknown requests) is rejected.
 */
export function permissionAnswer(raw: Params | undefined, { sessionId, server, bridge }:
  { sessionId: string | undefined; server: string; bridge: { enabledTools: string[]; disabledTools: string[] } | undefined }): RequestReply {
  const params = (raw ?? {}) as PermissionParams;
  const options = Array.isArray(params.options) ? params.options : [];
  const pick = (kind: string) => options.find((o) => o?.kind === kind)?.optionId;
  const reject = pick('reject_once') ?? pick('reject_always');
  const identity = params._meta?.kiro?.mcpTool?.identity;
  const tool = identity?.toolName;
  const allowed = Boolean(bridge) && params.sessionId === sessionId && identity?.serverName === server &&
    typeof tool === 'string' && !bridge!.disabledTools.includes(tool) &&
    (!bridge!.enabledTools.length || bridge!.enabledTools.includes(tool));
  const choice = allowed ? pick('allow_once') : reject;
  return choice ? { result: { outcome: { outcome: 'selected', optionId: choice } } } : { result: { outcome: { outcome: 'cancelled' } } };
}

/** Push-to-pull queue so the async generator can yield notifications in order. */
export function eventQueue<T>() {
  const items: T[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  return {
    push(item: T) { items.push(item); wake?.(); },
    end() { ended = true; wake?.(); },
    async *drain(): AsyncGenerator<T> {
      for (;;) {
        while (items.length) yield items.shift() as T;
        if (ended) return;
        await new Promise<void>((resolve) => { wake = resolve; });
        wake = undefined;
      }
    },
  };
}
