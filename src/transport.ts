import { lstat, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { closeOwnedStdioProcess, createOwnedStdioProcess, type OwnedStdioProcess } from 'openclaw/plugin-sdk/process-runtime';
import { AcpRequestError, configTracker, createAcpConnection, eventQueue, permissionAnswer,
  type AcpConnection, type ConfigTracker } from './acp.js';
import { resolveBinding } from './bindings.js';
import { AGENT, readOpenClawBridge, saveAgent, type Bridge } from './bridge.js';
import { DEFAULT_COMMAND, DEFAULT_STATE } from './config.js';
import { KiroError, NOT_SENT, errorCode } from './errors.js';
import { KNOWN_NATIVE_MODELS, effortFor } from './models.js';
import { assertNativeSessionId, assertNativeTurnIdentity, assertResumeInCwd } from './session-policy.js';

const PROXY_VARS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'] as const;
const GRANT_VARS = ['OPENCLAW_MCP_TOKEN', 'OPENCLAW_MCP_CLI_CAPTURE_KEY'] as const;
const LOOPBACK = '127.0.0.1,localhost';

/** Generic CLI-backend args. The plugin runs its own ACP transport instead; these fail closed if used. */
export const BASE_ARGS: readonly string[] = Object.freeze(['chat', '--agent-engine', 'v3', '--agent', AGENT, '--trust-workspace', '--output-format', 'stream-json']);
/** Turns run over ACP so the effort level can be set after Kiro publishes it. */
export const ACP_ARGS: readonly string[] = Object.freeze(['acp', '--agent-engine', 'v3']);
/** Kiro normally publishes the full effort list ~0.5 s after the model is set. */
const WAITS = Object.freeze({ effortMs: 15_000, mcpMs: 30_000 });

export type Env = Record<string, string | undefined>;

export interface ExecContext {
  command: string;
  argv0?: string;
  cwd: string;
  args: readonly string[];
  env: Env;
  modelId: string;
  prompt: string;
  systemPrompt?: string;
  promptContext?: { prependContext?: string; appendContext?: string };
  useResume?: boolean;
  sessionId?: string;
  executionMode?: string;
  toolAvailability?: { native: readonly string[]; openClaw: readonly string[] };
  abortSignal?: AbortSignal;
  assertCurrent?: () => void;
}

export interface RunOptions {
  command?: string;
  stateRoot?: string;
  proxy?: string;
  thinkingLevel?: unknown;
  waits?: { effortMs: number; mcpMs: number };
}

export type Row = Record<string, unknown>;

/**
 * Builds the exact environment for the Kiro subprocess. Nothing from the host
 * environment is inherited except session-bus variables; Kiro API keys and
 * model-routing variables are never forwarded. The proxy, if configured,
 * applies to this subprocess only, and loopback (the OpenClaw MCP bridge)
 * always bypasses it.
 */
export function childEnv(env: Env, bridge: Bridge | false | undefined, proxy?: string): Record<string, string> {
  const clean: Record<string, string> = { HOME: homedir(), PATH: '/usr/bin:/bin', LC_ALL: 'C.UTF-8', NO_PROXY: LOOPBACK, no_proxy: LOOPBACK };
  for (const key of ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']) { const value = env[key]; if (value) clean[key] = value; }
  if (proxy) for (const key of PROXY_VARS) clean[key] = proxy;
  if (bridge) for (const key of GRANT_VARS) { const value = env[key]; if (value) clean[key] = value; }
  return clean;
}

async function readIndex(ctx: ExecContext, cwd: string, proxy: string | undefined): Promise<string> {
  const timeout = AbortSignal.timeout(15_000);
  const signal = ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, timeout]) : timeout;
  const child = await createOwnedStdioProcess({ argv: [ctx.command, 'chat', '--agent-engine', 'v3', '--list-sessions', '--format', 'json'],
    cwd, abortSignal: signal, exactEnv: true, env: childEnv(ctx.env, false, proxy) });
  let output = '';
  let overflow = false;
  child.onStdout((chunk) => {
    if (overflow) return;
    if (output.length + chunk.length > 2_000_000) { overflow = true; child.kill('SIGTERM'); } else output += String(chunk);
  });
  try {
    const exit = await child.wait();
    if (exit.code !== 0 || overflow) throw new KiroError(`Could not read the Kiro session list safely. ${NOT_SENT}`);
    return output;
  } finally { await closeOwnedStdioProcess(child); }
}

function failed(errorText: string): Row {
  return { type: 'result', is_error: true, kiroError: errorText };
}

function privatePrompt(ctx: ExecContext): string {
  return [ctx.systemPrompt, ctx.promptContext?.prependContext, ctx.promptContext?.appendContext].filter(Boolean).join('\n\n');
}

/**
 * The trusted launch is scoped to a private directory that holds only the
 * generated agent profile. Refuse to run when global Kiro hooks, workflows,
 * plugins or steering exist, because Kiro would load them into this session.
 */
async function assertTrustedInputs(cwd: string): Promise<void> {
  for (const name of ['hooks', 'workflows', 'plugins', 'steering']) {
    const path = join(homedir(), '.kiro', name);
    let info;
    try { info = await lstat(path); } catch (error) { if (errorCode(error) === 'ENOENT') continue; throw error; }
    if (!info.isDirectory() || (await readdir(path)).length) {
      throw new KiroError(`Found global Kiro customizations in ~/.kiro/${name}; refusing to load them into the restricted OpenClaw session. ${NOT_SENT}`);
    }
  }
  for (const [dir, allowed] of [[cwd, ['.kiro']], [join(cwd, '.kiro'), ['agents']], [join(cwd, '.kiro/agents'), [`${AGENT}.json`]]] as const) {
    if ((await readdir(dir)).some((name) => !(allowed as readonly string[]).includes(name))) {
      throw new KiroError(`The private Kiro directory contains unexpected files. ${NOT_SENT}`);
    }
  }
}

interface Run {
  child: OwnedStdioProcess;
  conn: AcpConnection;
  denied(): boolean;
  cleanup(): Promise<void>;
}

async function launch(ctx: ExecContext, cwd: string, bridge: Bridge | undefined, proxy: string | undefined): Promise<Run> {
  ctx.assertCurrent?.();
  ctx.abortSignal?.throwIfAborted();
  const child = await createOwnedStdioProcess({ argv: [ctx.command, ...ACP_ARGS], argv0: ctx.argv0,
    cwd, abortSignal: ctx.abortSignal, exactEnv: true, env: childEnv(ctx.env, bridge, proxy) });
  const decoder = new StringDecoder('utf8');
  const conn = createAcpConnection({
    onStdout: (fn) => child.onStdout((chunk) => fn(typeof chunk === 'string' ? chunk : decoder.write(chunk))),
    stdin: child.stdin,
  });
  // Consume but never log Kiro's raw diagnostics; auth errors are normalized.
  let accessDenied = false;
  child.onStderr((chunk) => { if (/bearer token|\b403\b/i.test(String(chunk))) accessDenied = true; });
  const done = child.wait().finally(() => conn.close());
  return {
    child, conn, denied: () => accessDenied,
    async cleanup() {
      conn.close();
      // Let Kiro exit on end of input so it can finish saving the session.
      try { child.stdin?.end(); } catch { /* already closed */ }
      await Promise.race([done.catch(() => {}), new Promise((resolve) => setTimeout(resolve, 3000))]);
      await closeOwnedStdioProcess(child, { graceMs: 500 });
    },
  };
}

function failureText(error: unknown, run: Run | undefined): string {
  const acp = error instanceof AcpRequestError ? error.acp : undefined;
  if (run?.denied() || /AccessDenied|bearer token|\b403\b/i.test(JSON.stringify(acp ?? ''))) {
    return 'Kiro rejected the request (403). Check your Kiro login and network route (see the plugin README on proxies).';
  }
  if (error instanceof AcpRequestError) return `Kiro run failed (${error.method}).`;
  return String((error as Error | undefined)?.message ?? 'Kiro run failed.').slice(0, 200);
}

interface TurnState {
  config: ConfigTracker;
  bridge: Bridge | undefined;
  sessionId?: string;
  mcpStatus?: unknown;
  prompted: boolean;
  finalText: string;
  credits?: number;
  context?: number;
}

/** Opens or loads the native session, then selects and verifies agent and model before any prompt. */
async function openSession(run: Run, state: TurnState, { cwd, resumeId, modelId }: { cwd: string; resumeId?: string; modelId: string }): Promise<string> {
  const { conn } = run;
  const { config } = state;
  await conn.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
  const opened = resumeId
    ? await conn.request('session/load', { sessionId: resumeId, cwd, mcpServers: [] })
    : await conn.request('session/new', { cwd, mcpServers: [] });
  const sessionId = resumeId ?? assertNativeSessionId(opened.sessionId);
  state.sessionId = sessionId;
  config.update(opened.configOptions);
  for (const [configId, value] of [['mode', AGENT], ['model', modelId]]) {
    config.update((await conn.request('session/set_config_option', { sessionId, configId, value })).configOptions);
  }
  assertNativeTurnIdentity({ sessionId, model: config.value('model'), mode: config.value('mode') },
    { model: modelId, mode: AGENT, sessionId: resumeId }, KNOWN_NATIVE_MODELS);
  return sessionId;
}

/** The OpenClaw bridge must be connected before the prompt (like --require-mcp-startup). */
async function awaitBridge(state: TurnState, waits: { mcpMs: number }): Promise<void> {
  const ready = await state.config.until(() => ['connected', 'failed', 'error', 'disabled'].includes(String(state.mcpStatus)), waits.mcpMs);
  if (!ready || state.mcpStatus !== 'connected') throw new KiroError(`The OpenClaw tool connection did not start inside Kiro. ${NOT_SENT}`);
}

/**
 * Waits until Kiro offers the level, then sets it. Retried because Kiro may
 * briefly publish a shortened list right after a model or session change.
 */
async function applyEffort(run: Run, state: TurnState, effort: string, waits: { effortMs: number }): Promise<unknown> {
  const { config } = state;
  for (let attempt = 0; attempt < 3 && config.value('effortLevel') !== effort; attempt += 1) {
    if (!await config.until(() => config.choices('effortLevel').includes(effort), waits.effortMs)) break;
    try {
      config.update((await run.conn.request('session/set_config_option', { sessionId: state.sessionId, configId: 'effortLevel', value: effort })).configOptions);
    } catch { await new Promise((resolve) => setTimeout(resolve, 300)); }
  }
  return config.value('effortLevel');
}

type Update = Record<string, unknown> & { sessionUpdate?: unknown; content?: { text?: unknown }; configOptions?: unknown;
  _meta?: { kiro?: { kind?: unknown; promptTurnSummaries?: Array<{ unit?: unknown; usage?: unknown }>; contextUsage?: { usagePercentage?: unknown } } } };

function observe(run: Run, state: TurnState, queue: ReturnType<typeof eventQueue<Row>>): () => void {
  run.conn.handleRequests((method, params) => method === 'session/request_permission'
    ? permissionAnswer(params, { sessionId: state.sessionId, server: AGENT, bridge: state.bridge })
    : { error: { code: -32601, message: 'Method not supported by OpenClaw.' } });
  return run.conn.listen((message) => {
    if (message.method === '$closed') return queue.end();
    const params = message.params ?? {};
    if (state.sessionId && params.sessionId && params.sessionId !== state.sessionId) return;
    if (message.method === '_kiro/mcp/status') {
      const servers = Array.isArray(params.servers) ? params.servers as Array<{ name?: unknown; status?: unknown } | null> : [];
      const server = servers.find((item) => item?.name === AGENT);
      if (server) state.mcpStatus = server.status;
      state.config.update([]);
      return;
    }
    const update = params.update as Update | undefined;
    if (message.method !== 'session/update' || !update) return;
    if (update.sessionUpdate === 'config_option_update') state.config.update(update.configOptions);
    // session/load replays history; only forward what belongs to this turn.
    if (!state.prompted) return;
    // Final reply = assistant text after the last tool call.
    if (update.sessionUpdate === 'tool_call') state.finalText = '';
    if (update.sessionUpdate === 'agent_message_chunk' && typeof update.content?.text === 'string') state.finalText += update.content.text;
    const kiro = update._meta?.kiro ?? {};
    if (kiro.kind === 'turn_completion') {
      state.credits = (kiro.promptTurnSummaries ?? []).filter((x) => x?.unit === 'credit' && typeof x.usage === 'number' && Number.isFinite(x.usage))
        .reduce((sum, x) => sum + (x.usage as number), 0);
    }
    const usage = kiro.contextUsage?.usagePercentage;
    if (typeof usage === 'number' && Number.isFinite(usage)) state.context = usage;
    queue.push({ type: 'sessionUpdate', data: { sessionId: state.sessionId, update } });
  });
}

export async function* runKiro(ctx: ExecContext, { stateRoot = DEFAULT_STATE, command = DEFAULT_COMMAND, proxy, thinkingLevel, waits = WAITS }: RunOptions = {}): AsyncGenerator<Row> {
  if (ctx.command !== command) throw new KiroError('The Kiro backend refuses a substitute executable.');
  if (ctx.toolAvailability?.native?.length) throw new KiroError('The Kiro backend does not accept native action tools.');
  if (!KNOWN_NATIVE_MODELS.includes(ctx.modelId)) throw new KiroError('This Kiro model is not registered by the plugin.');
  const noTools = ctx.executionMode === 'side-question' || ctx.toolAvailability?.openClaw?.length === 0;
  const bridge = readOpenClawBridge(ctx.args, ctx.env, !noTools);
  const resumeId = ctx.useResume ? ctx.sessionId : undefined;
  const effort = effortFor(ctx.modelId, thinkingLevel);
  if (ctx.useResume && !resumeId) throw new KiroError(`Kiro resume is missing a session id. ${NOT_SENT}`);
  const binding = await resolveBinding(stateRoot, ctx.cwd, resumeId);
  const state: TurnState = { config: configTracker(), bridge, prompted: false, finalText: '' };
  const queue = eventQueue<Row>();
  let run: Run | undefined;
  let stopListening = () => {};
  let checked = false;
  // Stop waiting at once on abort; the owned process is closed in finally.
  const onAbort = () => {
    if (state.sessionId && state.prompted) run?.conn.notify('session/cancel', { sessionId: state.sessionId });
    run?.conn.close(new KiroError('The Kiro turn was aborted.'));
    queue.end();
  };
  ctx.abortSignal?.addEventListener('abort', onAbort, { once: true });
  try {
    try {
      if (resumeId) assertResumeInCwd(await readIndex(ctx, binding.cwd, proxy), binding.cwd, resumeId);
      await saveAgent(binding.cwd, privatePrompt(ctx), bridge);
      await assertTrustedInputs(binding.cwd);
      run = await launch(ctx, binding.cwd, bridge, proxy);
      stopListening = observe(run, state, queue);
      await openSession(run, state, { cwd: binding.cwd, resumeId, modelId: ctx.modelId });
      if (bridge) await awaitBridge(state, waits);
      const applied = effort ? await applyEffort(run, state, effort, waits) : undefined;
      if (effort && applied !== effort) {
        console.warn(`[kiro-cli] effort level not applied: requested ${effort}, Kiro reports ${String(applied ?? 'none')} (${resumeId ? 'resume' : 'new conversation'}).`);
      }
    } catch (error) {
      ctx.abortSignal?.throwIfAborted();
      if (error instanceof AcpRequestError || run?.denied()) { yield failed(failureText(error, run)); return; }
      throw error;
    }
    ctx.assertCurrent?.();
    ctx.abortSignal?.throwIfAborted();
    const sessionId = state.sessionId as string;
    await binding.bind(sessionId);
    checked = true;
    yield { type: 'sandboxStatus', data: { sessionId } };
    state.prompted = true;
    let outcome: { value?: Record<string, unknown>; error?: unknown } | undefined;
    run.conn.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: ctx.prompt }] }, 0)
      .then((value) => { outcome = { value }; }, (error: unknown) => { outcome = { error }; })
      .finally(() => queue.end());
    for await (const event of queue.drain()) yield event;
    ctx.abortSignal?.throwIfAborted();
    const result = outcome as typeof outcome;
    if (!result || result.error !== undefined || !result.value) {
      yield failed(result ? failureText(result.error, run) : 'The Kiro process exited before the turn finished.');
      return;
    }
    if (result.value.stopReason !== 'end_turn') { yield failed(`Kiro did not finish the turn normally (${String(result.value.stopReason).slice(0, 40)}).`); return; }
    if (state.config.value('model') !== ctx.modelId || state.config.value('mode') !== AGENT) {
      yield failed(`Kiro changed the model or mode during the turn (now ${String(state.config.value('model')).slice(0, 40)}).`);
      return;
    }
    yield { type: 'metadata', data: { sessionId, contextUsagePercentage: state.context,
      meteringUsage: typeof state.credits === 'number' && Number.isFinite(state.credits) ? [{ unit: 'credit', value: state.credits }] : [] } };
    yield { type: 'result', is_error: false, kiroFinished: { sessionId, status: 'success', finalText: state.finalText.trim() || undefined } };
  } finally {
    ctx.abortSignal?.removeEventListener('abort', onAbort);
    stopListening();
    await run?.cleanup();
    // A new conversation that never reached a confirmed turn has no binding;
    // remove its private directory so failed starts do not pile up.
    if (!checked) await binding.discard();
  }
}
