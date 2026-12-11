import { accessSync, constants } from 'node:fs';
import { definePluginEntry, type OpenClawPluginApi } from 'openclaw/plugin-sdk/plugin-entry';
import { resolvePluginConfig, type KiroPluginConfig } from './config.js';
import { KiroError } from './errors.js';
import { parseJsonlEvent } from './jsonl.js';
import { NATIVE_MODELS } from './models.js';
import { BASE_ARGS, runKiro, type ExecContext } from './transport.js';

const PROVIDER_ID = 'kiro';
const PLUGIN_ID = 'kiro-cli';
const HOST_OWNED_TOOLS = Object.freeze(['ls', 'read', 'write', 'edit', 'apply_patch', 'exec', 'process']);
type CliBackend = Parameters<OpenClawPluginApi['registerCliBackend']>[0];

export interface BuildOptions extends Partial<KiroPluginConfig> {
  waits?: { effortMs: number; mcpMs: number };
}

function nativeLoginMarker(command: string) {
  try { accessSync(command, constants.X_OK); } catch { return undefined; }
  // Not a secret and never forwarded to Kiro. kiro-cli validates its own login.
  return { apiKey: 'openclaw:kiro-cli-native-auth', source: 'Kiro CLI native login', mode: 'api-key',
    nativeAuth: { runtime: PROVIDER_ID, mode: 'api-key', display: { kind: 'native' } } } as const;
}

export function buildBackend(options: BuildOptions = {}) {
  const settings = { ...resolvePluginConfig(undefined), ...options };
  return {
    id: PROVIDER_ID,
    modelProvider: PROVIDER_ID,
    // The host supplies the loopback MCP config and the per-turn grant in
    // argv/env; Kiro never receives Codex options or token values in argv.
    bundleMcp: true,
    bundleMcpMode: 'codex-config-overrides',
    nativeToolMode: 'selectable',
    // OpenClaw owns these tools and applies its tool policy through the MCP bridge.
    // The host only uses this list with execution-args enforcement.
    hostOwnedTools: HOST_OWNED_TOOLS,
    toolAvailabilityEnforcement: 'execution-args',
    resolveManagedNativeTools: () => [],
    sideQuestionToolMode: 'disabled',
    ownsNativeCompaction: false,
    subscriptionAuthDispatch: false,
    autoSelectAuthProfile: false,
    config: {
      command: settings.command,
      // Fail closed if a generic subprocess path ever runs these args instead
      // of the registered execution callback.
      args: [...BASE_ARGS, '--openclaw-kiro-managed-transport-only'],
      resumeArgs: [...BASE_ARGS, '--openclaw-kiro-managed-transport-only', '--resume-id', '{sessionId}'],
      input: 'stdin',
      modelArg: '--model',
      modelAliases: NATIVE_MODELS,
      output: 'jsonl',
      resumeOutput: 'jsonl',
      sessionMode: 'existing',
      sessionIdFields: ['sessionId'],
      systemPromptWhen: 'always',
      freshSessionRecovery: 'invalidated-only',
      reseedFromRawTranscriptWhenUncompacted: false,
      // Must stay false: for non-Claude backends `serialize` puts every Kiro
      // conversation into one shared queue, so one long turn blocks all others.
      serialize: false,
    },
    parseJsonlEvent,
    resolveExecutionArgs(ctx) {
      // Kiro has no native tools to enable; keep the host's argv and MCP projection intact.
      if (ctx.toolAvailability?.native?.length) throw new KiroError('Kiro does not accept native action tools.');
      return [...ctx.baseArgs];
    },
    async prepareExecution(ctx: { authProfileId?: string; toolAvailability?: { native: readonly string[] }; thinkingLevel?: unknown }) {
      if (ctx.authProfileId) throw new KiroError('Kiro uses its own native login and does not accept an OpenClaw auth profile.');
      if (ctx.toolAvailability?.native?.length) throw new KiroError('Kiro does not accept native action tools.');
      return {
        toolAvailabilityEnforced: true as const,
        execute: (execCtx: ExecContext) => runKiro(execCtx, { ...settings, thinkingLevel: ctx.thinkingLevel }),
      };
    },
  } satisfies CliBackend;
}

export default definePluginEntry({
  id: PLUGIN_ID,
  name: 'Kiro',
  description: 'Run Kiro CLI models in OpenClaw with native Kiro login and OpenClaw tools only.',
  register(api) {
    const settings = resolvePluginConfig(api.pluginConfig);
    api.registerCliBackend(buildBackend(settings));
    api.registerProvider({
      id: PROVIDER_ID,
      label: 'Kiro',
      auth: [],
      resolveSyntheticAuth: () => nativeLoginMarker(settings.command),
      prepareSyntheticAuth: async () => nativeLoginMarker(settings.command),
    });
  },
});
