// Normalizes the plugin's internal event rows for OpenClaw. Never grants tool permission.
const sessionIdPattern = /^sess_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
type Rec = Record<string, unknown>;
const text = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined;
const record = (value: unknown): Rec | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Rec : undefined;
const session = (value: unknown): string | undefined => {
  const id = text(value);
  return id && sessionIdPattern.test(id) ? id : undefined;
};

export type ParsedEvent =
  | { kind: 'result'; errorText: string }
  | { kind: 'result'; text: string | undefined; sessionId: string | undefined }
  | { kind: 'sessionId'; sessionId: string }
  | { kind: 'text' | 'thinking'; text: string }
  | { kind: 'toolStart'; toolCallId: string; name: string; args: Rec | undefined }
  | { kind: 'toolResult'; toolCallId: string; name: string | undefined; isError: boolean };

function decode(line: string): Rec | undefined {
  try { return record(JSON.parse(line)); } catch { return undefined; }
}

function publicError(data: Rec): string {
  const message = typeof data.message === 'string' ? data.message : '';
  if (data.errorType === 'AccessDeniedError' || /bearer token|\b403\b/i.test(message)) {
    return 'Kiro rejected the request (403 / AccessDenied). Check your Kiro login and network route (see the plugin README on proxies).';
  }
  const stage = typeof data.stage === 'string' && /^[a-z_-]{1,40}$/i.test(data.stage) ? data.stage : 'unknown';
  const type = typeof data.errorType === 'string' && /^[a-z_][a-z0-9_]{0,127}$/i.test(data.errorType) ? ` / ${data.errorType}` : '';
  return `Kiro run failed (${stage}${type}).`;
}

function toolUpdate(update: Rec): ParsedEvent | null {
  const toolCallId = text(update.toolCallId);
  if (!toolCallId) return null;
  if (update.sessionUpdate === 'tool_call') {
    return { kind: 'toolStart', toolCallId, name: text(update.title) ?? 'Kiro tool', args: record(update.rawInput) };
  }
  if (!['completed', 'failed', 'cancelled'].includes(String(update.status))) return null;
  return { kind: 'toolResult', toolCallId, name: text(update.title), isError: update.status !== 'completed' };
}

function sessionUpdate(value: unknown): ParsedEvent | null {
  const update = record(value);
  if (!update) return null;
  const subtype = update.sessionUpdate;
  if (subtype === 'tool_call' || subtype === 'tool_call_update') return toolUpdate(update);
  const chunk = text(record(update.content)?.text);
  if (!chunk) return null;
  if (subtype === 'agent_message_chunk') return { kind: 'text', text: chunk };
  if (subtype === 'agent_thought_chunk') return { kind: 'thinking', text: chunk };
  return null;
}

export function parseJsonlEvent(line: string): ParsedEvent | null {
  const event = decode(line);
  if (event?.type === 'result') {
    const error = text(event.kiroError);
    if (error) return { kind: 'result', errorText: error };
    const done = record(event.kiroFinished);
    return done ? { kind: 'result', text: text(done.finalText), sessionId: session(done.sessionId) } : null;
  }
  const data = record(event?.data);
  if (!event || !data) return null;
  const sessionId = session(data.sessionId);
  switch (event.type) {
    case 'sandboxStatus': return sessionId ? { kind: 'sessionId', sessionId } : null;
    case 'sessionUpdate': return sessionUpdate(data.update);
    case 'runError': return { kind: 'result', errorText: publicError(data) };
    case 'runFinished':
      if (data.status !== 'success') return { kind: 'result', errorText: publicError(data) };
      return { kind: 'result', text: text(data.finalText), sessionId };
    default: return null;
  }
}

/** Kiro bills in credits, not tokens. Kept separate from OpenClaw token usage. */
export function readKiroMetering(line: string): { sessionId?: string; credits?: number; contextUsagePercentage?: number } | null {
  const event = decode(line);
  if (event?.type !== 'metadata') return null;
  const data = record(event.data);
  if (!data) return null;
  const usage = Array.isArray(data.meteringUsage) ? data.meteringUsage as Array<{ unit?: unknown; value?: unknown }> : [];
  const values = usage.filter((x) => x?.unit === 'credit' && typeof x.value === 'number' && Number.isFinite(x.value) && x.value >= 0)
    .map((x) => x.value as number);
  const ctx = data.contextUsagePercentage;
  return {
    sessionId: session(data.sessionId),
    credits: values.length ? values.reduce((sum, value) => sum + value, 0) : undefined,
    contextUsagePercentage: typeof ctx === 'number' && Number.isFinite(ctx) ? ctx : undefined,
  };
}
