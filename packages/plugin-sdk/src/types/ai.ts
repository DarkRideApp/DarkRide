import type { PluginAgent } from './agent';

export interface PluginAiTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  context: string[];
  execute: (params: any) => Promise<unknown>;
  /**
   * Scope a caller needs to run this tool, e.g. `plugin.<name>:read`. Without
   * one, API keys and OAuth tokens may run the tool only with `core.admin:*`.
   */
  requiredScope?: string;
}

export interface PluginAiContext {
  id: string;
  label: string;
  tools: string[];
}

export interface PluginAiTierInfo {
  name: string;
  sortOrder: number;
  isHardcoded: boolean;
  enabledModelCount: number;
}

/** The caller fields `forRequest` reads from `req.authUser`. */
export interface PluginRequestCaller {
  userId: number;
  via: string;
  effectiveScopes: ReadonlySet<string>;
  internal?: boolean;
}

export interface PluginAiApi {
  /**
   * Run AI as this plugin's system identity, with the plugin's declared
   * `aiScopes`. It is not tied to any caller, so the rule for token callers
   * does not apply to it.
   * Pass { tier } to pick a specific tier (default: 'High').
   */
  agent(options?: { tier?: string }): PluginAgent;

  /**
   * Run AI on behalf of the user who made this request. Use this in endpoint
   * and route code. Scopes = the user's live scopes ∩ this plugin's
   * `aiScopes`. Throws `Authentication required` without a caller, and
   * `Insufficient scope` (a `ctx.api()` endpoint answers 403) when the caller
   * is an API key or OAuth token without `core.admin:*`. The caller is read
   * from `req.authUser`, so it holds wherever the call is made.
   *
   * Optional in the type so existing `PluginAiApi` implementations (test
   * doubles, older hosts) still compile: hosts from SDK 1.9.0 provide it.
   * Check for it before calling, e.g. `if (!ctx.ai.forRequest) throw ...`.
   */
  forRequest?(req: { authUser?: PluginRequestCaller }, options?: { tier?: string }): PluginAgent;

  /**
   * Run AI on behalf of a user, for jobs and other code with no request.
   * Scopes = the user's live scopes ∩ this plugin's `aiScopes`. It checks
   * the caller recorded for the current async chain, which a request handler
   * can lose (body parsers, `req.on('end')`, queued work), so endpoint code
   * should use `forRequest(req)` instead.
   */
  forUser(userId: number, options?: { tier?: string }): PluginAgent;

  /**
   * List all configured tiers. Most plugins should use the shared
   * <TierPicker /> component instead — this is for unusual cases where
   * a plugin backend needs to make tier-aware decisions directly.
   */
  listTiers(): PluginAiTierInfo[];
}
