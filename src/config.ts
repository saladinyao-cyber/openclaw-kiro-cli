import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { KiroError } from './errors.js';

export const DEFAULT_COMMAND = join(homedir(), '.local/bin/kiro-cli');
export const DEFAULT_STATE = join(homedir(), '.openclaw/kiro-cli');
const PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:']);

export interface KiroPluginConfig {
  /** Absolute path to the kiro-cli executable. */
  command: string;
  /** Proxy URL for the Kiro subprocess only. Undefined = connect directly. */
  proxy?: string;
  /** Private state root for per-conversation Kiro directories. */
  stateRoot: string;
}

function absolutePath(value: unknown, name: string, fallback: string): string {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string' || !isAbsolute(value)) throw new KiroError(`kiro-cli plugin config: "${name}" must be an absolute path.`);
  return value;
}

export function normalizeProxy(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  let url: URL | undefined;
  try { url = typeof value === 'string' ? new URL(value) : undefined; } catch { url = undefined; }
  if (!url || !PROXY_PROTOCOLS.has(url.protocol) || !url.hostname || url.pathname.replace(/\/$/, '') !== '' || url.search || url.hash) {
    throw new KiroError('kiro-cli plugin config: "proxy" must be a URL such as http://127.0.0.1:8080 (http, https, socks5 or socks5h).');
  }
  return String(value).replace(/\/$/, '');
}

export function resolvePluginConfig(raw: Record<string, unknown> | undefined): KiroPluginConfig {
  const source = raw ?? {};
  return {
    command: absolutePath(source.command, 'command', DEFAULT_COMMAND),
    proxy: normalizeProxy(source.proxy),
    stateRoot: absolutePath(source.stateDir, 'stateDir', DEFAULT_STATE),
  };
}
