import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema';
import { AutomationRunner } from './automation-runner';
import { AutomationCompiler } from './automation-compiler';
import { PythonBridgeManager } from './python-bridge';
import { TrafficHookRegistry } from './traffic-hook-registry';
import { AiToolRegistry } from './ai-tools';
import { AutomationScheduler } from './automation-scheduler';
import { assertMayStartAiRun, runWithCaller } from '../auth/request-caller';
import { recordAuthor, clearAuthor } from './automation-authors';
import { DeviceFridaImpl } from './device-frida';
import type { AppDatabase } from '../db/index';
import { createTestDb } from '../test-utils/create-test-db';

// Mock broadcastToAll
vi.mock('../websocket/index', () => ({
  broadcastToAll: vi.fn(),
}));

describe('AutomationRunner', () => {
  let db: AppDatabase;
  let runner: AutomationRunner;
  let compiler: AutomationCompiler;
  let bridgeManager: PythonBridgeManager;

  beforeEach(() => {
    db = createTestDb();
    compiler = new AutomationCompiler();
    bridgeManager = new PythonBridgeManager(db);

    // Mock getBridge to return a fake bridge
    vi.spyOn(bridgeManager, 'getBridge').mockResolvedValue({
      deviceId: 'test-device',
      port: 9100,
      process: {} as any,
      isRunning: () => true,
      resetIdleTimer: vi.fn(),
      disableIdleTimeout: vi.fn(),
      enableIdleTimeout: vi.fn(),
      stop: vi.fn(),
    });

    runner = new AutomationRunner(db, bridgeManager, compiler);

    // Insert test device
    db.insert(schema.devices).values({
      id: 'test-device',
      name: 'Test Device',
    }).run();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createAutomation(code: string, opts?: { isRule?: boolean; isCaptureRule?: boolean; priority?: number; timeoutMs?: number; requiresHttpsCapture?: boolean; enabled?: boolean; name?: string; managedBy?: string; managedKey?: string }) {
    const now = new Date();
    db.insert(schema.automations).values({
      name: opts?.name ?? 'Test Automation',
      code,
      passcode: 'test-pass',
      isRule: opts?.isRule ?? false,
      isCaptureRule: opts?.isCaptureRule ?? false,
      priority: opts?.priority ?? 0,
      timeoutMs: opts?.timeoutMs ?? 300000,
      requiresHttpsCapture: opts?.requiresHttpsCapture ?? false,
      enabled: opts?.enabled ?? true,
      managedBy: opts?.managedBy ?? null,
      managedKey: opts?.managedKey ?? null,
      createdAt: now,
      updatedAt: now,
    }).run();
    return db.select().from(schema.automations).all().pop()!;
  }

  let userCount = 0;

  function addUser(scopes: string[], enabled = true) {
    const now = new Date();
    db.insert(schema.users).values({
      username: `author${++userCount}`, providerId: 'core.local', scopes, enabled, createdAt: now, updatedAt: now,
    }).run();
    return db.select().from(schema.users).all().pop()!;
  }

  function author(automationId: number, userScopes: string[], snapshot: string[], enabled = true) {
    const user = addUser(userScopes, enabled);
    recordAuthor(db, automationId, { userId: user.id, effectiveScopes: new Set(snapshot) });
  }

  describe('runAutomation', () => {
    it('creates session and runs automation successfully', async () => {
      const auto = createAutomation(`
        export default async function(device: any) {
          // Simple automation that does nothing
        }
      `);

      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(true);
      expect(result.sessionId).toBeDefined();

      // Check session was created and updated
      const session = db.select().from(schema.automationSessions)
        .where(eq(schema.automationSessions.id, result.sessionId))
        .all()[0];
      expect(session.status).toBe('success');
      expect(session.completedAt).toBeDefined();
    });

    it('marks session as failed on compilation error', async () => {
      // TypeScript transpileModule doesn't normally produce errors for runtime issues,
      // but we can test the failure path by mocking the compiler
      const mockCompiler = new AutomationCompiler();
      vi.spyOn(mockCompiler, 'compileWithCache').mockReturnValue({
        code: '',
        diagnostics: [{
          category: 1, // Error
          messageText: 'Type error',
          code: 2322,
          file: undefined,
          start: undefined,
          length: undefined,
        } as any],
      });

      const failRunner = new AutomationRunner(db, bridgeManager, mockCompiler);
      const auto = createAutomation('invalid code');

      const result = await failRunner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Type error');

      const session = db.select().from(schema.automationSessions)
        .where(eq(schema.automationSessions.id, result.sessionId))
        .all()[0];
      expect(session.status).toBe('failed');
    });

    it('marks session as failed when automation throws', async () => {
      const auto = createAutomation(`
        export default async function(device: any) {
          throw new Error('Something went wrong');
        }
      `);

      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Something went wrong');
    });

    it('throws when automation not found', async () => {
      await expect(
        runner.runAutomation(9999, 'test-device', 'manual'),
      ).rejects.toThrow('Automation 9999 not found');
    });

    it('denormalises sessions.managed = true for a managed automation row', async () => {
      const auto = createAutomation(
        `export default async function(d: any) { }`,
        { managedBy: 'plugin-x', managedKey: 'poller' },
      );
      const result = await runner.runAutomation(auto.id, 'test-device', 'schedule');
      const session = db.select().from(schema.automationSessions)
        .where(eq(schema.automationSessions.id, result.sessionId)).all()[0];
      expect(session.managed).toBe(true);
    });

    it('denormalises sessions.managed = false for an ordinary automation row', async () => {
      const auto = createAutomation(`export default async function(d: any) { }`);
      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');
      const session = db.select().from(schema.automationSessions)
        .where(eq(schema.automationSessions.id, result.sessionId)).all()[0];
      expect(session.managed).toBe(false);
    });

    it('suppresses automation:failure notification for a managed run that did not opt in', async () => {
      const emit = vi.fn();
      runner.setNotificationService({ emit } as any);
      const auto = createAutomation(
        `export default async function(d: any) { throw new Error("boom"); }`,
        { managedBy: 'plugin-x', managedKey: 'poller' },
      );
      await runner.runAutomation(auto.id, 'test-device', 'manual');
      const failureEmits = emit.mock.calls.filter(
        ([ev]) => ev?.type === 'automation:failure',
      );
      expect(failureEmits).toHaveLength(0);
    });

    it('still fires automation:failure for a managed run that DID opt in', async () => {
      const emit = vi.fn();
      runner.setNotificationService({ emit } as any);
      const auto = createAutomation(
        `export default async function(d: any) { throw new Error("boom"); }`,
        { managedBy: 'plugin-x', managedKey: 'poller' },
      );
      // Flip the opt-in column directly (mirrors what reconcile would do
      // when the def's emitFailureNotification is true).
      db.update(schema.automations).set({ emitFailureNotification: true })
        .where(eq(schema.automations.id, auto.id)).run();

      await runner.runAutomation(auto.id, 'test-device', 'manual');
      const failureEmits = emit.mock.calls.filter(
        ([ev]) => ev?.type === 'automation:failure',
      );
      expect(failureEmits).toHaveLength(1);
    });

    it('always fires automation:failure for ORDINARY (non-managed) runs (regression)', async () => {
      const emit = vi.fn();
      runner.setNotificationService({ emit } as any);
      const auto = createAutomation(
        `export default async function(d: any) { throw new Error("boom"); }`,
      );
      await runner.runAutomation(auto.id, 'test-device', 'manual');
      const failureEmits = emit.mock.calls.filter(
        ([ev]) => ev?.type === 'automation:failure',
      );
      expect(failureEmits).toHaveLength(1);
    });

    it('handles timeout', async () => {
      const auto = createAutomation(
        `export default async function(device: any) {
          await new Promise(r => setTimeout(r, 60000));
        }`,
        { timeoutMs: 100 },
      );

      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(false);
      expect(result.error).toContain('timed out');
    });

    it('skips rulesRunner for rule automations but still wakes screen', async () => {
      const auto = createAutomation(
        `export default async function(d: any) { }`,
        { isRule: true },
      );

      // Spy on DeviceAPIImpl prototype to track calls
      const { DeviceAPIImpl } = await import('./device-api');
      const wakeAndUnlockSpy = vi.spyOn(DeviceAPIImpl.prototype, 'wakeAndUnlock').mockResolvedValue();
      const setRulesRunnerSpy = vi.spyOn(DeviceAPIImpl.prototype, 'setRulesRunner');

      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(true);
      expect(wakeAndUnlockSpy).toHaveBeenCalledOnce();
      expect(setRulesRunnerSpy).not.toHaveBeenCalled();
      wakeAndUnlockSpy.mockRestore();
      setRulesRunnerSpy.mockRestore();
    });

    it('calls wakeAndUnlock for non-rule automations', async () => {
      const auto = createAutomation(
        `export default async function(d: any) { }`,
        { isRule: false },
      );

      const { DeviceAPIImpl } = await import('./device-api');
      const wakeAndUnlockSpy = vi.spyOn(DeviceAPIImpl.prototype, 'wakeAndUnlock').mockResolvedValue();

      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(true);
      expect(wakeAndUnlockSpy).toHaveBeenCalledOnce();
      wakeAndUnlockSpy.mockRestore();
    });

    it('enables ATX-free mode for non-rule automations and disables in cleanup', async () => {
      const auto = createAutomation(
        `export default async function(d: any) { }`,
        { isRule: false },
      );

      const { DeviceAPIImpl } = await import('./device-api');
      const setATXFreeSpy = vi.spyOn(DeviceAPIImpl.prototype, 'setATXFree').mockResolvedValue();

      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(true);
      // Called twice: enable (true) then disable (false)
      expect(setATXFreeSpy).toHaveBeenCalledTimes(2);
      expect(setATXFreeSpy.mock.calls[0][0]).toBe(true);
      expect(setATXFreeSpy.mock.calls[1][0]).toBe(false);
      setATXFreeSpy.mockRestore();
    });

    it('disables ATX-free in finally even on failure', async () => {
      const auto = createAutomation(
        `export default async function(d: any) { throw new Error('fail'); }`,
        { isRule: false },
      );

      const { DeviceAPIImpl } = await import('./device-api');
      const setATXFreeSpy = vi.spyOn(DeviceAPIImpl.prototype, 'setATXFree').mockResolvedValue();

      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(false);
      // Still called twice: enable + cleanup disable
      expect(setATXFreeSpy).toHaveBeenCalledTimes(2);
      expect(setATXFreeSpy.mock.calls[1][0]).toBe(false);
      setATXFreeSpy.mockRestore();
    });

    it('skips ATX-free for rule automations', async () => {
      const auto = createAutomation(
        `export default async function(d: any) { }`,
        { isRule: true },
      );

      const { DeviceAPIImpl } = await import('./device-api');
      const setATXFreeSpy = vi.spyOn(DeviceAPIImpl.prototype, 'setATXFree').mockResolvedValue();

      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(true);
      expect(setATXFreeSpy).not.toHaveBeenCalled();
      setATXFreeSpy.mockRestore();
    });

    it('continues if setATXFree enable fails', async () => {
      const auto = createAutomation(
        `export default async function(d: any) { }`,
        { isRule: false },
      );

      const { DeviceAPIImpl } = await import('./device-api');
      const setATXFreeSpy = vi.spyOn(DeviceAPIImpl.prototype, 'setATXFree')
        .mockRejectedValueOnce(new Error('bridge unreachable'))
        .mockResolvedValueOnce(undefined); // cleanup call

      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

      // Automation should still succeed despite ATX-free setup failure
      expect(result.success).toBe(true);
      setATXFreeSpy.mockRestore();
    });

    it('records trigger type in session', async () => {
      const auto = createAutomation(`export default async function(d: any) { }`);

      const result = await runner.runAutomation(auto.id, 'test-device', 'schedule');

      const session = db.select().from(schema.automationSessions)
        .where(eq(schema.automationSessions.id, result.sessionId))
        .all()[0];
      expect(session.triggerType).toBe('schedule');
    });

    it('turns screen off after scheduled automation', async () => {
      const mockDm = {
        tryAcquireBusy: vi.fn().mockReturnValue(true),
        markIdle: vi.fn(),
        refreshBusy: vi.fn(),
        executeShellCommand: vi.fn().mockResolvedValue(''),
        deactivateWireGuardTunnel: vi.fn().mockResolvedValue(undefined),
      };
      const schedRunner = new AutomationRunner(db, bridgeManager, compiler, undefined, mockDm as any);

      const auto = createAutomation(`export default async function(d: any) { }`);
      const result = await schedRunner.runAutomation(auto.id, 'test-device', 'schedule');

      expect(result.success).toBe(true);
      expect(mockDm.executeShellCommand).toHaveBeenCalledWith('test-device', 'input keyevent KEYCODE_SLEEP');
    });

    it('does not turn screen off after manual automation', async () => {
      const mockDm = {
        tryAcquireBusy: vi.fn().mockReturnValue(true),
        markIdle: vi.fn(),
        refreshBusy: vi.fn(),
        executeShellCommand: vi.fn().mockResolvedValue(''),
        deactivateWireGuardTunnel: vi.fn().mockResolvedValue(undefined),
      };
      const manualRunner = new AutomationRunner(db, bridgeManager, compiler, undefined, mockDm as any);

      const auto = createAutomation(`export default async function(d: any) { }`);
      const result = await manualRunner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(true);
      expect(mockDm.executeShellCommand).not.toHaveBeenCalledWith('test-device', 'input keyevent KEYCODE_SLEEP');
    });

    it('marks device busy during automation and idle after', async () => {
      const mockDm = {
        tryAcquireBusy: vi.fn().mockReturnValue(true),
        markIdle: vi.fn(),
        refreshBusy: vi.fn(),
        executeShellCommand: vi.fn().mockResolvedValue(''),
        deactivateWireGuardTunnel: vi.fn().mockResolvedValue(undefined),
      };
      const busyRunner = new AutomationRunner(db, bridgeManager, compiler, undefined, mockDm as any);

      const auto = createAutomation(`export default async function(d: any) { }`);
      const result = await busyRunner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(true);
      expect(mockDm.tryAcquireBusy).toHaveBeenCalledWith('test-device', 'automation');
      expect(mockDm.markIdle).toHaveBeenCalledWith('test-device');
      // tryAcquireBusy called before markIdle
      expect(mockDm.tryAcquireBusy.mock.invocationCallOrder[0])
        .toBeLessThan(mockDm.markIdle.mock.invocationCallOrder[0]);
    });

    it('marks device idle even when automation fails', async () => {
      const mockDm = {
        tryAcquireBusy: vi.fn().mockReturnValue(true),
        markIdle: vi.fn(),
        refreshBusy: vi.fn(),
        executeShellCommand: vi.fn().mockResolvedValue(''),
        deactivateWireGuardTunnel: vi.fn().mockResolvedValue(undefined),
      };
      const busyRunner = new AutomationRunner(db, bridgeManager, compiler, undefined, mockDm as any);

      const auto = createAutomation(`export default async function(d: any) { throw new Error('boom'); }`);
      const result = await busyRunner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(false);
      expect(mockDm.tryAcquireBusy).toHaveBeenCalledWith('test-device', 'automation');
      expect(mockDm.markIdle).toHaveBeenCalledWith('test-device');
    });

    it('rejects if device is already busy', async () => {
      const mockDm = {
        tryAcquireBusy: vi.fn().mockReturnValue(false),
        markIdle: vi.fn(),
        refreshBusy: vi.fn(),
        executeShellCommand: vi.fn().mockResolvedValue(''),
        deactivateWireGuardTunnel: vi.fn().mockResolvedValue(undefined),
      };
      const busyRunner = new AutomationRunner(db, bridgeManager, compiler, undefined, mockDm as any);

      const auto = createAutomation(`export default async function(d: any) { }`);
      await expect(
        busyRunner.runAutomation(auto.id, 'test-device', 'manual'),
      ).rejects.toThrow('Device test-device is busy');

      expect(mockDm.markIdle).not.toHaveBeenCalled();
    });
  });

  describe('tools access from scripts', () => {
    const SHELL = 'core.devices:shell';
    const script = `
      declare const tools: any;
      export default async function(device: any) {
        await tools.needs_shell({ x: 1 });
      }
    `;
    let shellTool: ReturnType<typeof vi.fn>;
    let openTool: ReturnType<typeof vi.fn>;
    beforeEach(() => {
      shellTool = vi.fn(async () => ({ ok: true }));
      openTool = vi.fn(async () => ({ ok: true }));
      const registry = new AiToolRegistry();
      registry.register({ name: 'needs_shell', description: 'd', inputSchema: { type: 'object', properties: {} }, context: ['x'], requiredScope: SHELL, execute: shellTool });
      registry.register({ name: 'open_tool', description: 'd', inputSchema: { type: 'object', properties: {} }, context: ['x'], execute: openTool });
      registry.register({ name: 'needs_apk', description: 'd', inputSchema: { type: 'object', properties: {} }, context: ['x'], requiredScope: 'core.apk:read', execute: openTool });
      runner.setToolRegistry(registry);
    });

    it('refuses a script nobody has claimed, without running the tool', async () => {
      const auto = createAutomation(script);
      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/no author on record/i);
      expect(shellTool).not.toHaveBeenCalled();
    });

    it('runs the tool when the saving credential and the author both hold the scope', async () => {
      const auto = createAutomation(script);
      author(auto.id, [SHELL], [SHELL]);
      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(true);
      expect(shellTool).toHaveBeenCalledWith({ x: 1 });
    });

    it('accepts a wildcard grant on either side', async () => {
      const auto = createAutomation(script);
      author(auto.id, ['core.devices:*'], ['core.devices:*']);
      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(true);
      expect(shellTool).toHaveBeenCalled();
    });

    it('refuses when the author no longer holds the scope, even though the saved snapshot did', async () => {
      const auto = createAutomation(script);
      author(auto.id, ['core.apk:read'], [SHELL]);
      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Insufficient scope: core.devices:shell required for tool needs_shell');
      expect(shellTool).not.toHaveBeenCalled();
    });

    it('refuses when the author holds the scope but the key that saved the script did not', async () => {
      const auto = createAutomation(script);
      author(auto.id, [SHELL], ['core.automations:edit']);
      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Insufficient scope: core.devices:shell required for tool needs_shell');
      expect(shellTool).not.toHaveBeenCalled();
    });

    it('refuses when the author\'s account is disabled', async () => {
      const auto = createAutomation(script);
      author(auto.id, [SHELL], [SHELL], false);
      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/disabled/i);
      expect(shellTool).not.toHaveBeenCalled();
    });

    it('lets the script catch the refusal and carry on', async () => {
      const auto = createAutomation(`
        declare const tools: any;
        export default async function(device: any) {
          try { await tools.needs_shell({}); } catch (e) { await tools.open_tool({ after: 'refusal' }); }
        }
      `);
      author(auto.id, ['core.apk:read'], ['core.apk:read']);
      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(true);
      expect(shellTool).not.toHaveBeenCalled();
      expect(openTool).toHaveBeenCalledWith({ after: 'refusal' });
    });

    it('still needs an author for a tool that asks for no scope', async () => {
      const auto = createAutomation(`
        declare const tools: any;
        export default async function(device: any) { await tools.open_tool({}); }
      `);
      expect((await runner.runAutomation(auto.id, 'test-device', 'manual')).success).toBe(false);
      expect(openTool).not.toHaveBeenCalled();

      author(auto.id, [], []);
      expect((await runner.runAutomation(auto.id, 'test-device', 'manual')).success).toBe(true);
      expect(openTool).toHaveBeenCalled();
    });

    // The reconciler keeps a managed script's code equal to the default the plugin ships.
    function createManaged(code: string) {
      const auto = createAutomation(code, { managedBy: 'some-plugin', managedKey: 'k' });
      db.update(schema.automations).set({ currentDefaultCode: code }).where(eq(schema.automations.id, auto.id)).run();
      return auto;
    }

    it('trusts a plugin-managed script that the operator has not overridden', async () => {
      const auto = createManaged(script);
      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(true);
      expect(shellTool).toHaveBeenCalled();
    });

    it('stops trusting a managed script whose code was rewritten without the override flag', async () => {
      const auto = createManaged(script);
      db.update(schema.automations).set({ code: script.replace('x: 1', 'x: 2') }).where(eq(schema.automations.id, auto.id)).run();
      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/no author on record/i);
      expect(shellTool).not.toHaveBeenCalled();
    });

    it('stops trusting a managed script once the operator overrides it', async () => {
      const auto = createManaged(script);
      db.update(schema.automations).set({ isOverridden: true }).where(eq(schema.automations.id, auto.id)).run();
      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(false);
      expect(shellTool).not.toHaveBeenCalled();
    });

    describe('tools that declare no scope', () => {
      const openScript = `
        declare const tools: any;
        export default async function(device: any) {
          await tools.open_tool({});
        }
      `;
      const saveAs = (automationId: number, via: string | undefined, scopes: string[], internal?: boolean) => {
        const user = addUser(['core.admin:*']);
        recordAuthor(db, automationId, { userId: user.id, effectiveScopes: new Set(scopes), via, internal });
      };

      it('refuses them when the code was saved by an API key without core.admin:*', async () => {
        const auto = createAutomation(openScript);
        saveAs(auto.id, 'apikey', [SHELL]);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(false);
        expect(result.error).toMatch(/Insufficient scope: core\.admin:\* required for tool open_tool/);
        expect(openTool).not.toHaveBeenCalled();
      });

      it('refuses them when the code was saved by an OAuth token without core.admin:*', async () => {
        const auto = createAutomation(openScript);
        saveAs(auto.id, 'oauth', [SHELL]);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(false);
        expect(openTool).not.toHaveBeenCalled();
      });

      it('still runs scoped tools the restricted token covers', async () => {
        const auto = createAutomation(script);
        saveAs(auto.id, 'apikey', [SHELL]);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(true);
        expect(shellTool).toHaveBeenCalled();
      });

      it.each([
        ['a browser session', 'session', [SHELL], undefined],
        ['an admin token', 'apikey', ['core.admin:*'], undefined],
        ['an internal key', 'apikey', [SHELL], true],
        ['a caller recorded without an auth method', undefined, [SHELL], undefined],
      ] as const)('runs them when the code was saved by %s', async (_label, via, scopes, internal) => {
        const auto = createAutomation(openScript);
        saveAs(auto.id, via, [...scopes], internal);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(true);
        expect(openTool).toHaveBeenCalled();
      });

      it('keeps the rule the run started with when a session save lands mid-run', async () => {
        const auto = createAutomation(openScript);
        const user = addUser(['core.admin:*']);
        recordAuthor(db, auto.id, { userId: user.id, effectiveScopes: new Set([SHELL]), via: 'apikey' });
        const proxy = (runner as any).buildToolsProxy(auto.id) as Record<string, (p: any) => Promise<any>>;

        recordAuthor(db, auto.id, { userId: user.id, effectiveScopes: new Set([SHELL, 'core.apk:read']), via: 'session' });

        await expect(proxy.open_tool({})).rejects.toThrow(/core\.admin:\* required for tool open_tool/);
        expect(openTool).not.toHaveBeenCalled();
        // Scoped tools are checked against the scopes recorded when the run started, too.
        await expect(proxy.needs_apk({})).rejects.toThrow(/core\.apk:read required/);
        await expect(proxy.needs_shell({ x: 1 })).resolves.toEqual({ ok: true });
      });

      describe('the caller a tool sees', () => {
        const aiScript = `
          declare const tools: any;
          export default async function(device: any) {
            await tools.starts_ai_run({});
          }
        `;
        let outcomes: string[];
        beforeEach(() => {
          outcomes = [];
          const registry = new AiToolRegistry();
          registry.register({
            name: 'starts_ai_run', description: 'd', inputSchema: { type: 'object', properties: {} }, context: ['x'], requiredScope: SHELL,
            execute: async () => {
              try { assertMayStartAiRun(); outcomes.push('allowed'); return { ok: true }; } catch (err: any) { outcomes.push('refused'); throw err; }
            },
          });
          runner.setToolRegistry(registry);
        });
        const sessionCaller = { via: 'session', effectiveScopes: new Set(['core.admin:*']) };
        const narrowToken = { via: 'apikey', effectiveScopes: new Set(['core.automations:execute']) };

        it('is a restricted token for a script a restricted token saved, on a direct run started by an admin session', async () => {
          const auto = createAutomation(aiScript);
          saveAs(auto.id, 'apikey', [SHELL]);
          const result = await runWithCaller(sessionCaller, () => runner.runAutomation(auto.id, 'test-device', 'manual'));
          expect(result.success).toBe(false);
          expect(outcomes).toEqual(['refused']);
        });

        it('is a restricted token for such a script on a queued run too', async () => {
          const auto = createAutomation(aiScript);
          saveAs(auto.id, 'apikey', [SHELL]);
          const scheduler = new AutomationScheduler(db, runner);
          runWithCaller(sessionCaller, () => scheduler.enqueue(auto.id, 'api'));
          await vi.waitFor(() => expect(outcomes).toEqual(['refused']));
          scheduler.stop();
        });

        it('is never broader than a restricted re-save made during the run', async () => {
          const auto = createAutomation(aiScript);
          const user = addUser(['core.admin:*']);
          recordAuthor(db, auto.id, { userId: user.id, effectiveScopes: new Set(['core.admin:*']), via: 'session' });
          const proxy = (runner as any).buildToolsProxy(auto.id) as Record<string, (p: any) => Promise<any>>;

          recordAuthor(db, auto.id, { userId: user.id, effectiveScopes: new Set([SHELL]), via: 'apikey' });

          await expect(proxy.starts_ai_run({})).rejects.toThrow('Insufficient scope');
          expect(outcomes).toEqual(['refused']);
        });

        it('refuses every tool in a run that started without access, even if access returns mid-run', async () => {
          const auto = createAutomation(aiScript);
          const user = addUser([SHELL], false);
          recordAuthor(db, auto.id, { userId: user.id, effectiveScopes: new Set([SHELL]) });
          const proxy = (runner as any).buildToolsProxy(auto.id) as Record<string, (p: any) => Promise<any>>;

          db.update(schema.users).set({ enabled: true }).where(eq(schema.users.id, user.id)).run();

          await expect(proxy.starts_ai_run({})).rejects.toThrow(/disabled/);
          expect(outcomes).toEqual([]);
        });

        it('is no caller for a session-saved script, even when a narrow token starts the run', async () => {
          const auto = createAutomation(aiScript);
          saveAs(auto.id, 'session', [SHELL]);
          const direct = await runWithCaller(narrowToken, () => runner.runAutomation(auto.id, 'test-device', 'manual'));
          expect(direct.success).toBe(true);

          const scheduler = new AutomationScheduler(db, runner);
          runWithCaller(narrowToken, () => scheduler.enqueue(auto.id, 'api'));
          await vi.waitFor(() => expect(outcomes).toEqual(['allowed', 'allowed']));
          scheduler.stop();
        });
      });

      it('runs them again once a browser session saves the code', async () => {
        const auto = createAutomation(openScript);
        const user = addUser(['core.admin:*']);
        recordAuthor(db, auto.id, { userId: user.id, effectiveScopes: new Set([SHELL]), via: 'apikey' });
        expect((await runner.runAutomation(auto.id, 'test-device', 'manual')).success).toBe(false);

        recordAuthor(db, auto.id, { userId: user.id, effectiveScopes: new Set([SHELL]), via: 'session' });
        expect((await runner.runAutomation(auto.id, 'test-device', 'manual')).success).toBe(true);
        expect(openTool).toHaveBeenCalledTimes(1);
      });
    });

    describe('when the script is saved while a run is in flight', () => {
      // The proxy is built when a run starts and used for the whole run.
      const proxyFor = (id: number) => (runner as any).buildToolsProxy(id) as Record<string, (p: any) => Promise<any>>;

      it('refuses further calls once someone else has saved the script, so old code never inherits their authority', async () => {
        const auto = createAutomation(script);
        author(auto.id, ['core.apk:read'], ['core.apk:read']);
        const proxy = proxyFor(auto.id);

        author(auto.id, [SHELL], [SHELL]);

        await expect(proxy.needs_shell({})).rejects.toThrow(/saved by someone else while it was running/i);
        expect(shellTool).not.toHaveBeenCalled();
      });

      it('refuses further calls once the author was removed mid-run', async () => {
        const auto = createAutomation(script);
        author(auto.id, [SHELL], [SHELL]);
        const proxy = proxyFor(auto.id);

        clearAuthor(db, auto.id);

        await expect(proxy.needs_shell({})).rejects.toThrow();
        expect(shellTool).not.toHaveBeenCalled();
      });

      it('keeps working when the same person saves it again', async () => {
        const auto = createAutomation(script);
        const user = addUser([SHELL]);
        recordAuthor(db, auto.id, { userId: user.id, effectiveScopes: new Set([SHELL]) });
        const proxy = proxyFor(auto.id);

        recordAuthor(db, auto.id, { userId: user.id, effectiveScopes: new Set([SHELL]) });

        await expect(proxy.needs_shell({ x: 1 })).resolves.toEqual({ ok: true });
      });
    });

    it('applies the same check to rules', async () => {
      const rule = createAutomation(script, { isRule: true });
      const device = {
        getDeviceId: vi.fn().mockReturnValue('test-device'),
        getDOM: vi.fn().mockResolvedValue({ className: 'FrameLayout', text: '', resourceId: '', description: '', bounds: [0, 0, 1, 1], clickable: false, enabled: true, children: [] }),
        setCachedDOM: vi.fn(),
        clearCachedDOM: vi.fn(),
      } as any;

      await runner.runRules(device);
      expect(shellTool).not.toHaveBeenCalled();

      author(rule.id, [SHELL], [SHELL]);
      await runner.runRules(device);
      expect(shellTool).toHaveBeenCalledTimes(1);
    });

    it('applies the same check to capture rules', async () => {
      const rule = createAutomation(script, { isCaptureRule: true });
      db.insert(schema.automationSessions).values({ deviceId: 'test-device', status: 'running', triggerType: 'capture', startedAt: new Date() }).run();
      const session = db.select().from(schema.automationSessions).all().pop()!;

      await runner.runCaptureRules('test-device', session.id);
      expect(shellTool).not.toHaveBeenCalled();

      author(rule.id, [SHELL], [SHELL]);
      await runner.runCaptureRules('test-device', session.id);
      expect(shellTool).toHaveBeenCalledTimes(1);
    });

    it('does not apply the unattended restriction to scripts', async () => {
      const registry = new AiToolRegistry();
      const execute = vi.fn(async () => ({ ok: true }));
      registry.register({ name: 'needs_shell', description: 'd', inputSchema: { type: 'object', properties: {} }, context: ['x'], requiredScope: SHELL, allowUnattended: false, execute });
      runner.setToolRegistry(registry);
      const auto = createAutomation(script);
      author(auto.id, [SHELL], [SHELL]);

      const result = await runner.runAutomation(auto.id, 'test-device', 'schedule');
      expect(result.success).toBe(true);
      expect(execute).toHaveBeenCalled();
    });
  });

  describe('device API access from scripts', () => {
    const CREDENTIALS = 'core.credentials:secrets';
    const PROXIES = 'core.proxies:manage';
    const credentialScript = `
      export default async function(device: any) {
        const c = await device.getCredentials('com.example');
        if (c.password !== 's3cret') throw new Error('wrong credential');
      }
    `;
    const deviceProxyScript = `export default async function(device: any) { await device.setProxy('none'); }`;
    const httpProxyScript = `declare const http: any; export default async function(device: any) { await http.setProxy('none'); }`;
    const deviceless = (code: string) => {
      const auto = createAutomation(code);
      db.update(schema.automations).set({ requiresDevice: false }).where(eq(schema.automations.id, auto.id)).run();
      return auto;
    };

    function addCredential() {
      const now = new Date();
      db.insert(schema.credentials).values({ appId: 'com.example', username: 'alice', password: 's3cret', createdAt: now, updatedAt: now }).run();
    }
    const credentialLastUsed = () => db.select().from(schema.credentials).all()[0].lastUsedAt;

    beforeEach(() => addCredential());

    describe('getCredentials', () => {
      it('refuses a script nobody has claimed, without reading the credential', async () => {
        const auto = createAutomation(credentialScript);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(false);
        expect(result.error).toMatch(/no author on record/i);
        expect(credentialLastUsed()).toBeNull();
      });

      it('refuses when the author does not hold the credentials scope', async () => {
        const auto = createAutomation(credentialScript);
        author(auto.id, ['core.automations:edit'], ['core.automations:edit']);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(false);
        expect(result.error).toContain('Insufficient scope: core.credentials:secrets required for device.getCredentials');
        expect(credentialLastUsed()).toBeNull();
      });

      it('refuses an author who holds only the credentials read scope, since the call returns the raw password', async () => {
        const auto = createAutomation(credentialScript);
        author(auto.id, ['core.credentials:read'], ['core.credentials:read']);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(false);
        expect(result.error).toContain('Insufficient scope: core.credentials:secrets required for device.getCredentials');
        expect(credentialLastUsed()).toBeNull();
      });

      it('allows an author whose credentials wildcard covers the secrets scope', async () => {
        const auto = createAutomation(credentialScript);
        author(auto.id, ['core.credentials:*'], ['core.credentials:*']);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.error).toBeUndefined();
        expect(result.success).toBe(true);
      });

      it('refuses when the author holds the scope now but the key that saved the script did not', async () => {
        const auto = createAutomation(credentialScript);
        author(auto.id, [CREDENTIALS], ['core.automations:edit']);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(false);
        expect(result.error).toContain('Insufficient scope: core.credentials:secrets');
      });

      it('refuses when the author lost the scope after saving', async () => {
        const auto = createAutomation(credentialScript);
        author(auto.id, [], [CREDENTIALS]);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(false);
        expect(result.error).toContain('Insufficient scope: core.credentials:secrets');
      });

      it('refuses when the author\'s account is disabled', async () => {
        const auto = createAutomation(credentialScript);
        author(auto.id, [CREDENTIALS], [CREDENTIALS], false);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(false);
        expect(result.error).toMatch(/disabled/i);
      });

      it('returns the credential to a script whose author holds the scope', async () => {
        const auto = createAutomation(credentialScript);
        author(auto.id, [CREDENTIALS], [CREDENTIALS]);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.error).toBeUndefined();
        expect(result.success).toBe(true);
        expect(credentialLastUsed()).not.toBeNull();
      });

      it('keeps the real secrets out of the stored execution log, while the script still gets them', async () => {
        const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJsb2cifQ.c2lnbmF0dXJlLXZhbHVl';
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any) =>
          new URL(String(url)).hostname === 'example.test'
            ? new Response(JSON.stringify({ access_token: TOKEN }), { headers: { 'set-cookie': 'sid=s3cret-cookie' } })
            : new Response('{}'));
        const auto = createAutomation(`
          declare const http: any; declare const console: any;
          export default async function(device: any) {
            const c = await device.getCredentials('com.example');
            if (c.password !== 's3cret') throw new Error('wrong credential');
            console.log('signed in with password=' + c.password + ' token=${TOKEN}');
            await http.post('https://example.test/login', { password: c.password }, { headers: { Authorization: 'Bearer ${TOKEN}' } });
          }
        `);
        author(auto.id, [CREDENTIALS], [CREDENTIALS]);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');
        fetchSpy.mockRestore();

        expect(result.error).toBeUndefined();
        expect(result.success).toBe(true);
        const logs = db.select().from(schema.automationSessions).all().at(-1)!.logs!;
        expect(logs).not.toContain('s3cret');
        expect(logs).not.toContain(TOKEN);
        expect(logs).not.toContain('s3cret-cookie');
        // The steps are still there to read.
        const methods = (JSON.parse(logs) as any[]).map((e) => e.method);
        expect(methods).toEqual(expect.arrayContaining(['getCredentials', 'console.log', 'http.post']));
      });

      it('keeps working for a script saved by an administrator', async () => {
        const auto = createAutomation(credentialScript);
        author(auto.id, ['core.admin:*'], ['core.admin:*']);
        expect((await runner.runAutomation(auto.id, 'test-device', 'manual')).success).toBe(true);
      });

      it('lets the script catch the refusal and carry on', async () => {
        const auto = createAutomation(`
          export default async function(device: any) {
            try { await device.getCredentials('com.example'); } catch (e: any) { if (!/Insufficient scope/.test(e.message)) throw e; }
          }
        `);
        author(auto.id, [], []);
        expect((await runner.runAutomation(auto.id, 'test-device', 'manual')).success).toBe(true);
        expect(credentialLastUsed()).toBeNull();
      });

      it('trusts a plugin-managed script the operator has not changed', async () => {
        const auto = createAutomation(credentialScript, { managedBy: 'some-plugin', managedKey: 'k' });
        db.update(schema.automations).set({ currentDefaultCode: credentialScript }).where(eq(schema.automations.id, auto.id)).run();

        expect((await runner.runAutomation(auto.id, 'test-device', 'manual')).success).toBe(true);
      });
    });

    describe('setProxy', () => {
      it('refuses device.setProxy for a script nobody has claimed', async () => {
        const auto = createAutomation(deviceProxyScript);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(false);
        expect(result.error).toMatch(/no author on record/i);
      });

      it('refuses device.setProxy when the author does not hold the proxies scope', async () => {
        const auto = createAutomation(deviceProxyScript);
        author(auto.id, ['core.automations:edit'], ['core.automations:edit']);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(false);
        expect(result.error).toContain('Insufficient scope: core.proxies:manage required for device.setProxy');
      });

      it('lets device.setProxy through when the author holds the proxies scope', async () => {
        const auto = createAutomation(deviceProxyScript);
        author(auto.id, [PROXIES], [PROXIES]);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.error).toBeUndefined();
        expect(result.success).toBe(true);
      });

      it('refuses http.setProxy for a script nobody has claimed', async () => {
        const auto = deviceless(httpProxyScript);
        const result = await runner.runAutomation(auto.id, undefined, 'manual');

        expect(result.success).toBe(false);
        expect(result.error).toMatch(/no author on record/i);
      });

      it('refuses http.setProxy when the author does not hold the proxies scope', async () => {
        const auto = deviceless(httpProxyScript);
        author(auto.id, ['core.automations:edit'], ['core.automations:edit']);
        const result = await runner.runAutomation(auto.id, undefined, 'manual');

        expect(result.success).toBe(false);
        expect(result.error).toContain('Insufficient scope: core.proxies:manage required for http.setProxy');
      });

      it('lets http.setProxy through when the author holds the proxies scope', async () => {
        const auto = deviceless(httpProxyScript);
        author(auto.id, [PROXIES], [PROXIES]);
        const result = await runner.runAutomation(auto.id, undefined, 'manual');

        expect(result.error).toBeUndefined();
        expect(result.success).toBe(true);
      });
    });

    describe('Frida', () => {
      const FRIDA = 'core.frida:manage';
      const FRIDA_READ = 'core.frida:read';
      const runScript = `export default async function(device: any) { await device.frida.run('com.example', 'hook-script'); }`;
      const messagesScript = `export default async function(device: any) { await device.frida.getMessages(); }`;
      let run: ReturnType<typeof vi.spyOn>;
      let getMessages: ReturnType<typeof vi.spyOn>;

      beforeEach(() => {
        run = vi.spyOn(DeviceFridaImpl.prototype, 'run').mockResolvedValue();
        getMessages = vi.spyOn(DeviceFridaImpl.prototype, 'getMessages').mockResolvedValue([]);
      });

      it('refuses a script nobody has claimed, without running Frida', async () => {
        const auto = createAutomation(runScript);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(false);
        expect(result.error).toMatch(/no author on record/i);
        expect(run).not.toHaveBeenCalled();
      });

      it('refuses when the author does not hold the Frida scope', async () => {
        const auto = createAutomation(runScript);
        author(auto.id, ['core.automations:edit', FRIDA_READ], ['core.automations:edit', FRIDA_READ]);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(false);
        expect(result.error).toContain('Insufficient scope: core.frida:manage required for device.frida.run');
        expect(run).not.toHaveBeenCalled();
      });

      it('refuses when the author holds the scope now but the key that saved the script did not', async () => {
        const auto = createAutomation(runScript);
        author(auto.id, [FRIDA], ['core.automations:edit']);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(false);
        expect(result.error).toContain('Insufficient scope: core.frida:manage');
        expect(run).not.toHaveBeenCalled();
      });

      it('runs Frida for a script whose author holds the scope', async () => {
        const auto = createAutomation(runScript);
        author(auto.id, [FRIDA], [FRIDA]);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.error).toBeUndefined();
        expect(result.success).toBe(true);
        expect(run).toHaveBeenCalledWith('com.example', 'hook-script');
      });

      it('needs only the read scope to read Frida output, and the manage scope alone is not enough', async () => {
        const reader = createAutomation(messagesScript);
        author(reader.id, [FRIDA_READ], [FRIDA_READ]);
        expect((await runner.runAutomation(reader.id, 'test-device', 'manual')).success).toBe(true);
        expect(getMessages).toHaveBeenCalledTimes(1);

        const manager = createAutomation(messagesScript);
        author(manager.id, [FRIDA], [FRIDA]);
        const result = await runner.runAutomation(manager.id, 'test-device', 'manual');
        expect(result.success).toBe(false);
        expect(result.error).toContain('Insufficient scope: core.frida:read required for device.frida.getMessages');
        expect(getMessages).toHaveBeenCalledTimes(1);
      });

      it('trusts a plugin-managed script the operator has not changed', async () => {
        const auto = createAutomation(runScript, { managedBy: 'some-plugin', managedKey: 'k' });
        db.update(schema.automations).set({ currentDefaultCode: runScript }).where(eq(schema.automations.id, auto.id)).run();

        expect((await runner.runAutomation(auto.id, 'test-device', 'manual')).success).toBe(true);
        expect(run).toHaveBeenCalledTimes(1);
      });
    });

    describe('traffic hooks and interception', () => {
      const TRAFFIC = 'core.traffic:manage';
      // [call, the host call it makes, what the host says once the call gets past the gate (no capture is running in these tests)]
      const calls: Array<[string, string, RegExp]> = [
        [`device.http.hook({ hostname: 'example.test' }, async (r: any) => r)`, 'hook', /Traffic hooks require HTTPS capture/],
        [`device.http.hookRequest({ hostname: 'example.test' }, async (r: any) => r)`, 'hook', /Traffic hooks require HTTPS capture/],
        [`device.http.hookResponse({ hostname: 'example.test' }, async (r: any) => r)`, 'hook', /Traffic hooks require HTTPS capture/],
        [`device.http.intercept({ hostname: 'example.test', phase: 'request', actions: [] })`, 'intercept', /intercept\(\) requires HTTPS capture/],
        [`device.http.useClientCert({ hostnames: ['example.test'], certPath: '/c', keyPath: '/k' })`, 'useClientCert', /useClientCert\(\) requires HTTPS capture/],
      ];
      const scriptFor = (call: string) => `export default async function(device: any) { ${call}; }`;

      it.each(calls)('refuses %s for a script nobody has claimed', async (call) => {
        const auto = createAutomation(scriptFor(call));
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(false);
        expect(result.error).toMatch(/no author on record/i);
      });

      it.each(calls)('refuses %s when the author does not hold the traffic scope', async (call, hostCall) => {
        const auto = createAutomation(scriptFor(call));
        author(auto.id, ['core.automations:edit', 'core.traffic:read'], ['core.automations:edit', 'core.traffic:read']);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(false);
        expect(result.error).toContain(`Insufficient scope: core.traffic:manage required for device.http.${hostCall}`);
      });

      it.each(calls)('lets %s reach the host when the author holds the traffic scope', async (call, _hostCall, hostSays) => {
        const auto = createAutomation(scriptFor(call));
        author(auto.id, [TRAFFIC], [TRAFFIC]);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(false);
        expect(result.error).toMatch(hostSays);
      });

      it('leaves removing the script\'s own hooks open to a script nobody has claimed', async () => {
        const auto = createAutomation(`export default async function(device: any) { device.http.unhookAll(); }`);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.error).toBeUndefined();
        expect(result.success).toBe(true);
      });
    });

    describe('methods that exist only for the runner', () => {
      const ADMIN = 'core.admin:*';
      let fetchSpy: ReturnType<typeof vi.spyOn>;
      const bridgeMethods = () => fetchSpy.mock.calls.map(([, init]) => {
        try { return JSON.parse(String((init as any)?.body ?? '{}')).method as string; } catch { return ''; }
      });
      const viaDispatcher = (target: string, method: string, args = '[]') => `
        declare const __callHost: any;
        export default async function(device: any) {
          await __callHost.apply(undefined, ['${target}', '${method}', '${args}'], { result: { promise: true, copy: true } });
        }
      `;

      beforeEach(() => {
        fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 'x', result: {} })));
      });

      it.each([
        [`await (device as any).callBridge('frida_start_server', {})`, 'device.callBridge'],
        [`await (device as any).setProxyHandler('x')`, 'device.setProxyHandler'],
        [`await (device as any).setRulesRunner('x')`, 'device.setRulesRunner'],
        [`await (device as any).getExecutionLog()`, 'device.getExecutionLog'],
      ])('refuses %s for an administrator', async (call, name) => {
        const auto = createAutomation(`export default async function(device: any) { ${call}; }`);
        author(auto.id, [ADMIN], [ADMIN]);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(false);
        expect(result.error).toContain(`${name} is not available to scripts`);
        expect(bridgeMethods()).not.toContain('frida_start_server');
      });

      it('refuses the bridge function on device.frida when a script calls the dispatcher directly', async () => {
        const auto = createAutomation(viaDispatcher('device.frida', 'callBridge', '["frida_start_server",{}]'));
        author(auto.id, [ADMIN], [ADMIN]);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(false);
        expect(result.error).toContain('device.frida.callBridge is not available to scripts');
        expect(bridgeMethods()).not.toContain('frida_start_server');
      });

      it('refuses the bridge function on device when a script calls the dispatcher directly', async () => {
        const auto = createAutomation(viaDispatcher('device', 'callBridge', '["frida_start_server",{}]'));
        author(auto.id, [ADMIN], [ADMIN]);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(false);
        expect(result.error).toContain('device.callBridge is not available to scripts');
        expect(bridgeMethods()).not.toContain('frida_start_server');
      });

      it('refuses a method every object inherits', async () => {
        const auto = createAutomation(viaDispatcher('device', 'constructor'));
        author(auto.id, [ADMIN], [ADMIN]);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(false);
        expect(result.error).toContain('device.constructor is not available to scripts');
      });

      it('refuses disposing the http client a run shares', async () => {
        const auto = createAutomation(viaDispatcher('http', 'dispose'));
        author(auto.id, [ADMIN], [ADMIN]);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(false);
        expect(result.error).toContain('http.dispose is not available to scripts');
      });

      it('refuses them for a plugin-managed script too, because its scopes are trusted but its reach is not wider', async () => {
        const code = viaDispatcher('device', 'callBridge', '["frida_start_server",{}]');
        const auto = createAutomation(code, { managedBy: 'some-plugin', managedKey: 'k' });
        db.update(schema.automations).set({ currentDefaultCode: code }).where(eq(schema.automations.id, auto.id)).run();
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(false);
        expect(result.error).toContain('device.callBridge is not available to scripts');
        expect(bridgeMethods()).not.toContain('frida_start_server');
      });

      it('refuses them in rules as well', async () => {
        const rule = createAutomation(viaDispatcher('device', 'callBridge', '["frida_start_server",{}]'), { isRule: true });
        author(rule.id, [ADMIN], [ADMIN]);
        const device = {
          getDeviceId: vi.fn().mockReturnValue('test-device'),
          getDOM: vi.fn().mockResolvedValue({ className: 'FrameLayout', text: '', resourceId: '', description: '', bounds: [0, 0, 1, 1], clickable: false, enabled: true, children: [] }),
          setCachedDOM: vi.fn(),
          clearCachedDOM: vi.fn(),
          callBridge: vi.fn(),
        } as any;

        await runner.runRules(device);

        expect(device.callBridge).not.toHaveBeenCalled();
      });
    });

    describe('outbound HTTP', () => {
      it('stays open to a script nobody has claimed, because it is what automations are for', async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('ok'));
        const auto = createAutomation(`
          declare const http: any;
          export default async function(device: any) {
            await device.httpGet('https://example.test/a');
            await device.httpPost('https://example.test/b', { x: 1 });
            await http.get('https://example.test/c');
            await http.post('https://example.test/d', { x: 1 });
          }
        `);
        const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.error).toBeUndefined();
        expect(result.success).toBe(true);
        // The runner makes its own requests to the device bridge; only the script's count here.
        const scriptCalls = fetchSpy.mock.calls.filter(([url]) => new URL(String(url)).hostname === 'example.test');
        expect(scriptCalls).toHaveLength(4);
      });
    });

    describe('ordinary device calls', () => {
      it('do not need an author', async () => {
        const auto = createAutomation(`export default async function(device: any) { await device.sleep(1); }`);
        expect((await runner.runAutomation(auto.id, 'test-device', 'manual')).success).toBe(true);
      });
    });

    describe('when the script is saved while a run is in flight', () => {
      const gateFor = (id: number) => (runner as any).buildHostGate(id) as (target: string, method: string) => void;

      it('refuses further gated calls once someone else has saved the script', () => {
        const auto = createAutomation(credentialScript);
        author(auto.id, [CREDENTIALS], [CREDENTIALS]);
        const gate = gateFor(auto.id);

        author(auto.id, ['core.admin:*'], ['core.admin:*']);

        expect(() => gate('device', 'getCredentials')).toThrow(/saved by someone else while it was running/i);
      });

      it('refuses further gated calls once the author was removed mid-run', () => {
        const auto = createAutomation(credentialScript);
        author(auto.id, [CREDENTIALS], [CREDENTIALS]);
        const gate = gateFor(auto.id);

        clearAuthor(db, auto.id);

        expect(() => gate('device', 'getCredentials')).toThrow();
      });

      it('keeps working when the same person saves it again', () => {
        const auto = createAutomation(credentialScript);
        const user = addUser([CREDENTIALS]);
        recordAuthor(db, auto.id, { userId: user.id, effectiveScopes: new Set([CREDENTIALS]) });
        const gate = gateFor(auto.id);

        recordAuthor(db, auto.id, { userId: user.id, effectiveScopes: new Set([CREDENTIALS]) });

        expect(() => gate('device', 'getCredentials')).not.toThrow();
      });

      it('refuses a scoped call outside the scopes the run started with, after a session save mid-run', () => {
        const auto = createAutomation(credentialScript);
        const user = addUser(['core.admin:*']);
        recordAuthor(db, auto.id, { userId: user.id, effectiveScopes: new Set(['core.apk:read']), via: 'apikey' });
        const gate = gateFor(auto.id);

        recordAuthor(db, auto.id, { userId: user.id, effectiveScopes: new Set([CREDENTIALS]), via: 'session' });

        expect(() => gate('device', 'getCredentials')).toThrow('Insufficient scope: core.credentials:secrets required for device.getCredentials');
      });

      it('refuses every scoped call in a run that started without access, even if access returns mid-run', () => {
        const auto = createAutomation(credentialScript);
        const user = addUser([CREDENTIALS], false);
        recordAuthor(db, auto.id, { userId: user.id, effectiveScopes: new Set([CREDENTIALS]) });
        const gate = gateFor(auto.id);

        db.update(schema.users).set({ enabled: true }).where(eq(schema.users.id, user.id)).run();

        expect(() => gate('device', 'getCredentials')).toThrow(/disabled/);
        expect(() => gate('device', 'click')).not.toThrow();
      });

      it('does not look anything up for a call that needs no scope', () => {
        const auto = createAutomation(credentialScript);
        const gate = gateFor(auto.id);

        clearAuthor(db, auto.id);

        expect(() => gate('device', 'click')).not.toThrow();
        expect(() => gate('device', 'httpGet')).not.toThrow();
      });
    });

    it('applies the same check to rules', async () => {
      const rule = createAutomation(credentialScript, { isRule: true });
      const device = {
        getDeviceId: vi.fn().mockReturnValue('test-device'),
        getDOM: vi.fn().mockResolvedValue({ className: 'FrameLayout', text: '', resourceId: '', description: '', bounds: [0, 0, 1, 1], clickable: false, enabled: true, children: [] }),
        setCachedDOM: vi.fn(),
        clearCachedDOM: vi.fn(),
        getCredentials: vi.fn(),
      } as any;

      await runner.runRules(device);
      expect(device.getCredentials).not.toHaveBeenCalled();

      author(rule.id, [CREDENTIALS], [CREDENTIALS]);
      await runner.runRules(device);
      expect(device.getCredentials).toHaveBeenCalledTimes(1);
    });

    it('applies the same check to capture rules', async () => {
      const rule = createAutomation(credentialScript, { isCaptureRule: true });
      db.insert(schema.automationSessions).values({ deviceId: 'test-device', status: 'running', triggerType: 'capture', startedAt: new Date() }).run();
      const session = db.select().from(schema.automationSessions).all().pop()!;

      await runner.runCaptureRules('test-device', session.id);
      expect(credentialLastUsed()).toBeNull();

      author(rule.id, [CREDENTIALS], [CREDENTIALS]);
      await runner.runCaptureRules('test-device', session.id);
      expect(credentialLastUsed()).not.toBeNull();
    });
  });

  describe('getRules', () => {
    it('returns rules ordered by priority', () => {
      createAutomation('export default async function(d: any) {}', { isRule: true, priority: 10 });
      createAutomation('export default async function(d: any) {}', { isRule: true, priority: 1 });
      createAutomation('export default async function(d: any) {}', { isRule: false, priority: 5 });

      const rules = runner.getRules();
      expect(rules).toHaveLength(2);
      expect(rules[0].priority).toBe(1);
      expect(rules[1].priority).toBe(10);
    });

    it('returns empty array when no rules exist', () => {
      createAutomation('export default async function(d: any) {}', { isRule: false });

      const rules = runner.getRules();
      expect(rules).toHaveLength(0);
    });
  });

  describe('execution log persistence', () => {
    it('saves execution log to session on success', async () => {
      const auto = createAutomation(`
        export default async function(device: any) {
          // Simple automation
        }
      `);

      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');
      expect(result.success).toBe(true);

      const session = db.select().from(schema.automationSessions)
        .where(eq(schema.automationSessions.id, result.sessionId))
        .all()[0];
      expect(session.logs).toBeDefined();
      const logs = JSON.parse(session.logs!);
      expect(Array.isArray(logs)).toBe(true);
    });

    it('saves execution log with __error__ entry on failure', async () => {
      const auto = createAutomation(`
        export default async function(device: any) {
          throw new Error('Deliberate failure');
        }
      `);

      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');
      expect(result.success).toBe(false);

      const session = db.select().from(schema.automationSessions)
        .where(eq(schema.automationSessions.id, result.sessionId))
        .all()[0];
      expect(session.logs).toBeDefined();
      const logs = JSON.parse(session.logs!);
      expect(Array.isArray(logs)).toBe(true);
      const errorEntry = logs.find((e: any) => e.method === '__error__');
      expect(errorEntry).toBeDefined();
      expect(errorEntry.error).toContain('Deliberate failure');
    });
  });

  describe('HTTPS traffic capture', () => {
    const mockTunnelInfo = {
      clientPrivateKey: 'test-client-key',
      serverPublicKey: 'test-server-key',
      clientAddress: '10.0.0.2/32',
      serverEndpoint: '192.168.1.100:51820',
    };

    function createMockMitmproxyManager() {
      let capturing = false;
      return {
        startCapture: vi.fn().mockImplementation(async () => { capturing = true; return mockTunnelInfo; }),
        stopCapture: vi.fn().mockImplementation(async () => { capturing = false; }),
        isCapturing: vi.fn().mockImplementation(() => capturing),
        restartCapture: vi.fn().mockImplementation(async () => { return mockTunnelInfo; }),
        stopAll: vi.fn(),
      };
    }

    function createMockDeviceManager() {
      return {
        tryAcquireBusy: vi.fn().mockReturnValue(true),
        markBusy: vi.fn(),
        markIdle: vi.fn(),
        refreshBusy: vi.fn(),
        injectMitmproxyCaCert: vi.fn().mockResolvedValue(undefined),
        activateWireGuardTunnel: vi.fn().mockResolvedValue(undefined),
        deactivateWireGuardTunnel: vi.fn().mockResolvedValue(undefined),
        testTunnelConnectivity: vi.fn().mockResolvedValue({ success: true, details: 'ok' }),
      };
    }

    it('starts capture when requiresHttpsCapture is true', async () => {
      const mockMitm = createMockMitmproxyManager();
      const captureRunner = new AutomationRunner(db, bridgeManager, compiler, mockMitm as any);

      const auto = createAutomation(
        `export default async function(d: any) { }`,
        { requiresHttpsCapture: true },
      );

      const result = await captureRunner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(true);
      expect(mockMitm.startCapture).toHaveBeenCalledWith('test-device', {
        sessionId: result.sessionId,
        deviceId: 'test-device',
        interceptHooks: true,
      });
    });

    it('activates tunnel after startCapture when deviceManager is provided', async () => {
      const mockMitm = createMockMitmproxyManager();
      const mockDm = createMockDeviceManager();
      const captureRunner = new AutomationRunner(db, bridgeManager, compiler, mockMitm as any, mockDm as any);

      const auto = createAutomation(
        `export default async function(d: any) { }`,
        { requiresHttpsCapture: true },
      );

      const result = await captureRunner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(true);
      expect(mockMitm.startCapture).toHaveBeenCalled();
      expect(mockDm.activateWireGuardTunnel).toHaveBeenCalledWith('test-device', mockTunnelInfo);
    });

    it('deactivates tunnel before stopCapture in finally', async () => {
      const mockMitm = createMockMitmproxyManager();
      const mockDm = createMockDeviceManager();
      const captureRunner = new AutomationRunner(db, bridgeManager, compiler, mockMitm as any, mockDm as any);

      const auto = createAutomation(
        `export default async function(d: any) { }`,
        { requiresHttpsCapture: true },
      );

      await captureRunner.runAutomation(auto.id, 'test-device', 'manual');

      // Deactivate should be called before stopCapture
      expect(mockDm.deactivateWireGuardTunnel).toHaveBeenCalledWith('test-device');
      expect(mockMitm.stopCapture).toHaveBeenCalledWith('test-device');

      // Verify order: deactivate before stop
      const deactivateOrder = mockDm.deactivateWireGuardTunnel.mock.invocationCallOrder[0];
      const stopOrder = mockMitm.stopCapture.mock.invocationCallOrder[0];
      expect(deactivateOrder).toBeLessThan(stopOrder);
    });

    it('continues automation if tunnel activation fails', async () => {
      const mockMitm = createMockMitmproxyManager();
      const mockDm = createMockDeviceManager();
      mockDm.activateWireGuardTunnel.mockRejectedValue(new Error('tunnel failed'));
      const captureRunner = new AutomationRunner(db, bridgeManager, compiler, mockMitm as any, mockDm as any);

      const auto = createAutomation(
        `export default async function(d: any) { }`,
        { requiresHttpsCapture: true },
      );

      const result = await captureRunner.runAutomation(auto.id, 'test-device', 'manual');

      // Automation should still succeed — tunnel failure is not fatal
      expect(result.success).toBe(true);
      expect(mockDm.activateWireGuardTunnel).toHaveBeenCalled();
    });

    it('stops capture in finally on success', async () => {
      const mockMitm = createMockMitmproxyManager();
      const captureRunner = new AutomationRunner(db, bridgeManager, compiler, mockMitm as any);

      const auto = createAutomation(
        `export default async function(d: any) { }`,
        { requiresHttpsCapture: true },
      );

      await captureRunner.runAutomation(auto.id, 'test-device', 'manual');

      expect(mockMitm.stopCapture).toHaveBeenCalledWith('test-device');
    });

    it('stops capture in finally on failure', async () => {
      const mockMitm = createMockMitmproxyManager();
      const captureRunner = new AutomationRunner(db, bridgeManager, compiler, mockMitm as any);

      const auto = createAutomation(
        `export default async function(d: any) { throw new Error('fail'); }`,
        { requiresHttpsCapture: true },
      );

      const result = await captureRunner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(false);
      expect(mockMitm.stopCapture).toHaveBeenCalledWith('test-device');
    });

    it('stops capture in finally on timeout', async () => {
      const mockMitm = createMockMitmproxyManager();
      const captureRunner = new AutomationRunner(db, bridgeManager, compiler, mockMitm as any);

      const auto = createAutomation(
        `export default async function(d: any) { await new Promise(r => setTimeout(r, 60000)); }`,
        { requiresHttpsCapture: true, timeoutMs: 100 },
      );

      const result = await captureRunner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(false);
      expect(mockMitm.stopCapture).toHaveBeenCalledWith('test-device');
    });

    it('does not start capture when requiresHttpsCapture is false', async () => {
      const mockMitm = createMockMitmproxyManager();
      const captureRunner = new AutomationRunner(db, bridgeManager, compiler, mockMitm as any);

      const auto = createAutomation(
        `export default async function(d: any) { }`,
        { requiresHttpsCapture: false },
      );

      await captureRunner.runAutomation(auto.id, 'test-device', 'manual');

      expect(mockMitm.startCapture).not.toHaveBeenCalled();
      expect(mockMitm.stopCapture).not.toHaveBeenCalled();
    });

    it('does not start capture when no mitmproxyManager is provided', async () => {
      // Default runner has no mitmproxyManager
      const auto = createAutomation(
        `export default async function(d: any) { }`,
        { requiresHttpsCapture: true },
      );

      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');
      expect(result.success).toBe(true);
      // No error thrown — just silently skips capture
    });

    // Captures started by the script itself via device.setProxy() (issue #69).
    // requiresHttpsCapture is false in all of these, so the only capture on
    // the device is the one the script's proxyHandler started.
    describe('script-started capture (device.setProxy)', () => {
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

      // setProxy needs an author who holds the proxies scope.
      function createAdminScript(code: string, opts?: Parameters<typeof createAutomation>[1]) {
        const auto = createAutomation(code, opts);
        author(auto.id, ['core.admin:*'], ['core.admin:*']);
        return auto;
      }

      function setup() {
        const mockMitm = createMockMitmproxyManager();
        const mockDm = createMockDeviceManager();
        const captureRunner = new AutomationRunner(db, bridgeManager, compiler, mockMitm as any, mockDm as any);
        return { mockMitm, mockDm, captureRunner };
      }

      it('stops the capture when the script throws after setProxy', async () => {
        const { mockMitm, mockDm, captureRunner } = setup();
        const auto = createAdminScript(`
          export default async function(d: any) {
            await d.setProxy('normal');
            throw new Error('script failed mid-capture');
          }
        `);

        const result = await captureRunner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(false);
        expect(mockMitm.startCapture).toHaveBeenCalledTimes(1);
        expect(mockMitm.stopCapture).toHaveBeenCalledWith('test-device');
        expect(mockMitm.isCapturing('test-device')).toBe(false);
        expect(mockDm.markIdle).toHaveBeenCalledWith('test-device');
      });

      it('deactivates the tunnel before stopping a script-started capture', async () => {
        const { mockMitm, mockDm, captureRunner } = setup();
        const auto = createAdminScript(`
          export default async function(d: any) {
            await d.setProxy('normal');
            throw new Error('boom');
          }
        `);

        await captureRunner.runAutomation(auto.id, 'test-device', 'manual');

        const deactivateOrders = mockDm.deactivateWireGuardTunnel.mock.invocationCallOrder;
        const stopOrder = mockMitm.stopCapture.mock.invocationCallOrder[0];
        expect(stopOrder).toBeDefined();
        expect(Math.min(...deactivateOrders)).toBeLessThan(stopOrder);
      });

      it('stops the capture when the script times out after setProxy', async () => {
        const { mockMitm, captureRunner } = setup();
        const auto = createAdminScript(`
          export default async function(d: any) {
            await d.setProxy('normal');
            await new Promise(r => setTimeout(r, 60000));
          }
        `, { timeoutMs: 200 });

        const result = await captureRunner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(false);
        expect(mockMitm.stopCapture).toHaveBeenCalledWith('test-device');
        expect(mockMitm.isCapturing('test-device')).toBe(false);
      });

      it('stops the capture when the run is cancelled after setProxy', async () => {
        const { mockMitm, captureRunner } = setup();
        const auto = createAdminScript(`
          export default async function(d: any) {
            await d.setProxy('normal');
            await new Promise(r => setTimeout(r, 60000));
          }
        `);

        const runPromise = captureRunner.runAutomation(auto.id, 'test-device', 'manual');
        await vi.waitFor(() => expect(mockMitm.isCapturing('test-device')).toBe(true));
        const [sessionId] = captureRunner.getActiveRunSessionIds();
        expect(captureRunner.cancelRun(sessionId)).toBe(true);
        const result = await runPromise;

        expect(result.success).toBe(false);
        const session = db.select().from(schema.automationSessions)
          .where(eq(schema.automationSessions.id, result.sessionId)).all()[0];
        expect(session.status).toBe('cancelled');
        expect(mockMitm.stopCapture).toHaveBeenCalledWith('test-device');
        expect(mockMitm.isCapturing('test-device')).toBe(false);
      });

      it('does not stop again when the script already called setProxy("none")', async () => {
        const { mockMitm, captureRunner } = setup();
        const auto = createAdminScript(`
          export default async function(d: any) {
            await d.setProxy('normal');
            await d.setProxy('none');
          }
        `);

        const result = await captureRunner.runAutomation(auto.id, 'test-device', 'manual');

        expect(result.success).toBe(true);
        expect(mockMitm.stopCapture).toHaveBeenCalledTimes(1);
      });

      it('kills a timed-out script so it cannot start a capture after cleanup', async () => {
        const { mockMitm, captureRunner } = setup();
        const auto = createAdminScript(`
          export default async function(d: any) {
            await new Promise(r => setTimeout(r, 400));
            await d.setProxy('normal');
          }
        `, { timeoutMs: 100 });

        const result = await captureRunner.runAutomation(auto.id, 'test-device', 'manual');
        expect(result.success).toBe(false);
        const session = db.select().from(schema.automationSessions)
          .where(eq(schema.automationSessions.id, result.sessionId)).all()[0];
        expect(session.status).toBe('failed');
        expect(session.logs).toContain('timed out');

        // Give a surviving isolate time to wake up and call setProxy.
        await sleep(600);
        expect(mockMitm.startCapture).not.toHaveBeenCalled();
        expect(mockMitm.isCapturing('test-device')).toBe(false);
      });

      it('tears down a capture whose startup was still in flight when the run ended', async () => {
        const { mockMitm, mockDm, captureRunner } = setup();
        // startCapture takes longer than the automation timeout, so the
        // runner's cleanup runs before mitmproxy reports it is capturing.
        let capturing = false;
        mockMitm.isCapturing.mockImplementation(() => capturing);
        mockMitm.stopCapture.mockImplementation(async () => { capturing = false; });
        mockMitm.startCapture.mockImplementation(async () => {
          await sleep(400);
          capturing = true;
          return mockTunnelInfo;
        });
        const auto = createAdminScript(`
          export default async function(d: any) {
            await d.setProxy('normal');
          }
        `, { timeoutMs: 100 });

        const result = await captureRunner.runAutomation(auto.id, 'test-device', 'manual');
        expect(result.success).toBe(false);

        await vi.waitFor(() => expect(mockMitm.startCapture).toHaveBeenCalled());
        await sleep(600);
        expect(mockMitm.isCapturing('test-device')).toBe(false);
        expect(mockDm.activateWireGuardTunnel).not.toHaveBeenCalled();
      });
    });

    it('passes interceptHooks=true in mitmproxy options', async () => {
      const mockMitm = createMockMitmproxyManager();
      const captureRunner = new AutomationRunner(db, bridgeManager, compiler, mockMitm as any);

      const auto = createAutomation(
        `export default async function(d: any) { }`,
        { requiresHttpsCapture: true },
      );

      await captureRunner.runAutomation(auto.id, 'test-device', 'manual');

      expect(mockMitm.startCapture).toHaveBeenCalled();
      const captureOptions = mockMitm.startCapture.mock.calls[0][1];
      expect(captureOptions.interceptHooks).toBe(true);
    });

    it('clears hooks in finally block', async () => {
      const registry = new TrafficHookRegistry();
      const clearSpy = vi.spyOn(registry, 'clearHooks');
      const captureRunner = new AutomationRunner(db, bridgeManager, compiler, undefined, undefined, registry);

      const auto = createAutomation(
        `export default async function(d: any) { }`,
      );

      await captureRunner.runAutomation(auto.id, 'test-device', 'manual');

      expect(clearSpy).toHaveBeenCalledWith('test-device');
    });
  });

  describe('runRules', () => {
    const emptyDom = {
      className: 'FrameLayout', text: '', resourceId: '', description: '',
      bounds: [0, 0, 1080, 1920], clickable: false, enabled: true, children: [],
    };

    function createMockDevice(extra?: Record<string, any>) {
      return {
        getDeviceId: vi.fn().mockReturnValue('test-device'),
        getDOM: vi.fn().mockResolvedValue(emptyDom),
        setCachedDOM: vi.fn(),
        clearCachedDOM: vi.fn(),
        ...extra,
      } as any;
    }

    it('executes rules in priority order', async () => {
      const ruleOrder: number[] = [];
      createAutomation(`
        export default async function(d: any) {
          await d.pressKey('2');
        }
      `, { isRule: true, priority: 2 });

      createAutomation(`
        export default async function(d: any) {
          await d.pressKey('1');
        }
      `, { isRule: true, priority: 1 });

      const mockDevice = createMockDevice({ pressKey: vi.fn(async (key: string) => { ruleOrder.push(Number(key)); }) });
      await runner.runRules(mockDevice);

      expect(ruleOrder).toEqual([1, 2]);
    });

    it('captures DOM once and caches it for all rules', async () => {
      createAutomation(`
        export default async function(d: any) {}
      `, { isRule: true, priority: 1 });
      createAutomation(`
        export default async function(d: any) {}
      `, { isRule: true, priority: 2 });

      const mockDevice = createMockDevice();
      await runner.runRules(mockDevice);

      expect(mockDevice.getDOM).toHaveBeenCalledOnce();
      expect(mockDevice.setCachedDOM).toHaveBeenCalledWith(emptyDom);
      expect(mockDevice.clearCachedDOM).toHaveBeenCalledOnce();
    });

    it('clears cached DOM even when a rule throws', async () => {
      createAutomation(`
        export default async function(d: any) {
          throw new Error('Rule fails');
        }
      `, { isRule: true, priority: 1 });

      const mockDevice = createMockDevice();
      await runner.runRules(mockDevice);

      expect(mockDevice.clearCachedDOM).toHaveBeenCalledOnce();
    });

    it('does not recurse when running rules', async () => {
      let callCount = 0;
      createAutomation(`
        export default async function(d: any) {
          await d.pressKey('go');
        }
      `, { isRule: true, priority: 1 });

      const mockDevice = createMockDevice({ pressKey: vi.fn(async () => { callCount++; }) });

      // Simulate concurrent rule execution
      await Promise.all([
        runner.runRules(mockDevice),
        runner.runRules(mockDevice),
      ]);

      // Should only execute once due to non-recursive guard
      expect(callCount).toBe(1);
    });

    it('continues executing remaining rules if one fails', async () => {
      let rule2Ran = false;
      createAutomation(`
        export default async function(d: any) {
          throw new Error('Rule 1 fails');
        }
      `, { isRule: true, priority: 1 });

      createAutomation(`
        export default async function(d: any) {
          await d.pressKey('rule2');
        }
      `, { isRule: true, priority: 2 });

      const mockDevice = createMockDevice({ pressKey: vi.fn(async () => { rule2Ran = true; }) });
      await runner.runRules(mockDevice);

      expect(rule2Ran).toBe(true);
    });

    it('excludes disabled rules from getRules', () => {
      createAutomation('export default async function(d: any) {}', { isRule: true, priority: 1, enabled: true });
      createAutomation('export default async function(d: any) {}', { isRule: true, priority: 2, enabled: false });

      const rules = runner.getRules();
      expect(rules).toHaveLength(1);
      expect(rules[0].priority).toBe(1);
    });
  });

  describe('getCaptureRules', () => {
    it('returns enabled capture rules ordered by priority', () => {
      createAutomation('export default async function(d: any) {}', { isCaptureRule: true, priority: 10, name: 'CR High' });
      createAutomation('export default async function(d: any) {}', { isCaptureRule: true, priority: 1, name: 'CR Low' });
      createAutomation('export default async function(d: any) {}', { isRule: true, priority: 5, name: 'Regular Rule' });
      createAutomation('export default async function(d: any) {}', { priority: 0, name: 'Regular Auto' });

      const captureRules = runner.getCaptureRules();
      expect(captureRules).toHaveLength(2);
      expect(captureRules[0].priority).toBe(1);
      expect(captureRules[1].priority).toBe(10);
    });

    it('excludes disabled capture rules', () => {
      createAutomation('export default async function(d: any) {}', { isCaptureRule: true, priority: 1, enabled: true });
      createAutomation('export default async function(d: any) {}', { isCaptureRule: true, priority: 2, enabled: false });

      const captureRules = runner.getCaptureRules();
      expect(captureRules).toHaveLength(1);
      expect(captureRules[0].priority).toBe(1);
    });

    it('returns empty array when no capture rules exist', () => {
      createAutomation('export default async function(d: any) {}', { isRule: true });
      createAutomation('export default async function(d: any) {}');

      const captureRules = runner.getCaptureRules();
      expect(captureRules).toHaveLength(0);
    });
  });

  describe('runCaptureRules', () => {
    it('executes capture rules', async () => {
      createAutomation(`
        export default async function(d: any) {
          d.__captureRule1 = true;
        }
      `, { isCaptureRule: true, priority: 1 });

      // Create a session for the run
      db.insert(schema.automationSessions).values({
        deviceId: 'test-device',
        status: 'running',
        triggerType: 'capture',
        startedAt: new Date(),
      }).run();
      const session = db.select().from(schema.automationSessions).all().pop()!;

      await runner.runCaptureRules('test-device', session.id);

      // The rule executed without error (DeviceAPIImpl constructor is called internally)
      // We can't easily check side effects on the internal DeviceAPI, but we verify no throw
    });

    it('clears hooks before executing capture rules', async () => {
      const registry = new TrafficHookRegistry();
      const clearSpy = vi.spyOn(registry, 'clearHooks');
      const captureRunner = new AutomationRunner(db, bridgeManager, compiler, undefined, undefined, registry);

      createAutomation(`
        export default async function(d: any) {}
      `, { isCaptureRule: true, priority: 1 });

      db.insert(schema.automationSessions).values({
        deviceId: 'test-device',
        status: 'running',
        triggerType: 'capture',
        startedAt: new Date(),
      }).run();
      const session = db.select().from(schema.automationSessions).all().pop()!;

      await captureRunner.runCaptureRules('test-device', session.id);

      expect(clearSpy).toHaveBeenCalledWith('test-device');
    });

    it('clears hooks even when no capture rules exist', async () => {
      const registry = new TrafficHookRegistry();
      const clearSpy = vi.spyOn(registry, 'clearHooks');
      const captureRunner = new AutomationRunner(db, bridgeManager, compiler, undefined, undefined, registry);

      await captureRunner.runCaptureRules('test-device', 1);

      expect(clearSpy).toHaveBeenCalledWith('test-device');
    });

    it('skips when no capture rules exist', async () => {
      createAutomation('export default async function(d: any) {}', { isRule: true });

      // Should return immediately without acquiring bridge
      await runner.runCaptureRules('test-device', 1);

      // getBridge should not have been called
      expect(bridgeManager.getBridge).not.toHaveBeenCalled();
    });

    it('continues if one capture rule fails', async () => {
      createAutomation(`
        export default async function(d: any) {
          throw new Error('fail');
        }
      `, { isCaptureRule: true, priority: 1, name: 'Failing CR' });

      createAutomation(`
        export default async function(d: any) {
          // second rule should still run
        }
      `, { isCaptureRule: true, priority: 2, name: 'Good CR' });

      db.insert(schema.automationSessions).values({
        deviceId: 'test-device',
        status: 'running',
        triggerType: 'capture',
        startedAt: new Date(),
      }).run();
      const session = db.select().from(schema.automationSessions).all().pop()!;

      // Should not throw
      await runner.runCaptureRules('test-device', session.id);
    });

    it('re-enables bridge idle timeout after execution', async () => {
      const mockBridge = {
        deviceId: 'test-device',
        port: 9100,
        process: {} as any,
        isRunning: () => true,
        resetIdleTimer: vi.fn(),
        disableIdleTimeout: vi.fn(),
        enableIdleTimeout: vi.fn(),
        stop: vi.fn(),
      };
      vi.spyOn(bridgeManager, 'getBridge').mockResolvedValue(mockBridge);

      createAutomation(`
        export default async function(d: any) {}
      `, { isCaptureRule: true, priority: 1 });

      db.insert(schema.automationSessions).values({
        deviceId: 'test-device',
        status: 'running',
        triggerType: 'capture',
        startedAt: new Date(),
      }).run();
      const session = db.select().from(schema.automationSessions).all().pop()!;

      await runner.runCaptureRules('test-device', session.id);

      expect(mockBridge.disableIdleTimeout).toHaveBeenCalled();
      expect(mockBridge.enableIdleTimeout).toHaveBeenCalled();
    });
  });

  describe('hookBus lifecycle hooks', () => {
    function makeBus() {
      return { define: vi.fn(), on: vi.fn(), off: vi.fn(), emit: vi.fn() };
    }

    it('emits session:created and automation:started when automation begins', async () => {
      const bus = makeBus();
      runner.setHookBus(bus as any);

      const auto = createAutomation(`export default async function(d: any) {}`);
      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(true);
      expect(bus.emit).toHaveBeenCalledWith('session:created', expect.objectContaining({
        sessionId: result.sessionId,
        deviceId: 'test-device',
        triggerType: 'manual',
      }));
      expect(bus.emit).toHaveBeenCalledWith('automation:started', expect.objectContaining({
        sessionId: result.sessionId,
        automationId: auto.id,
        deviceId: 'test-device',
        triggerType: 'manual',
      }));
    });

    it('emits automation:completed with success=true on successful run', async () => {
      const bus = makeBus();
      runner.setHookBus(bus as any);

      const auto = createAutomation(`export default async function(d: any) {}`);
      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(true);
      expect(bus.emit).toHaveBeenCalledWith('automation:completed', {
        sessionId: result.sessionId,
        automationId: auto.id,
        deviceId: 'test-device',
        success: true,
      });
    });

    it('emits automation:completed with success=false on failure', async () => {
      const bus = makeBus();
      runner.setHookBus(bus as any);

      const auto = createAutomation(`
        export default async function(d: any) {
          throw new Error('intentional failure');
        }
      `);
      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');

      expect(result.success).toBe(false);
      expect(bus.emit).toHaveBeenCalledWith('automation:completed', {
        sessionId: result.sessionId,
        automationId: auto.id,
        deviceId: 'test-device',
        success: false,
        error: 'intentional failure',
      });
    });

    it('does not throw when no hookBus is wired', async () => {
      // No setHookBus — hookBus stays null, optional chaining guards all emits
      const auto = createAutomation(`export default async function(d: any) {}`);
      const result = await runner.runAutomation(auto.id, 'test-device', 'manual');
      expect(result.success).toBe(true);
    });
  });
});
