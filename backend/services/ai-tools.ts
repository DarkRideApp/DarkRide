import type { AiToolDefinition } from '../../shared/types/ai-chat';
import type { AiToolRegistry as IAiToolRegistry } from '@darkrideapp/plugin-sdk';
import { scopeMatches } from '../auth/scope-matcher';
import { ADMIN_SCOPE } from '../auth/bearer';

/**
 * Who is calling a tool. Only the MCP layer supplies this today; callers that
 * do not (the in-app agent, automations, POST /v1/tools/:name) leave it unset,
 * so a tool that needs an identity must refuse to run without one.
 */
export interface ToolCaller {
  userId: number;
  username: string;
  via: string;
  effectiveScopes: Set<string>;
  /** A server-minted internal key (see AuthUser.internal). */
  internal?: boolean;
}

/** Second argument to `execute`; present only when the caller is known. */
export interface ToolExecContext {
  caller: ToolCaller;
}

/** Tool registration: schema + execute function */
export interface AiToolRegistration extends AiToolDefinition {
  execute: (params: any, ctx?: ToolExecContext) => Promise<any>;
  /**
   * Scope required to use this tool. If unset, browser sessions and internal
   * callers may use it, and API keys and OAuth tokens need `core.admin:*`
   * (callers pass `mayUseUnscoped: false` for those).
   */
  requiredScope?: string;
  /**
   * The tool checks the caller's scopes itself on every call (it needs a
   * caller identity to run), so it counts as scoped for the rule above.
   */
  checksScopeItself?: boolean;
  /** When true, the agent must get user confirmation before executing this tool. */
  requiresConfirmation?: boolean;
  /**
   * Whether this tool is safe for automated/unattended runs (e.g. APK analysis,
   * diff summaries). Defaults to true. Set to false for tools that execute code
   * on devices — those should only be available in interactive user chat sessions.
   */
  allowUnattended?: boolean;
  /**
   * Offered only over MCP. Such a tool needs a caller identity (it acts as the
   * caller, through the caller's own scopes), which the in-app agent,
   * automations and POST /v1/tools/:name do not supply. Listings leave it out
   * unless asked with `includeMcpOnly`, and running it without a caller throws.
   */
  mcpOnly?: boolean;
  /**
   * MCP tool annotations (hints to the client, not enforced). When unset, MCP
   * sends `destructiveHint: true` for a tool that `requiresConfirmation`.
   */
  annotations?: ToolAnnotations;
}

/** The MCP spec's tool annotation hints. */
export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/**
 * Registry for AI tools, keyed by name with context-based lookup.
 *
 * Every call to `getToolDefinitions` / `getToolDefinitionsForContexts`
 * automatically appends the `request_tools` meta-tool so the LLM can
 * discover additional contexts at runtime.
 */
export class AiToolRegistry implements IAiToolRegistry {
  private tools = new Map<string, AiToolRegistration>();

  /** Register a tool (overwrites if name already exists). */
  register(tool: AiToolRegistration): void {
    this.tools.set(tool.name, tool);
  }

  /** Return full registrations whose context array includes `context`. */
  getToolsForContext(context: string): AiToolRegistration[] {
    const result: AiToolRegistration[] = [];
    for (const tool of this.tools.values()) {
      if (tool.context.includes(context)) {
        result.push(tool);
      }
    }
    return result;
  }

  /**
   * Return schema-only definitions (no `execute`) for a single context,
   * plus the `request_tools` meta-tool.
   */
  getToolDefinitions(context: string): AiToolDefinition[] {
    const defs = this.getToolsForContext(context).map(stripExecute);
    defs.push(this.buildRequestToolsDef());
    return defs;
  }

  /**
   * Return deduplicated schema-only definitions for multiple contexts,
   * plus the `request_tools` meta-tool.
   */
  getToolDefinitionsForContexts(contexts: string[]): AiToolDefinition[] {
    const seen = new Set<string>();
    const defs: AiToolDefinition[] = [];

    for (const ctx of contexts) {
      for (const tool of this.getToolsForContext(ctx)) {
        if (!seen.has(tool.name)) {
          seen.add(tool.name);
          defs.push(stripExecute(tool));
        }
      }
    }

    defs.push(this.buildRequestToolsDef());
    return defs;
  }

  /** Every distinct tool the given scopes may run (all tools when `userScopes` is unset), without `execute`. */
  listTools(userScopes?: Set<string>, mayUseUnscoped = true, includeMcpOnly = false): Array<{ name: string; description: string; contexts: string[] }> {
    const tools: Array<{ name: string; description: string; contexts: string[] }> = [];
    for (const tool of this.tools.values()) {
      if (!this.toolPassesFilter(tool, userScopes, undefined, mayUseUnscoped, includeMcpOnly)) continue;
      tools.push({ name: tool.name, description: tool.description, contexts: tool.context });
    }
    return tools;
  }

  /** MCP annotations for a tool: its own, else `destructiveHint` when it asks first, else none. */
  annotationsFor(name: string): ToolAnnotations | undefined {
    const tool = this.tools.get(name);
    if (!tool) return undefined;
    if (tool.annotations) return tool.annotations;
    return tool.requiresConfirmation ? { readOnlyHint: false, destructiveHint: true } : undefined;
  }

  /** Check if a tool requires user confirmation. */
  requiresConfirmation(name: string): boolean {
    return this.tools.get(name)?.requiresConfirmation === true;
  }

  /**
   * Throw unless `userScopes` covers the tool's required scope. A tool with
   * none passes, except when `mayUseUnscoped` is false (API keys and OAuth
   * tokens without `core.admin:*`).
   */
  assertScope(name: string, userScopes: Set<string>, mayUseUnscoped = true): void {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new Error(`Unknown tool: ${name}`);
    }
    if (tool.requiredScope && !scopeMatches(userScopes, tool.requiredScope)) {
      throw new Error(`Insufficient scope: ${tool.requiredScope} required for tool ${name}`);
    }
    if (!tool.requiredScope && !tool.checksScopeItself && !mayUseUnscoped) {
      throw new Error(`Insufficient scope: ${ADMIN_SCOPE} required for tool ${name}`);
    }
  }

  /**
   * Execute a registered tool by name.
   * When `userScopes` is provided, the tool's `requiredScope` is checked first.
   * When `unattended` is true, tools with `allowUnattended: false` are blocked.
   * When `caller` is provided it is passed to the tool as `execute(params, { caller })`;
   * without it the tool is called with `params` alone, as before.
   * Throws if the tool is unknown, blocked, or the user lacks the required scope.
   */
  async executeTool(
    name: string,
    params: any,
    userScopes?: Set<string>,
    unattended?: boolean,
    caller?: ToolCaller,
    mayUseUnscoped = true,
  ): Promise<any> {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new Error(`Unknown tool: ${name}`);
    }
    if (userScopes) this.assertScope(name, userScopes, mayUseUnscoped);
    else if (!mayUseUnscoped) this.assertScope(name, new Set(), false);
    if (unattended && tool.allowUnattended === false) {
      throw new Error(`Tool ${name} is not available in unattended mode`);
    }
    if (tool.mcpOnly && !caller) {
      throw new Error(`Tool ${name} is only available over MCP: it acts as the calling user and needs their identity`);
    }
    return caller ? tool.execute(params, { caller }) : tool.execute(params);
  }

  /** Return every unique context string across all registered tools. */
  listContexts(): string[] {
    const contexts = new Set<string>();
    for (const tool of this.tools.values()) {
      for (const ctx of tool.context) {
        contexts.add(ctx);
      }
    }
    return [...contexts];
  }

  /**
   * Return contexts that have at least one tool accessible given the filter options.
   */
  listAccessibleContexts(userScopes?: Set<string>, unattended?: boolean, mayUseUnscoped = true, includeMcpOnly = false): string[] {
    const contexts = new Set<string>();
    for (const tool of this.tools.values()) {
      if (!this.toolPassesFilter(tool, userScopes, unattended, mayUseUnscoped, includeMcpOnly)) continue;
      for (const ctx of tool.context) {
        contexts.add(ctx);
      }
    }
    return [...contexts];
  }

  /**
   * Return schema-only definitions for a single context, filtered by user scopes
   * and unattended mode. Plus the `request_tools` meta-tool.
   */
  getToolDefinitionsForUser(context: string, userScopes?: Set<string>, unattended?: boolean, mayUseUnscoped = true): AiToolDefinition[] {
    const tools = this.getToolsForContext(context);
    const filtered = tools.filter(t => this.toolPassesFilter(t, userScopes, unattended, mayUseUnscoped, false));
    const defs = filtered.map(stripExecute);
    defs.push(this.buildRequestToolsDef(userScopes, unattended, mayUseUnscoped));
    return defs;
  }

  /**
   * Return deduplicated schema-only definitions for multiple contexts,
   * filtered by user scopes and unattended mode, plus the `request_tools` meta-tool.
   */
  getToolDefinitionsForContextsForUser(contexts: string[], userScopes?: Set<string>, unattended?: boolean, mayUseUnscoped = true, includeMcpOnly = false): AiToolDefinition[] {
    const seen = new Set<string>();
    const defs: AiToolDefinition[] = [];

    for (const ctx of contexts) {
      for (const tool of this.getToolsForContext(ctx)) {
        if (seen.has(tool.name)) continue;
        if (!this.toolPassesFilter(tool, userScopes, unattended, mayUseUnscoped, includeMcpOnly)) continue;
        seen.add(tool.name);
        defs.push(stripExecute(tool));
      }
    }

    defs.push(this.buildRequestToolsDef(userScopes, unattended, mayUseUnscoped, includeMcpOnly));
    return defs;
  }

  /** Check if a tool passes scope, unattended and MCP-only filters. */
  private toolPassesFilter(tool: AiToolRegistration, userScopes?: Set<string>, unattended?: boolean, mayUseUnscoped = true, includeMcpOnly = false): boolean {
    if (tool.mcpOnly && !includeMcpOnly) return false;
    if (userScopes && tool.requiredScope && !scopeMatches(userScopes, tool.requiredScope)) return false;
    if (!tool.requiredScope && !tool.checksScopeItself && !mayUseUnscoped) return false;
    if (unattended && tool.allowUnattended === false) return false;
    return true;
  }

  // ── private ──────────────────────────────────────────────────────

  private buildRequestToolsDef(userScopes?: Set<string>, unattended?: boolean, mayUseUnscoped = true, includeMcpOnly = false): AiToolDefinition {
    const contexts = this.listAccessibleContexts(userScopes, unattended, mayUseUnscoped, includeMcpOnly);
    return {
      name: 'request_tools',
      description:
        `Request tools from additional contexts. Available contexts: ${JSON.stringify(contexts)}`,
      inputSchema: {
        type: 'object',
        properties: {
          contexts: {
            type: 'array',
            items: { type: 'string' },
          },
        },
        required: ['contexts'],
      },
      context: [],
    };
  }
}

/** Strip the `execute` property, returning a plain AiToolDefinition. */
function stripExecute(tool: AiToolRegistration): AiToolDefinition {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    context: tool.context,
  };
}
