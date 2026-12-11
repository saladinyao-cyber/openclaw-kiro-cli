/** Errors surfaced to OpenClaw users. Messages are plain English and never include secrets. */
export class KiroError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KiroError';
  }
}

export const NOT_SENT = 'The prompt was not sent.';

export function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error ? String((error as { code: unknown }).code) : undefined;
}
