// Minimal local typings for `openclaw/plugin-sdk/process-runtime`.
import type { Writable } from 'node:stream';

export interface OwnedStdioProcess {
  stdin: Writable | null;
  onStdout(listener: (chunk: string | Buffer) => void): void;
  onStderr(listener: (chunk: string | Buffer) => void): void;
  wait(): Promise<{ code: number | null; signal?: string | null }>;
  kill(signal?: NodeJS.Signals): void;
}

export interface OwnedStdioProcessOptions {
  argv: string[];
  argv0?: string;
  cwd: string;
  env: Record<string, string>;
  exactEnv?: boolean;
  abortSignal?: AbortSignal;
  terminateOnHostLoss?: boolean;
}

export function createOwnedStdioProcess(options: OwnedStdioProcessOptions): Promise<OwnedStdioProcess>;
export function closeOwnedStdioProcess(child: OwnedStdioProcess, options?: { graceMs?: number }): Promise<void>;
