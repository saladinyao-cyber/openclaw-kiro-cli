// Offline checks that run before any prompt is sent. The live ACP connection
// must also confirm the exact agent, model and native session.
import { createHash } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { KiroError, NOT_SENT, errorCode } from './errors.js';

const nativeId = /^sess_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

async function assertPrivateDirectory(path: string): Promise<void> {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700 ||
      await realpath(path) !== path) {
    throw new KiroError('The Kiro session directory must be a real, owner-only (0700) directory and must not go through a symlink.');
  }
}

export async function privateSessionCwd(root: string, hostSessionId: string): Promise<string> {
  if (!isAbsolute(root) || !hostSessionId || typeof hostSessionId !== 'string') {
    throw new KiroError('Missing the Kiro state root or the OpenClaw session id.');
  }
  const base = resolve(root);
  await assertPrivateDirectory(base);
  const name = createHash('sha256').update(hostSessionId, 'utf8').digest('hex');
  const cwd = join(base, name);
  try { await mkdir(cwd, { mode: 0o700 }); } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
  }
  await assertPrivateDirectory(cwd);
  return cwd;
}

interface SessionListRow { cwd?: unknown; complete?: unknown; sessions?: unknown }

export function assertResumeInCwd(rawList: string, cwd: string, requestedId: string | undefined): void {
  if (!nativeId.test(requestedId ?? '')) throw new KiroError(`Invalid Kiro session id for resume. ${NOT_SENT}`);
  let rows: unknown;
  try { rows = JSON.parse(rawList); } catch { throw new KiroError(`Kiro returned a session list that is not JSON. ${NOT_SENT}`); }
  // `--list-sessions` also returns account-wide cloud sessions (cwd ""), so the
  // list is not one row per directory. Only the row for this exact private
  // directory counts; other rows are ignored and never searched for the id.
  const own = Array.isArray(rows) ? (rows as SessionListRow[]).filter((row) => row?.cwd === cwd) : [];
  const sessions = own[0]?.sessions;
  if (own.length !== 1 || own[0]?.complete !== true || !Array.isArray(sessions)) {
    throw new KiroError(`Kiro did not return a complete session list for this private directory. ${NOT_SENT}`);
  }
  if (sessions.filter((item: { sessionId?: unknown } | null) => item?.sessionId === requestedId).length !== 1) {
    throw new KiroError(`This Kiro session is not in the private directory or no longer exists. Start a new conversation. ${NOT_SENT}`);
  }
}

export interface TurnIdentity { model?: unknown; mode?: unknown; sessionId?: unknown }
export interface ExpectedIdentity { model: string; mode: string; sessionId?: string }

export function assertNativeTurnIdentity({ model, mode, sessionId }: TurnIdentity, expected: ExpectedIdentity, knownModels: readonly string[]): void {
  if (!knownModels.includes(expected.model) || model !== expected.model) {
    throw new KiroError(`Kiro selected a different model than OpenClaw requested (got ${String(model).slice(0, 40)}, requested ${String(expected.model).slice(0, 40)}).`);
  }
  if (typeof expected.mode !== 'string' || !expected.mode || mode !== expected.mode) {
    throw new KiroError('Kiro did not keep the restricted OpenClaw agent mode.');
  }
  if (typeof sessionId !== 'string' || !nativeId.test(sessionId) || (expected.sessionId !== undefined && sessionId !== expected.sessionId)) {
    throw new KiroError('Kiro returned a session id that does not match the binding.');
  }
}

export function assertNativeSessionId(id: unknown): string {
  if (typeof id !== 'string' || !nativeId.test(id)) throw new KiroError('Invalid Kiro session id.');
  return id;
}
