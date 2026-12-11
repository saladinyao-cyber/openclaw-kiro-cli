/**
 * OpenClaw model id -> Kiro native model id. OpenClaw model ids cannot contain
 * the dot Kiro uses, so `claude-opus-5-5` maps to `claude-opus-5.5`.
 */
export const NATIVE_MODELS: Readonly<Record<string, string>> = Object.freeze({
  'claude-opus-5-5': 'claude-opus-5.5',
  'claude-sonnet-5-5': 'claude-sonnet-5.5',
  'claude-haiku-5-5': 'claude-haiku-5.5',
});

export const KNOWN_NATIVE_MODELS: readonly string[] = Object.freeze(Object.values(NATIVE_MODELS));

/** OpenClaw thinking level -> Kiro `effortLevel` (low/medium/high/xhigh/max). */
const EFFORT_LEVELS: Readonly<Record<string, string>> = Object.freeze({
  off: 'low', minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max',
});

/**
 * Returns the Kiro effort level for an OpenClaw thinking level, or undefined
 * for `adaptive` and unknown levels (Kiro then keeps the session's own level).
 */
export function effortFor(model: string, thinkingLevel: unknown): string | undefined {
  const key = String(thinkingLevel ?? '').toLowerCase();
  return KNOWN_NATIVE_MODELS.includes(model) && Object.hasOwn(EFFORT_LEVELS, key) ? EFFORT_LEVELS[key] : undefined;
}
