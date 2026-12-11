import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { KiroError, errorCode } from './errors.js';

export const AGENT = 'openclaw';
export const LOOPBACK_URL = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/mcp$/;
const TOKEN_ENV = 'OPENCLAW_MCP_TOKEN';
const CAPTURE_ENV = 'OPENCLAW_MCP_CLI_CAPTURE_KEY';

export interface Bridge {
  url: string;
  enabledTools: string[];
  disabledTools: string[];
  capture: boolean;
}

/**
 * Narrow decoder for OpenClaw's `codex-config-overrides` MCP projection. This is
 * not a general TOML parser: other servers, literal headers, extra transports
 * and unknown fields are rejected.
 */
export function readOpenClawBridge(args: readonly string[], env: Record<string, string | undefined>, required: boolean): Bridge | undefined {
  if (!required) return undefined;
  const entries = args.filter((arg, i) => args[i - 1] === '-c' && arg.startsWith('mcp_servers='));
  const table = entries.length === 1 ? /^mcp_servers=\{ openclaw = \{ (.*) \} \}$/.exec(entries[0] ?? '') : null;
  if (!table || !env[TOKEN_ENV]) throw new KiroError('Kiro needs exactly one host-granted OpenClaw MCP loopback connection.');
  const fields = /^url = "(http:\/\/127\.0\.0\.1:[0-9]+\/mcp)"(?:, (.*))?$/.exec(table[1] ?? '');
  const url = fields?.[1];
  if (!fields || !url || !LOOPBACK_URL.test(url) || Number(new URL(url).port) > 65535) {
    throw new KiroError('Kiro refused an MCP address it cannot verify as OpenClaw loopback.');
  }
  const data = new Map<string, string>();
  const rule = /^(bearer_token_env_var|env_http_headers|default_tools_approval_mode|enabled_tools|disabled_tools) = ("[A-Za-z0-9_-]+"|\{ x-openclaw-cli-capture-key = "OPENCLAW_MCP_CLI_CAPTURE_KEY" \}|\[(?:"[A-Za-z0-9_-]+"(?:, )?)*\])(?:, |$)/;
  let rest = fields[2] ?? '';
  while (rest) {
    const match = rule.exec(rest);
    if (!match || !match[1] || match[2] === undefined || data.has(match[1])) throw new KiroError('Kiro refused an unsupported MCP projection.');
    data.set(match[1], match[2]);
    rest = rest.slice(match[0].length);
  }
  if (data.get('bearer_token_env_var') !== `"${TOKEN_ENV}"`) throw new KiroError('Kiro refused an MCP grant that is not the per-turn token.');
  if (env[CAPTURE_ENV] && !data.has('env_http_headers')) throw new KiroError('The MCP projection is missing the turn capture header.');
  return {
    url,
    enabledTools: JSON.parse(data.get('enabled_tools') ?? '[]') as string[],
    disabledTools: JSON.parse(data.get('disabled_tools') ?? '[]') as string[],
    capture: data.has('env_http_headers') && Boolean(env[CAPTURE_ENV]),
  };
}

/** Kiro agent profile: OpenClaw MCP tools only, every built-in capability denied. */
export function createAgent(prompt: string, bridge: Bridge | undefined): Record<string, unknown> {
  const headers: Record<string, string> = { Authorization: 'Bearer ${OPENCLAW_MCP_TOKEN}' };
  if (bridge?.capture) headers['x-openclaw-cli-capture-key'] = '${OPENCLAW_MCP_CLI_CAPTURE_KEY}';
  return {
    name: AGENT,
    description: 'OpenClaw guarded tools only',
    prompt,
    tools: !bridge ? [] : bridge.enabledTools.length ? bridge.enabledTools.map((name) => `@${AGENT}/${name}`) : [`@${AGENT}`],
    includeMcpJson: false,
    includePowers: false,
    resources: [],
    permissions: { rules: [{ capability: 'builtin', effect: 'deny' }] },
    mcpServers: bridge ? { [AGENT]: { url: bridge.url, headers, disabledTools: bridge.disabledTools } } : {},
  };
}

export async function saveAgent(cwd: string, prompt: string, bridge: Bridge | undefined): Promise<void> {
  const root = join(cwd, '.kiro');
  const agents = join(root, 'agents');
  for (const dir of [root, agents]) {
    try { await mkdir(dir, { mode: 0o700 }); } catch (error) { if (errorCode(error) !== 'EEXIST') throw error; }
    const info = await lstat(dir);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) {
      throw new KiroError('The Kiro agent directory is not a private, non-symlinked directory.');
    }
  }
  const file = join(agents, `${AGENT}.json`);
  const body = `${JSON.stringify(createAgent(prompt, bridge))}\n`;
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 || (info.mode & 0o777) !== 0o600) {
      throw new KiroError('The Kiro agent file must be an owner-only regular file.');
    }
    // Unchanged profile: leave the file alone so Kiro can keep its prompt cache.
    if (await readFile(file, 'utf8') === body) return;
  } catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
  const tempfile = join(agents, `.${randomUUID()}.staging`);
  await writeFile(tempfile, body, { flag: 'wx', mode: 0o600 });
  try { await rename(tempfile, file); } catch (error) { await unlink(tempfile); throw error; }
}
