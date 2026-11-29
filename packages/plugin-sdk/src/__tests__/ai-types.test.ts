/**
 * Type-level checks for PluginAiApi. `forRequest` was added after plugins
 * had already implemented this interface (test doubles), so it must stay
 * optional: an implementation without it still compiles.
 */
import { describe, it, expect, expectTypeOf } from 'vitest';
import type { PluginAgent } from '../types/agent';
import type { PluginAiApi, PluginRequestCaller } from '../types/ai';

describe('PluginAiApi', () => {
  it('an implementation without forRequest is still a PluginAiApi', () => {
    const agent = {} as PluginAgent;
    const older: PluginAiApi = {
      agent: () => agent,
      forUser: () => agent,
      listTiers: () => [],
    };
    expect(older.forRequest).toBeUndefined();
  });

  it('forRequest is optional and returns an agent for the request', () => {
    expectTypeOf<undefined>().toMatchTypeOf<PluginAiApi['forRequest']>();
    expectTypeOf<NonNullable<PluginAiApi['forRequest']>>().parameter(0).toEqualTypeOf<{ authUser?: PluginRequestCaller }>();
    expectTypeOf<NonNullable<PluginAiApi['forRequest']>>().returns.toEqualTypeOf<PluginAgent>();
  });
});
