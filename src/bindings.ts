import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { KiroError, NOT_SENT, errorCode } from './errors.js';
import { assertNativeSessionId, privateSessionCwd } from './session-policy.js';

async function mkdirPrivate(path: string): Promise<void> {
  try { await mkdir(path, { mode: 0o700, recursive: false }); } catch (error) { if (errorCode(error) !== 'EEXIST') throw error; }
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) {
    throw new KiroError('The Kiro state root is not an owner-only (0700) directory.');
  }
}

export interface Binding {
  cwd: string;
  bind(id: string): Promise<void>;
  discard(): Promise<void>;
}

/**
 * Maps an OpenClaw conversation to one private Kiro working directory.
 * A new conversation gets a random directory; resume reuses the bound one.
 */
export async function resolveBinding(root: string, workspace: string, resumeId?: string): Promise<Binding> {
  await mkdirPrivate(root);
  const key = resumeId ? assertNativeSessionId(resumeId) : undefined;
  const fileFor = (id: string) => join(root, `${assertNativeSessionId(id)}.json`);
  let nonce: string = randomUUID();
  if (key) {
    const file = fileFor(key);
    const info = await lstat(file).catch((error: unknown) => {
      if (errorCode(error) === 'ENOENT') throw new KiroError(`No Kiro binding found for this conversation. Start a new conversation. ${NOT_SENT}`);
      throw error;
    });
    if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 || info.size > 4096 || (info.mode & 0o777) !== 0o600) {
      throw new KiroError(`The Kiro binding file has an unsafe format or permissions. ${NOT_SENT}`);
    }
    const bound = JSON.parse(await readFile(file, 'utf8')) as { workspace?: unknown; nonce?: unknown };
    if (bound.workspace !== resolve(workspace) || typeof bound.nonce !== 'string' || !/^[0-9a-f-]{36}$/.test(bound.nonce)) {
      throw new KiroError(`The Kiro binding belongs to a different workspace. ${NOT_SENT}`);
    }
    nonce = bound.nonce;
  }
  const cwd = await privateSessionCwd(root, nonce);
  return {
    cwd,
    async bind(id: string) {
      if (id === key) return;
      if (key) throw new KiroError('Kiro returned a different session id on resume.');
      await writeFile(fileFor(id), JSON.stringify({ workspace: resolve(workspace), nonce }), { mode: 0o600, flag: 'wx' });
    },
    // Only removes a directory this run created for a new conversation and never bound.
    async discard() {
      if (key) return;
      await rm(cwd, { recursive: true, force: true });
    },
  };
}
