// Minimal local typings for the OpenClaw plugin SDK subpaths this plugin uses.
// The host provides the implementation at runtime; the published `openclaw`
// package does not ship typings for every subpath, so only what is used is
// declared here.
export interface OpenClawPluginApi {
  pluginConfig?: Record<string, unknown>;
  registerCliBackend(backend: Record<string, unknown>): void;
  registerProvider(provider: Record<string, unknown>): void;
}

export interface OpenClawPluginEntry {
  id: string;
  name: string;
  description?: string;
  register(api: OpenClawPluginApi): void;
}

export function definePluginEntry<T extends OpenClawPluginEntry>(entry: T): T;
