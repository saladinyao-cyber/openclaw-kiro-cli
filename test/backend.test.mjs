import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import plugin, { buildBackend } from '../dist/index.js';
import { readOpenClawBridge, saveAgent } from '../dist/bridge.js';
import { resolveBinding } from '../dist/bindings.js';
import { assertResumeInCwd } from '../dist/session-policy.js';
import { ACP_ARGS, childEnv } from '../dist/transport.js';
import { effortFor } from '../dist/models.js';
import { normalizeProxy, resolvePluginConfig } from '../dist/config.js';
import { configTracker, permissionAnswer } from '../dist/acp.js';

const model = 'claude-haiku-5.5';
const sid = 'sess_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const projection = 'mcp_servers={ openclaw = { url = "http://127.0.0.1:31812/mcp", disabled_tools = ["deny_me"], default_tools_approval_mode = "approve", bearer_token_env_var = "OPENCLAW_MCP_TOKEN", env_http_headers = { x-openclaw-cli-capture-key = "OPENCLAW_MCP_CLI_CAPTURE_KEY" } } }';
const fakeEnv = { OPENCLAW_MCP_TOKEN: 'synthetic-grant', OPENCLAW_MCP_CLI_CAPTURE_KEY: 'synthetic-capture', KIRO_API_KEY: 'test-input-only', HTTPS_PROXY: 'http://0.0.0.0:1' };
const projectionArgs = ['-c', projection];

async function withState(run) {
  const temp = await mkdtemp(join(tmpdir(), 'kiro-cli-unit-'));
  try { return await run(temp); } finally { await rm(temp, { recursive: true, force: true }); }
}

test('matches registration, native login, lifecycle and three native aliases', async () => {
  const seen = {};
  plugin.register({ registerCliBackend: (x) => { seen.backend = x; }, registerProvider: (x) => { seen.provider = x; } });
  assert.equal(plugin.id, 'kiro-cli');
  assert.equal(seen.provider.id, 'kiro');
  assert.equal(seen.backend.id, 'kiro');
  assert.equal(seen.backend.modelProvider, 'kiro');
  assert.equal(seen.backend.config.modelAliases['claude-haiku-5-5'], model);
  assert.equal(Object.keys(seen.backend.config.modelAliases).length, 3);
  assert.equal(seen.backend.config.freshSessionRecovery, 'invalidated-only');
  await assert.rejects(seen.backend.prepareExecution({ toolAvailability: { native: ['shell'], openClaw: [] } }), /native/);
  const ready = await seen.backend.prepareExecution({});
  assert.ok(ready.toolAvailabilityEnforced && typeof ready.execute === 'function');
});

test('ordinary turns declare OpenClaw coding tools; capped turns preserve the exact argv', () => {
  const backend = buildBackend();
  assert.equal(backend.nativeToolMode, 'selectable');
  assert.equal(backend.toolAvailabilityEnforcement, 'execution-args');
  assert.deepEqual(backend.hostOwnedTools, ['ls', 'read', 'write', 'edit', 'apply_patch', 'exec', 'process']);
  const baseArgs = Object.freeze([...backend.config.args, ...projectionArgs]);
  const args = backend.resolveExecutionArgs({ baseArgs, toolAvailability: { native: [], openClaw: ['read'] } });
  assert.deepEqual(args, baseArgs);
  assert.notEqual(args, baseArgs);
  assert.deepEqual(backend.resolveExecutionArgs({ baseArgs }), baseArgs);
  assert.throws(() => backend.resolveExecutionArgs({ baseArgs, toolAvailability: { native: ['shell'], openClaw: [] } }), /native action tools/);
});

test('strict host bridge; no foreign endpoints, alternate server, literal header or missing grant', () => {
  const bridge = readOpenClawBridge(projectionArgs, fakeEnv, true);
  assert.equal(bridge.url, 'http://127.0.0.1:31812/mcp');
  assert.deepEqual(bridge.disabledTools, ['deny_me']);
  assert.throws(() => readOpenClawBridge(projectionArgs, {}, true), /MCP|grant|connection/);
  for (const bad of [projection.replace('127.0.0.1', 'localhost'), projection.replace('openclaw =', 'foreign ='), projection.replace('bearer_token_env_var', 'http_headers'), projection.replace(' } }', ' }, foreign = { url = "x" } }')]) {
    assert.throws(() => readOpenClawBridge(['-c', bad], fakeEnv, true));
  }
  assert.ok(!Object.hasOwn(childEnv(fakeEnv, bridge), 'KIRO_API_KEY'));
  // No proxy unless configured; a configured proxy applies to all proxy variables and loopback bypasses it.
  assert.ok(!Object.hasOwn(childEnv(fakeEnv, bridge), 'HTTPS_PROXY'));
  const proxied = childEnv(fakeEnv, bridge, 'http://127.0.0.1:8080');
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) assert.equal(proxied[key], 'http://127.0.0.1:8080');
  assert.match(proxied.NO_PROXY, /127\.0\.0\.1/);
  assert.ok(!Object.hasOwn(childEnv(fakeEnv, false), 'OPENCLAW_MCP_TOKEN'));
  assert.deepEqual([...ACP_ARGS], ['acp', '--agent-engine', 'v3']);
});

test('stable private profile only has the bridge and secret references', async () => withState(async (temp) => {
  const b = await resolveBinding(temp, temp);
  const bridge = readOpenClawBridge(projectionArgs, fakeEnv, true);
  await saveAgent(b.cwd, 'Stable prompt', bridge);
  const file = join(b.cwd, '.kiro/agents/openclaw.json');
  const body = await readFile(file, 'utf8');
  const before = await stat(file);
  await saveAgent(b.cwd, 'Stable prompt', bridge);
  const after = await stat(file);
  assert.equal(before.ino, after.ino);
  assert.equal(before.mtimeMs, after.mtimeMs);
  assert.equal(after.mode & 0o777, 0o600);
  assert.ok(!body.includes(fakeEnv.OPENCLAW_MCP_TOKEN) && !body.includes(fakeEnv.OPENCLAW_MCP_CLI_CAPTURE_KEY));
  const cfg = JSON.parse(body);
  assert.deepEqual(cfg.tools, ['@openclaw']);
  assert.deepEqual(cfg.permissions.rules, [{ capability: 'builtin', effect: 'deny' }]);
  assert.equal(cfg.includeMcpJson, false);
  assert.deepEqual(Object.keys(cfg.mcpServers), ['openclaw']);
}));

test('private cwd binds once, isolates parallel sessions and rejects nonexistent or cross-workspace IDs', async () => withState(async (temp) => {
  const [a,b] = await Promise.all([resolveBinding(temp, temp), resolveBinding(temp, temp)]);
  assert.notEqual(a.cwd, b.cwd);
  assert.equal((await stat(a.cwd)).mode & 0o777, 0o700);
  await a.bind(sid);
  assert.equal((await resolveBinding(temp, temp, sid)).cwd, a.cwd);
  await assert.rejects(resolveBinding(temp, `${temp}/other`, sid), /different workspace/);
  await assert.rejects(resolveBinding(temp, temp, 'sess_bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'), /No Kiro binding/);
  const c = await resolveBinding(temp, temp);
  await c.discard();
  await assert.rejects(stat(c.cwd), (error) => error.code === 'ENOENT');
  await (await resolveBinding(temp, temp, sid)).discard();
  assert.ok((await stat(a.cwd)).isDirectory());
  const list = (cwd, ids, complete = true) => JSON.stringify([{ cwd, complete, sessions: ids.map((sessionId) => ({ sessionId })) }]);
  assert.doesNotThrow(() => assertResumeInCwd(list(a.cwd, [sid]), a.cwd, sid));
  assert.throws(() => assertResumeInCwd(list(b.cwd, [sid]), a.cwd, sid), /complete session list/);
  assert.throws(() => assertResumeInCwd(list(a.cwd, []), a.cwd, sid), /no longer exists/);
  assert.throws(() => assertResumeInCwd(list(a.cwd, [sid], false), a.cwd, sid), /complete session list/);
  // account-wide cloud sessions (cwd "") may appear in the list and must not block resume
  const ownRow = { cwd: a.cwd, complete: true, sessions: [{ sessionId: sid }] };
  const cloudRow = { cwd: '', complete: true, sessions: [{ sessionId: 'sess_bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' }] };
  assert.doesNotThrow(() => assertResumeInCwd(JSON.stringify([ownRow, cloudRow]), a.cwd, sid));
  assert.doesNotThrow(() => assertResumeInCwd(JSON.stringify([cloudRow, ownRow]), a.cwd, sid));
  // an id that exists only in another row (cloud or other directory) is never accepted
  assert.throws(() => assertResumeInCwd(JSON.stringify([{ ...ownRow, sessions: [] }, { ...cloudRow, sessions: [{ sessionId: sid }] }]), a.cwd, sid), /no longer exists/);
  // two rows for the same directory is abnormal; an incomplete own row is rejected even if other rows are complete
  assert.throws(() => assertResumeInCwd(JSON.stringify([ownRow, ownRow]), a.cwd, sid), /complete session list/);
  assert.throws(() => assertResumeInCwd(JSON.stringify([{ ...ownRow, complete: false }, cloudRow]), a.cwd, sid), /complete session list/);
}));

const sid2 = 'sess_bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const perm = (serverName, toolName, sessionId = sid) => ({ sessionId, toolCall: { toolCallId: 't1' },
  options: [{ optionId: 'accept', kind: 'allow_once' }, { optionId: 'always-accept', kind: 'allow_always' }, { optionId: 'reject', kind: 'reject_once' }],
  _meta: { kiro: toolName ? { mcpTool: { identity: { serverName, toolName } } } : {} } });

test('permission requests grant only allowed OpenClaw bridge tools of this session', () => {
  const bridge = { enabledTools: [], disabledTools: ['deny_me'] };
  const answer = (params, b = bridge) => permissionAnswer(params, { sessionId: sid, server: 'openclaw', bridge: b }).result.outcome.optionId;
  assert.equal(answer(perm('openclaw', 'exec')), 'accept');
  assert.equal(answer(perm('openclaw', 'deny_me')), 'reject');
  assert.equal(answer(perm('foreign', 'exec')), 'reject');
  assert.equal(answer(perm('openclaw', undefined)), 'reject'); // built-in tool
  assert.equal(answer(perm('openclaw', 'exec', sid2)), 'reject');
  assert.equal(answer(perm('openclaw', 'exec'), null), 'reject'); // no bridge this turn
  assert.equal(answer(perm('openclaw', 'read'), { enabledTools: ['exec'], disabledTools: [] }), 'reject');
  assert.equal(answer(perm('openclaw', 'exec'), { enabledTools: ['exec'], disabledTools: [] }), 'accept');
  assert.equal(permissionAnswer({ sessionId: sid, options: [] }, { sessionId: sid, server: 'openclaw', bridge }).result.outcome.outcome, 'cancelled');
});

test('config tracker waits for late effort levels and parser keeps stream-json shapes', async () => {
  const config = configTracker();
  config.update([{ id: 'effortLevel', currentValue: 'medium', options: [{ value: 'medium' }] }]);
  setTimeout(() => config.update([{ id: 'effortLevel', currentValue: 'medium', options: ['low', 'medium', 'high'].map((value) => ({ value })) }]), 20);
  assert.equal(await config.until(() => config.choices('effortLevel').includes('low'), 1000), true);
  assert.equal(await config.until(() => config.choices('effortLevel').includes('max'), 30), false);
  const parse = (obj) => buildBackend().parseJsonlEvent(JSON.stringify(obj));
  assert.deepEqual(parse({ type: 'result', kiroFinished: { finalText: 'ok', sessionId: sid } }), { kind: 'result', text: 'ok', sessionId: sid });
  const u = (sessionUpdate) => ({ type: 'sessionUpdate', data: { update: { sessionUpdate, content: { text: 'abc' } } } });
  assert.deepEqual(parse(u('agent_thought_chunk')), { kind: 'thinking', text: 'abc' });
  assert.deepEqual(parse(u('agent_message_chunk')), { kind: 'text', text: 'abc' });
  assert.equal(parse({ type: 'result', kiroError: 'x' }).errorText, 'x');
});

test('error in preflight never starts inference', async () => withState(async (temp) => {
  const mock = join(temp, 'not-kiro');
  await writeFile(mock, '#!/bin/sh\nprintf "unexpected launch" > "$0.ran"\n', { mode: 0o700 });
  const ready = await buildBackend({ command: mock, stateRoot: temp }).prepareExecution({});
  const context = { command: mock, cwd: temp, args: projectionArgs, env: fakeEnv, modelId: model,
    systemPrompt: 'test', prompt: 'must not dispatch', useResume: true, sessionId: sid };
  await assert.rejects(ready.execute({ ...context, toolAvailability: { native: ['shell'], openClaw: [] } }).next(), /native action tools/);
  await assert.rejects(ready.execute(context).next(), /No Kiro binding/);
  await assert.rejects(stat(`${mock}.ran`), (error) => error.code === 'ENOENT');
}));

// Fake `kiro-cli` speaking ACP like Kiro 3.10.2: effort levels appear late (one
// choice first, full list 50 ms later), MCP connects asynchronously, history is
// replayed on load, and permission answers are echoed back in the reply text.
const FAKE_ACP = (sessionId, opts = {}) => `#!/usr/bin/node
const fs = require('node:fs');
const sid = ${JSON.stringify(sessionId)};
const opts = ${JSON.stringify(opts)};
const args = process.argv.slice(2);
const stateFile = process.cwd() + '/../fake-state.json';
const load = () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return {}; } };
const save = (s) => fs.writeFileSync(stateFile, JSON.stringify(s));
if (args.includes('--list-sessions')) {
  console.log(JSON.stringify([{ cwd: process.cwd(), complete: true, sessions: [{ sessionId: sid }] }]));
  process.exit(0);
}
if (args.join(' ') !== 'acp --agent-engine v3') process.exit(9);
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
const note = (method, params) => out({ method, params });
let cfg = { mode: 'vibe', model: 'auto', effort: undefined, choices: [] };
const options = () => [{ id: 'mode', currentValue: cfg.mode, options: [{ value: 'vibe' }, { value: 'openclaw' }] },
  { id: 'model', currentValue: cfg.model, options: [] },
  ...(cfg.effort ? [{ id: 'effortLevel', currentValue: cfg.effort, options: cfg.choices.map((value) => ({ value })) }] : [])];
const update = (u) => note('session/update', { sessionId: sid, update: u });
const pendingPerm = new Map();
let nextOut = 1000;
let buf = '';
process.stdin.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); handle(JSON.parse(l)); } });
process.stdin.on('end', () => process.exit(0));
function handle(m) {
  if (!m.method) { pendingPerm.get(m.id)?.(m.result); return; }
  const p = m.params ?? {};
  const ok = (result) => out({ id: m.id, result });
  switch (m.method) {
    case 'initialize': return ok({ protocolVersion: 1 });
    case 'session/new':
    case 'session/load': {
      if (m.method === 'session/load' && p.sessionId !== sid) return out({ id: m.id, error: { code: -32002, message: 'no such session' } });
      const s = load();
      if (m.method === 'session/load') {
        cfg.effort = s.effort; cfg.choices = cfg.effort ? [cfg.effort] : [];
        update({ sessionUpdate: 'agent_message_chunk', content: { text: 'REPLAYED-HISTORY' } });
      }
      setTimeout(() => note('_kiro/mcp/status', { sessionId: sid, servers: [{ name: 'openclaw', status: opts.mcp ?? 'connected' }] }), 20);
      return ok({ sessionId: sid, configOptions: options() });
    }
    case 'session/set_config_option': {
      if (p.configId === 'mode') cfg.mode = p.value;
      if (p.configId === 'model') {
        cfg.model = p.value;
        if (opts.noEffort) { cfg.effort = undefined; return ok({ configOptions: options() }); }
        cfg.effort = cfg.effort ?? (opts.defaultEffort ?? 'medium'); cfg.choices = [cfg.effort];
        setTimeout(() => { cfg.choices = ['low', 'medium', 'high', 'xhigh', 'max']; update({ sessionUpdate: 'config_option_update', configOptions: options() }); }, 50);
      }
      if (p.configId === 'effortLevel') {
        if (!cfg.choices.includes(p.value)) return out({ id: m.id, error: { code: -32602, message: 'level not offered' } });
        cfg.effort = p.value; const s = load(); s.effort = p.value; save(s);
      }
      return ok({ configOptions: options() });
    }
    case 'session/prompt': {
      const text = p.prompt?.[0]?.text ?? '';
      if (opts.hang) return;
      const ask = (identity) => new Promise((resolve) => { const id = nextOut++; pendingPerm.set(id, resolve);
        out({ id, method: 'session/request_permission', params: { sessionId: sid, toolCall: { toolCallId: 'x' },
          options: [{ optionId: 'accept', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }],
          _meta: { kiro: identity ? { mcpTool: { identity } } : {} } } }); });
      (async () => {
        update({ sessionUpdate: 'agent_message_chunk', content: { text: 'before-tool ' } });
        update({ sessionUpdate: 'tool_call', toolCallId: 'x', title: '@openclaw/exec', status: 'pending' });
        const mcp = await ask({ serverName: 'openclaw', toolName: 'exec' });
        const builtin = await ask(undefined);
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'x', status: 'completed' });
        const reply = JSON.stringify({ text, effort: cfg.effort, mcp: mcp.outcome.optionId, builtin: builtin.outcome.optionId });
        update({ sessionUpdate: 'agent_message_chunk', content: { text: reply } });
        update({ sessionUpdate: 'session_info_update', _meta: { kiro: { kind: 'turn_completion', promptTurnSummaries: [{ unit: 'credit', usage: 0.5 }] } } });
        ok({ stopReason: opts.stop ?? 'end_turn' });
      })();
      return;
    }
    default: return out({ id: m.id, error: { code: -32601, message: 'nf' } });
  }
}
`;

async function fakeRun(temp, { opts, thinkingLevel, useResume = false, prompt = 'first', stateDir = 'data', modelId = model, abortSignal } = {}) {
  const fake = join(temp, `fake-${stateDir}`);
  await writeFile(fake, FAKE_ACP(sid, opts), { mode: 0o700 });
  const backend = buildBackend({ command: fake, stateRoot: join(temp, stateDir), waits: { effortMs: 300, mcpMs: 2000 } });
  const setup = await backend.prepareExecution({ thinkingLevel });
  const rows = [];
  for await (const row of setup.execute({ command: fake, cwd: temp, args: projectionArgs, env: fakeEnv, modelId,
    systemPrompt: 'test', prompt, useResume, sessionId: useResume ? sid : undefined, abortSignal: abortSignal ?? AbortSignal.timeout(10000) })) {
    rows.push(row);
  }
  return { rows, parsed: rows.map((row) => backend.parseJsonlEvent(JSON.stringify(row))).filter(Boolean) };
}

test('ACP turn: waits for late effort list, grants only the bridge tool, binds, resumes without replay', async () => withState(async (temp) => {
  const warnings = [];
  const original = console.warn;
  console.warn = (message) => warnings.push(String(message));
  try {
    const first = await fakeRun(temp, { thinkingLevel: 'low' });
    const done = first.parsed.at(-1);
    assert.equal(done.kind, 'result');
    assert.equal(done.sessionId, sid);
    assert.deepEqual(JSON.parse(done.text), { text: 'first', effort: 'low', mcp: 'accept', builtin: 'reject' });
    assert.equal(first.rows.find((row) => row.type === 'metadata').data.meteringUsage[0].value, 0.5);
    const next = await fakeRun(temp, { thinkingLevel: 'high', useResume: true, prompt: 'next' });
    assert.deepEqual(JSON.parse(next.parsed.at(-1).text), { text: 'next', effort: 'high', mcp: 'accept', builtin: 'reject' });
    assert.ok(!JSON.stringify(next.rows).includes('REPLAYED-HISTORY'));
    // adaptive leaves the stored level alone
    const keep = await fakeRun(temp, { thinkingLevel: 'adaptive', useResume: true, prompt: 'keep' });
    assert.equal(JSON.parse(keep.parsed.at(-1).text).effort, 'high');
    assert.deepEqual(warnings, []);
  } finally { console.warn = original; }
}));

test('ACP turn: unsupported effort only warns; Haiku, Opus and Sonnet all receive the level', async () => withState(async (temp) => {
  const warnings = [];
  const original = console.warn;
  console.warn = (message) => warnings.push(String(message));
  try {
    const none = await fakeRun(temp, { opts: { noEffort: true }, thinkingLevel: 'high', stateDir: 'noeffort' });
    assert.equal(none.parsed.at(-1).kind, 'result');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /requested high.*none/);
    for (const [i, family] of ['opus', 'sonnet', 'haiku'].entries()) {
      const run = await fakeRun(temp, { thinkingLevel: 'max', stateDir: `m${i}`, modelId: `claude-${family}-5.5`, opts: { defaultEffort: 'high' } });
      assert.equal(JSON.parse(run.parsed.at(-1).text).effort, 'max');
    }
    assert.equal(warnings.length, 1);
  } finally { console.warn = original; }
}));

test('ACP turn: MCP bridge failure or abnormal stop fails closed; a hung turn is aborted', async () => withState(async (temp) => {
  const original = console.warn;
  console.warn = () => {};
  try {
    await assert.rejects(fakeRun(temp, { opts: { mcp: 'failed' }, stateDir: 'mcp' }), /tool connection/);
    const stopped = await fakeRun(temp, { opts: { stop: 'refusal' }, stateDir: 'stop' });
    assert.match(stopped.parsed.at(-1).errorText, /refusal/);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 500);
    const started = Date.now();
    await assert.rejects(fakeRun(temp, { opts: { hang: true }, stateDir: 'hang', abortSignal: controller.signal }));
    assert.ok(Date.now() - started < 8000);
  } finally { console.warn = original; }
}));

test('OpenClaw think level maps to Kiro effort for all three models', () => {
  for (const family of ['opus', 'sonnet', 'haiku']) {
    const native = `claude-${family}-5.5`;
    for (const [level, kiro] of [['off', 'low'], ['minimal', 'low'], ['low', 'low'], ['medium', 'medium'], ['HIGH', 'high'], ['xhigh', 'xhigh'], ['max', 'max']]) {
      assert.equal(effortFor(native, level), kiro);
    }
    for (const level of ['adaptive', 'ultra', '', undefined, null, 'constructor', '__proto__']) assert.equal(effortFor(native, level), undefined);
  }
  assert.equal(effortFor('claude-unknown', 'high'), undefined);
});

test('plugin config: proxy is optional and validated; paths must be absolute', () => {
  assert.equal(resolvePluginConfig(undefined).proxy, undefined);
  assert.equal(resolvePluginConfig({ proxy: '' }).proxy, undefined);
  assert.equal(normalizeProxy('http://127.0.0.1:8080/'), 'http://127.0.0.1:8080');
  assert.equal(normalizeProxy('socks5h://proxy.example:1080'), 'socks5h://proxy.example:1080');
  for (const bad of ['127.0.0.1:8080', 'ftp://x:1', 'http://x:1/path', 'http://x:1/?a=1', 42]) assert.throws(() => normalizeProxy(bad), /proxy/);
  assert.throws(() => resolvePluginConfig({ command: 'kiro-cli' }), /absolute/);
  assert.throws(() => resolvePluginConfig({ stateDir: 'relative/dir' }), /absolute/);
  const seen = {};
  plugin.register({ pluginConfig: { command: '/opt/kiro/kiro-cli', proxy: 'http://127.0.0.1:9' },
    registerCliBackend: (x) => { seen.backend = x; }, registerProvider: (x) => { seen.provider = x; } });
  assert.equal(seen.backend.config.command, '/opt/kiro/kiro-cli');
  assert.equal(seen.backend.config.serialize, false);
});
