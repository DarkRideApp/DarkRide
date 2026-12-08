import { eq, and, asc } from 'drizzle-orm';
import { automations, automationSessions, settings, fridaScripts, interceptRules, clientCerts, devices } from '../db/schema';
import type { AppDatabase } from '../db/index';
import { AutomationCompiler } from './automation-compiler';
import type { SandboxHandle } from './automation-sandbox';
import { PythonBridgeManager, type PythonBridge } from './python-bridge';
import { DeviceAPIImpl } from './device-api';
import { HttpAPIImpl } from './http-api';
import { broadcastToAll } from '../websocket/index';
import { createLoggers } from '../logs';
import type { MitmproxyManager } from './mitmproxy-manager';
import type { DeviceManager } from './device-manager';
import type { TrafficHookRegistry } from './traffic-hook-registry';
import { syncInterceptConfig } from './intercept-config-writer';
import type { NotificationService } from './notification-service';
import type { AiToolRegistry } from './ai-tools';
import type { IosDeviceManager } from './ios-device-manager';
import type { AutomationRunner as IAutomationRunner } from '@darkrideapp/plugin-sdk';
import type { SessionStatusUpdate } from '../../shared/types/websocket';
import type { TriggerType } from '../../shared/types/api';
import { DocumentStore } from './document-store';
import { currentAuthorId, resolveToolAccess, type ToolAccess } from './automation-authors';
import { isScriptCallable, requiredHostScope } from './automation-host-scopes';
import { scopeMatches } from '../auth/scope-matcher';
import { runWithCaller } from '../auth/request-caller';
import type { HookBus } from '@darkrideapp/plugin-sdk';
import { redactExecutionLog, redactingLog } from './execution-log-masking';

const { log, error } = createLoggers('automation-runner');

const DEFAULT_TIMEOUT_MS = 300_000; // 5 minutes
/**
 * How long an iOS run's setup waits for WebDriverAgent. This happens before the
 * run's own timeout and cancel are armed, and a first start can take minutes
 * (developer-image mount), so it is capped; the start carries on in the
 * background and UI calls work once it is up.
 */
const WDA_SETUP_WAIT_MS = 30_000;

export class AutomationRunner implements IAutomationRunner {
  private compiler: AutomationCompiler;
  private runningRules = new Set<string>();
  private notificationService?: NotificationService;
  private iosDeviceManager?: IosDeviceManager;
  private toolRegistry: AiToolRegistry | null = null;
  private hookBus: HookBus | null = null;
  // Persistent sandbox isolates for capture rules, keyed by deviceId.
  // Each handle keeps its isolate alive so registered hook callbacks can fire
  // after the rule's top-level code has returned. Disposed when capture stops
  // or capture rules are re-run for the device.
  private captureRuleIsolates = new Map<string, SandboxHandle[]>();
  // Active automation runs keyed by sessionId. The AbortController lets the
  // /v1/automation/session/:id/cancel endpoint (and the cancel_automation_run
  // tool) terminate a run mid-flight by killing the V8 isolate.
  private activeRuns = new Map<number, AbortController>();

  constructor(
    private db: AppDatabase,
    private bridgeManager: PythonBridgeManager,
    compiler?: AutomationCompiler,
    private mitmproxyManager?: MitmproxyManager,
    private deviceManager?: DeviceManager,
    private trafficHookRegistry?: TrafficHookRegistry,
  ) {
    this.compiler = compiler || new AutomationCompiler();
  }

  setHookBus(bus: HookBus): void {
    this.hookBus = bus;
  }

  setNotificationService(service: NotificationService) {
    this.notificationService = service;
  }

  /**
   * Cancel an in-flight automation run by sessionId. Returns true if a run
   * was found and aborted; false if no active run matches. The session row
   * is updated asynchronously to status='cancelled' by the runAutomation
   * catch block once the abort propagates.
   */
  cancelRun(sessionId: number): boolean {
    const controller = this.activeRuns.get(sessionId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  /** Currently-running session IDs. */
  getActiveRunSessionIds(): number[] {
    return [...this.activeRuns.keys()];
  }

  setIosDeviceManager(manager: IosDeviceManager) {
    this.iosDeviceManager = manager;
  }

  setToolRegistry(registry: AiToolRegistry): void {
    this.toolRegistry = registry;
  }

  /**
   * What the author's scopes allow right now, or a throw when nothing does. Read fresh on every call so a revoked scope applies at once.
   * `authorAtStart` is the author when the run began: if a different person saves the script mid-run, the old code must not inherit their authority.
   */
  private authorAccess(automationId: number, authorAtStart: number | null): Exclude<ToolAccess, { kind: 'denied' }> {
    if (currentAuthorId(this.db, automationId) !== authorAtStart) {
      throw new Error('Access denied: the script was saved by someone else while it was running.');
    }
    const access = resolveToolAccess(this.db, automationId);
    if (access.kind === 'denied') throw new Error(access.reason);
    return access;
  }

  /**
   * The author's access as it was when a run started, fixed for that run.
   * Every later check also needs it: a save during the run never widens what
   * the running code may do, and a run that started with no access keeps none.
   */
  private accessAtRunStart(automationId: number): { denied: string | null; restricted: boolean; snapshot: Set<string> | null } {
    const access = resolveToolAccess(this.db, automationId);
    if (access.kind === 'denied') return { denied: access.reason, restricted: true, snapshot: null };
    if (access.kind === 'trusted') return { denied: null, restricted: false, snapshot: null };
    return { denied: null, restricted: !access.mayUseUnscoped, snapshot: access.snapshot };
  }

  /**
   * A script's tools run with its author's scopes. The credential rule is
   * fixed when the run starts: if the code was saved by a restricted token,
   * every tools call in this run keeps that token's rule and is checked
   * against the scopes recorded then as well as the author's live access,
   * whatever is saved in the meantime. Each tool runs with a caller derived
   * from the author (a restricted token caller, or none), never with the
   * identity of whoever triggered the run, so direct, queued, scheduled and
   * passcode runs agree.
   */
  private buildToolsProxy(automationId: number): Record<string, (params: any) => Promise<any>> {
    if (!this.toolRegistry) return {};
    const registry = this.toolRegistry;
    const authorAtStart = currentAuthorId(this.db, automationId);
    const atStart = this.accessAtRunStart(automationId);
    return new Proxy({} as Record<string, (params: any) => Promise<any>>, {
      get: (_target, prop: string) => {
        return async (params: any) => {
          if (atStart.denied) throw new Error(atStart.denied);
          const access = this.authorAccess(automationId, authorAtStart);
          if (access.kind === 'scoped') {
            const mayUseUnscoped = access.mayUseUnscoped && !atStart.restricted;
            if (atStart.snapshot) registry.assertScope(prop, atStart.snapshot, mayUseUnscoped);
            registry.assertScope(prop, access.current, mayUseUnscoped);
            const scopes = atStart.snapshot ? narrowerScopes(atStart.snapshot, access.snapshot) : access.snapshot;
            const caller = mayUseUnscoped ? undefined : { via: 'apikey', effectiveScopes: scopes };
            return runWithCaller(caller, () =>
              registry.executeTool(prop, params, access.snapshot, undefined, undefined, mayUseUnscoped));
          }
          return runWithCaller(undefined, () => registry.executeTool(prop, params));
        };
      },
    });
  }

  /**
   * Refuses a host call that automation-host-scopes does not list, and one whose scope the script's author lacks,
   * now or when the run started.
   */
  private buildHostGate(automationId: number): (target: string, method: string) => void {
    const authorAtStart = currentAuthorId(this.db, automationId);
    const atStart = this.accessAtRunStart(automationId);
    return (target, method) => {
      if (!isScriptCallable(target, method)) throw new Error(`${target}.${method} is not available to scripts`);
      const scope = requiredHostScope(target, method);
      if (!scope) return;
      if (atStart.denied) throw new Error(atStart.denied);
      const access = this.authorAccess(automationId, authorAtStart);
      if (access.kind !== 'scoped') return;
      const covered = scopeMatches(access.snapshot, scope) && scopeMatches(access.current, scope)
        && (!atStart.snapshot || scopeMatches(atStart.snapshot, scope));
      if (!covered) throw new Error(`Insufficient scope: ${scope} required for ${target}.${method}`);
    };
  }

  async runAutomation(
    automationId: number,
    deviceId: string | undefined,
    triggerType: TriggerType,
  ): Promise<{ sessionId: number; success: boolean; error?: string }> {
    // 1. Fetch automation from DB
    const automation = this.db
      .select()
      .from(automations)
      .where(eq(automations.id, automationId))
      .all()[0];

    if (!automation) {
      throw new Error(`Automation ${automationId} not found`);
    }

    const needsDevice = automation.requiresDevice !== false;

    if (needsDevice && !deviceId) {
      throw new Error(`Automation "${automation.name}" requires a device but none was provided`);
    }

    // The platform decides which manager owns the busy lock, whether the ADB
    // keep-alives run, and how capture is wired. Detected once here, before
    // the busy lock, so every later branch (cleanup included) sees the same value.
    let devicePlatform: 'android' | 'ios' = 'android';
    if (needsDevice && deviceId) {
      const deviceRow = this.db.select().from(devices).where(eq(devices.id, deviceId)).all()[0];
      if (deviceRow?.platform === 'ios') {
        devicePlatform = 'ios';
      }
    }
    const isIos = devicePlatform === 'ios';
    // iOS devices have their own manager and busy set; Android (including
    // emulators) is owned by DeviceManager.
    const busyOwner = isIos ? this.iosDeviceManager : this.deviceManager;

    // Guard: reject if device is already busy (prevents concurrent automations)
    let busyAcquired = false;
    if (needsDevice && deviceId && busyOwner) {
      const acquired = busyOwner.tryAcquireBusy(deviceId, 'automation');
      if (!acquired) {
        throw new Error(`Device ${deviceId} is busy — another automation or capture is running`);
      }
      busyAcquired = true;

      // Defense-in-depth: also reject if mitmproxy is actively capturing for this device.
      // tryAcquireBusy above catches the normal case; this guards against any code path
      // that bypasses the busy lock (e.g. a legacy markBusy caller).
      if (this.mitmproxyManager?.isCapturing(deviceId)) {
        busyOwner.markIdle(deviceId);
        throw new Error(`Device ${deviceId} has an active capture session — stop it before running an automation`);
      }
    }

    // Outer try wraps all post-acquire setup (session insert, broadcast, keep-alives,
    // capture setup) so that any throw here still releases the busy lock. Without it,
    // a DB-locked insert or a crash in the capture startup would leave the device
    // permanently stuck in the "busy" state. The inner try/finally around the VM
    // execution handles its own cleanup; this wrapper only handles the pre-inner path.
    try {

    // 2. Create automation session. `managed` is denormalised at insert
    // from automation.managedBy IS NOT NULL so the session-history default
    // filter (hide-managed) is a plain column scan with no join. If the
    // automation row later gets orphaned from its plugin, the reconciler /
    // uninstall path back-fills these rows to managed=0 so the now
    // operator-owned automation's history becomes visible again.
    const insertResult = this.db
      .insert(automationSessions)
      .values({
        automationId,
        deviceId: deviceId ?? null,
        name: automation.name,
        status: 'running',
        triggerType,
        startedAt: new Date(),
        managed: automation.managedBy != null,
      })
      .run();

    // Use lastInsertRowid rather than .all().pop()! — the old pattern race-conditioned
    // under concurrent inserts to automation_sessions because better-sqlite3 runs
    // synchronously but unrelated callers on the same handle could land a row
    // between the insert and the select. Flagged independently 3× in the pre-launch
    // review (R-3, P-3, Q-1).
    const sessionId = Number(insertResult.lastInsertRowid);
    this.hookBus?.emit('session:created', { sessionId, deviceId, triggerType });
    this.hookBus?.emit('automation:started', { sessionId, automationId, deviceId, triggerType });

    // Broadcast running status
    this.broadcastSessionStatus(sessionId, 'running', automationId, deviceId, triggerType);

    log(`Starting automation "${automation.name}" (session ${sessionId})${deviceId ? ` on device ${deviceId}` : ' (deviceless)'}`);

    // Keep-alive: periodically refresh the busy timestamp so MAX_BUSY_IDLE
    // doesn't force-idle the device during long-running automations
    // (Android only — the iOS manager has no forced-idle sweep.)
    const busyKeepAlive = (needsDevice && deviceId && !isIos && this.deviceManager)
      ? setInterval(() => this.deviceManager!.refreshBusy(deviceId), 60_000)
      : null;

    // Screen keep-alive: periodically check screen is on and re-wake if needed.
    // Android only: it shells `dumpsys power` and dismisses the keyguard.
    const screenKeepAlive = (needsDevice && deviceId && !isIos && this.deviceManager)
      ? setInterval(async () => {
          try {
            const powerState = await this.deviceManager!.executeShellCommand(deviceId, 'dumpsys power | grep "Display Power"');
            if (powerState.includes('OFF')) {
              log(`Screen off during automation on ${deviceId}, re-waking`);
              await this.deviceManager!.unlockDevice(deviceId);
            }
          } catch {
            // Non-fatal — device may be temporarily unresponsive
          }
        }, 30_000)
      : null;

    // Create capture handlers early so initial startup can use shared TLS profile state.
    // On iOS they start the capture proxy only: the on-device WireGuard tunnel
    // and CA trust are driven over adb, which has no iOS equivalent.
    const captureHandlers = (needsDevice && deviceId && this.mitmproxyManager && this.deviceManager)
      ? this.createCaptureHandlers(deviceId, sessionId, isIos)
      : null;

    // Start HTTPS traffic capture if required
    let captureStarted = false;
    let tunnelActivated = false;
    if (needsDevice && deviceId && automation.requiresHttpsCapture && this.mitmproxyManager) {
      try {
        const tlsProfile = captureHandlers?.getTlsProfile();
        const tunnelInfo = await this.mitmproxyManager.startCapture(deviceId, {
          sessionId,
          deviceId,
          ...(tlsProfile ? { tlsProfile } : {}),
          interceptHooks: true,
        });
        captureStarted = true;

        if (isIos && this.mitmproxyManager.passthroughPort?.(deviceId) !== undefined) {
          // Always-on tunnel (ios-capture-tunnel.ts): the phone reconnects to the
          // recording mitmdump by itself. Wait for it, or the script's first
          // requests go out before the tunnel is back.
          await this.awaitIosTunnel(deviceId);
        } else if (isIos) {
          // iOS has no root, so the phone's WireGuard tunnel and CA trust are
          // set up by the user (QR scan). Only the proxy runs here; traffic
          // shows up once the tunnel is connected.
          log(`HTTPS capture proxy started for iOS device ${deviceId} — the phone must be connected to its WireGuard tunnel and trust the mitmproxy CA`);
        } else if (tunnelInfo && this.deviceManager) {
          try {
            await this.deviceManager.injectMitmproxyCaCert(deviceId);
            await this.deviceManager.activateWireGuardTunnel(deviceId, tunnelInfo);
            tunnelActivated = true;

            // Wait for full interception pipeline to be ready
            const interceptReady = await this.waitForInterceptReady(deviceId, sessionId);
            if (!interceptReady) {
              log(`HTTPS interception not confirmed for session ${sessionId}, proceeding anyway`);
            }
          } catch (tunnelErr: any) {
            log(`WireGuard tunnel failed (continuing anyway): ${tunnelErr.message}`);
          }
        }
      } catch (err: any) {
        log(`Failed to start HTTPS capture (continuing anyway): ${err.message}`);
      }
    }

    // Run capture rules if HTTPS capture was started
    if (captureStarted && deviceId) {
      try {
        await this.runCaptureRules(deviceId, sessionId);
      } catch (err: any) {
        log(`Capture rules failed (continuing anyway): ${err.message}`);
      }
    }

    let deviceAPI: DeviceAPIImpl | null = null;
    let bridge: PythonBridge | null = null;
    let httpAPI: HttpAPIImpl | null = null;

    try {
      // 3. Compile automation code
      const compiled = this.compiler.compileWithCache(
        automation.code,
        automationId.toString(),
      );

      // 4. Check for compilation errors
      const compileErrors = (compiled.diagnostics || []).filter(
        (d) => d.category === 1, // ts.DiagnosticCategory.Error
      );

      if (compileErrors.length > 0) {
        const errorMsg = compileErrors.map((d) =>
          typeof d.messageText === 'string'
            ? d.messageText
            : d.messageText.messageText,
        ).join('; ');

        this.updateSession(sessionId, 'failed', `Compilation errors: ${errorMsg}`);
        this.broadcastSessionStatus(sessionId, 'failed', automationId, deviceId, triggerType, errorMsg);
        return { sessionId, success: false, error: errorMsg };
      }

      // 5. Start Python bridge (only if device is needed and platform is Android)
      if (needsDevice && deviceId && devicePlatform === 'android') {
        bridge = await this.bridgeManager.getBridge(deviceId);
        bridge.disableIdleTimeout();
      }

      // 6. Create DeviceAPI instance + the server-side HttpAPI.
      //
      // We always create both — even for deviceless automations — so methods
      // that don't actually need a device (httpGet/httpPost/sleep/
      // getCredentials, http.*) still work. The DeviceAPIImpl constructor
      // takes `''` for deviceId and `0` for bridgePort in the deviceless
      // case; callBridge throws a clear "device required" error if those
      // device-only methods are called.
      const canCreateBridge = needsDevice && deviceId && (bridge || (devicePlatform === 'ios' && this.iosDeviceManager));
      deviceAPI = new DeviceAPIImpl(
        deviceId ?? '',
        bridge?.port ?? 0,
        sessionId,
        this.db,
        undefined,
        this.trafficHookRegistry,
        devicePlatform,
        canCreateBridge ? this.iosDeviceManager : null,
      );
      const execLogEarly = deviceAPI.getExecutionLog();
      httpAPI = new HttpAPIImpl(execLogEarly, this.db);

      // 6a. Wire proxy + TLS profile handlers.
      // Device-attached path uses the existing mitmproxy + WireGuard chain;
      // deviceless path delegates to httpAPI.setProxy so server-side fetch
      // (http.* and device.httpGet aliases) is routed through the proxy.
      // The user's automation calls device.setProxy(...) either way.
      if (canCreateBridge && captureHandlers) {
        deviceAPI.setProxyHandler(captureHandlers.proxyHandler);
        deviceAPI.setTlsProfileHandler(captureHandlers.tlsProfileHandler);
      } else {
        const httpApiRef = httpAPI;
        deviceAPI.setProxyHandler(async (mode, options) => {
          await httpApiRef.setProxy(mode, options);
        });
        // TLS profile spoofing for deviceless: route through the
        // server-side mitmproxy pool so outbound TLS uses the same
        // Python-side fingerprint logic as device traffic.
        deviceAPI.setTlsProfileHandler(async (profile) => {
          await httpApiRef.setTlsProfile(profile as 'default' | 'chrome' | 'okhttp');
        });
      }

      if (canCreateBridge && deviceId) {

        // 6b. Wire rules runner into DeviceAPI (skip for rules — they ARE the recovery mechanism)
        if (!automation.isRule) {
          deviceAPI.setRulesRunner(() => this.runRules(deviceAPI!));
        }

        // Wire Frida script resolver
        deviceAPI.setFridaScriptResolver(async (name: string) => {
          const script = this.db.select().from(fridaScripts)
            .where(eq(fridaScripts.name, name)).all()[0];
          return script?.code ?? null;
        });

        // 6c. Enable ATX-free mode for non-rule automations (3-4x faster DOM fetches)
        if (!automation.isRule) {
          try {
            await deviceAPI.setATXFree(true);
          } catch (err: any) {
            log(`Failed to enable ATX-free mode (continuing normally): ${err.message}`);
          }
        }

        // 6d. Wake screen and dismiss lock screen
        try {
          await deviceAPI.wakeAndUnlock();
        } catch (err: any) {
          log(`Wake/unlock failed (continuing anyway): ${err.message}`);
        }

        // 6e. iOS: UI automation (tap, type, DOM) goes through WebDriverAgent.
        // Start it now so the first device.* call doesn't fail. Scripts that
        // only launch apps or take screenshots work without it, so a failure
        // is logged, not fatal.
        if (isIos && this.iosDeviceManager) {
          try {
            await this.iosDeviceManager.launchWda(deviceId, { waitMs: WDA_SETUP_WAIT_MS });
          } catch (err: any) {
            log(`WebDriverAgent could not be started (UI calls such as click/setText/getDOM will fail): ${err.message}`);
          }
        }
      }

      // 7. Execute with timeout
      const timeoutMs = automation.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const rawDocStore = new DocumentStore(this.db);
      // For deviceless automations, create a minimal execution log
      const execLog = deviceAPI ? deviceAPI.getExecutionLog() : redactingLog<any>();
      const documentStore = {
        async getDoc(docId: string) {
          const start = Date.now();
          try {
            const result = await rawDocStore.getDoc(docId);
            execLog.push({ timestamp: new Date().toISOString(), method: 'getDoc', params: { docId }, result, durationMs: Date.now() - start });
            return result;
          } catch (err: any) {
            execLog.push({ timestamp: new Date().toISOString(), method: 'getDoc', params: { docId }, error: err.message, durationMs: Date.now() - start });
            throw err;
          }
        },
        async putDoc(docId: string, doc: any) {
          const start = Date.now();
          try {
            const result = await rawDocStore.putDoc(docId, doc);
            execLog.push({ timestamp: new Date().toISOString(), method: 'putDoc', params: { docId }, result, durationMs: Date.now() - start });
            return result;
          } catch (err: any) {
            execLog.push({ timestamp: new Date().toISOString(), method: 'putDoc', params: { docId }, error: err.message, durationMs: Date.now() - start });
            throw err;
          }
        },
      };

      // Build a console that logs to both the system logger and the execution timeline
      const automationLogger = createLoggers('automation');
      const makeConsoleMethod = (severity: 'log' | 'warn' | 'error') => (...args: any[]) => {
        const message = args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
        if (severity === 'error') automationLogger.error(message);
        else automationLogger.log(message);
        execLog.push({
          timestamp: new Date().toISOString(),
          method: `console.${severity}`,
          params: { message },
          durationMs: 0,
        });
      };
      const automationConsole = {
        log: makeConsoleMethod('log'),
        warn: makeConsoleMethod('warn'),
        error: makeConsoleMethod('error'),
      };

      // For deviceless automations we still pass a DeviceAPIImpl (created
      // above with bridgePort=0) so device-independent methods like
      // device.httpGet / device.sleep / device.getCredentials work. Device-
      // only methods throw a clear "requires device" error via callBridge.
      const apiForExecution = deviceAPI ?? { getExecutionLog: () => execLog } as any;
      // httpAPI was created earlier (step 6) so the proxy handler could be
      // wired before execute() runs.

      let timeoutHandle: ReturnType<typeof setTimeout>;
      // Per-run AbortController — lets cancelRun(sessionId) kill the
      // V8 isolate mid-flight. Stored on the runner so the API endpoint
      // and AI tool can reach it.
      const abortController = new AbortController();
      this.activeRuns.set(sessionId, abortController);
      // On timeout, reject first so the run fails with the timeout message
      // rather than as a cancel, then kill the isolate. Without the abort a
      // timed-out script keeps running after cleanup has released the device.
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(
          () => {
            reject(new Error(`Automation timed out after ${timeoutMs}ms`));
            abortController.abort();
          },
          timeoutMs,
        );
      });
      try {
        await Promise.race([
          this.compiler.execute(compiled.code, apiForExecution, {
            documentStore, console: automationConsole, tools: this.buildToolsProxy(automationId), httpAPI,
            authorizeHostCall: this.buildHostGate(automationId),
          }, { signal: abortController.signal }),
          timeoutPromise,
        ]);
      } finally {
        clearTimeout(timeoutHandle!);
        this.activeRuns.delete(sessionId);
      }

      // 8. Success — save execution log
      const executionLog = JSON.stringify(redactExecutionLog(deviceAPI ? deviceAPI.getExecutionLog() : execLog));
      this.updateSession(sessionId, 'success', executionLog);
      this.broadcastSessionStatus(sessionId, 'success', automationId, deviceId, triggerType);
      this.hookBus?.emit('automation:completed', { sessionId, automationId, deviceId, success: true });
      log(`Automation "${automation.name}" (session ${sessionId}) completed successfully`);
      return { sessionId, success: true };
    } catch (err: any) {
      // 9. Failure — capture error screenshot and save execution log.
      // AbortError gets the dedicated 'cancelled' status so the UI can
      // distinguish user-requested stops from real failures.
      const errorMsg = err.message || 'Unknown error';
      const isCancelled = err?.name === 'AbortError';
      const finalStatus: 'cancelled' | 'failed' = isCancelled ? 'cancelled' : 'failed';
      if (isCancelled) {
        log(`Automation "${automation.name}" (session ${sessionId}) cancelled`);
      } else {
        error(`Automation "${automation.name}" (session ${sessionId}) failed: ${errorMsg}`);
      }
      const logEntries = deviceAPI ? deviceAPI.getExecutionLog() : [];

      // Try to capture a screenshot showing the device state at the time of error
      let errorScreenshot: string | undefined;
      if (deviceAPI && !isCancelled) {
        try {
          errorScreenshot = await deviceAPI.takeScreenshot('error');
        } catch { /* ignore screenshot failure */ }
      }

      logEntries.push({
        timestamp: new Date().toISOString(),
        method: isCancelled ? '__cancelled__' : '__error__',
        params: {},
        error: errorMsg,
        durationMs: 0,
        ...(errorScreenshot ? { screenshotFilename: errorScreenshot } : {}),
      });
      this.updateSession(sessionId, finalStatus, JSON.stringify(redactExecutionLog(logEntries)));
      this.broadcastSessionStatus(sessionId, finalStatus, automationId, deviceId, triggerType, errorMsg);
      this.hookBus?.emit('automation:completed', { sessionId, automationId, deviceId, success: false, error: errorMsg });
      return { sessionId, success: false, error: errorMsg };
    } finally {
      // Stop keep-alive timers
      if (busyKeepAlive) clearInterval(busyKeepAlive);
      if (screenKeepAlive) clearInterval(screenKeepAlive);
      // Clean up Frida sessions
      if (deviceAPI) {
        try {
          const fridaImpl = deviceAPI.frida as any;
          if (fridaImpl?.cleanup) await fridaImpl.cleanup();
        } catch (err: any) { error(`Failed to clean up Frida: ${err.message}`); }
      }
      // Clear any traffic hooks registered by this automation
      if (deviceId && this.trafficHookRegistry) {
        this.trafficHookRegistry.clearHooks(deviceId);
      }
      // Clean up session-scoped intercept rules and client certs
      try {
        this.db.delete(interceptRules).where(eq(interceptRules.sessionId, sessionId)).run();
        this.db.delete(clientCerts).where(eq(clientCerts.sessionId, sessionId)).run();
        syncInterceptConfig(this.db);
      } catch (err: any) {
        error(`Failed to clean up session-scoped intercept rules/certs: ${err.message}`);
      }
      // Re-enable bridge idle timeout so it gets cleaned up after automation
      if (bridge && bridge.isRunning()) {
        bridge.enableIdleTimeout();
      }
      // Release any proxy dispatcher sockets held by HttpAPI.
      try { await httpAPI?.dispose(); } catch { /* best-effort */ }
      // Disable ATX-free mode (restart ATX for live streaming).
      // Only matters when we actually attached to an Android device — the
      // matching enable at startup is gated on canCreateBridge && !isRule.
      // For deviceless / iOS runs there's nothing to undo.
      if (deviceAPI && !automation.isRule && bridge) {
        try { await deviceAPI.setATXFree(false); }
        catch (err: any) { error(`Failed to disable ATX-free mode: ${err.message}`); }
      }
      // Lock the script's proxy handlers first so a setProxy still in flight
      // tears down its own capture instead of starting one after cleanup.
      const scriptCaptureStarted = captureHandlers?.close() ?? false;
      // Tunnel down before mitmproxy stops, so the device is never routed
      // into a dead proxy. tunnelActivated only covers requiresHttpsCapture;
      // a tunnel setProxy brought up is deactivated here too, ignoring the
      // error when there was none.
      if (deviceId && this.deviceManager && !isIos) {
        try { await this.deviceManager.deactivateWireGuardTunnel(deviceId); }
        catch (err: any) {
          if (tunnelActivated) error(`Failed to deactivate WireGuard tunnel: ${err.message}`);
        }
      }
      // Clean up mitmproxy for both requiresHttpsCapture and setProxy captures.
      // Only stop a capture THIS run started; a user-initiated capture that was
      // already running is left alone.
      if ((captureStarted || scriptCaptureStarted) && deviceId && this.mitmproxyManager?.isCapturing(deviceId)) {
        try { await this.mitmproxyManager.stopCapture(deviceId); }
        catch (err: any) { error(`Failed to stop HTTPS capture: ${err.message}`); }
      }
      // Mark device as idle so standby timer can manage it again. Release on
      // the manager that granted the lock (iOS devices have their own).
      if (deviceId) {
        busyOwner?.markIdle(deviceId);
      }
      // Turn screen off after scheduled automations to save battery (Android: adb keyevent;
      // iOS: the side button over HID, or WebDriverAgent's lock)
      if (deviceId && triggerType === 'schedule' && this.deviceManager && !isIos) {
        try { await this.deviceManager.executeShellCommand(deviceId, 'input keyevent KEYCODE_SLEEP'); }
        catch (err: any) { error(`Failed to turn screen off after scheduled automation: ${err.message}`); }
      }
      if (deviceId && triggerType === 'schedule' && isIos && this.iosDeviceManager) {
        try { await this.iosDeviceManager.sleepDevice(deviceId); }
        catch (err: any) { log(`Could not turn the iPhone's screen off after the scheduled automation: ${err.message}`); }
      }
    }

    } catch (outerErr: any) {
      // Something threw before the inner try/catch/finally could cover it
      // (e.g. session insert failed on a locked DB, or startCapture crashed).
      // The inner finally's markIdle hasn't run because we never reached the
      // inner try block — release the busy lock here so the device isn't
      // permanently stuck.
      if (busyAcquired && deviceId) {
        try { busyOwner?.markIdle(deviceId); }
        catch { /* best-effort — device may already be gone */ }
      }
      throw outerErr;
    }
  }

  // Rule system

  getRules(): Array<{
    id: number;
    name: string;
    code: string;
    priority: number | null;
  }> {
    return this.db
      .select({ id: automations.id, name: automations.name, code: automations.code, priority: automations.priority })
      .from(automations)
      .where(and(eq(automations.isRule, true), eq(automations.enabled, true)))
      .orderBy(asc(automations.priority))
      .all();
  }

  getCaptureRules(): Array<{
    id: number;
    name: string;
    code: string;
    priority: number | null;
  }> {
    return this.db
      .select({ id: automations.id, name: automations.name, code: automations.code, priority: automations.priority })
      .from(automations)
      .where(and(eq(automations.isCaptureRule, true), eq(automations.enabled, true)))
      .orderBy(asc(automations.priority))
      .all();
  }

  async runCaptureRules(deviceId: string, sessionId: number): Promise<void> {
    // Clear existing hooks and dispose any still-alive rule isolates from a
    // previous run — new rules replace them atomically.
    if (this.trafficHookRegistry) {
      this.trafficHookRegistry.clearHooks(deviceId);
    }
    this.disposeCaptureRuleIsolates(deviceId);

    const captureRules = this.getCaptureRules();
    if (captureRules.length === 0) return;

    log(`Running ${captureRules.length} capture rule(s) for device ${deviceId}`);

    let bridge: PythonBridge | null = null;
    try {
      // Detect device platform
      let rulePlatform: 'android' | 'ios' = 'android';
      const deviceRow = this.db.select().from(devices).where(eq(devices.id, deviceId)).all()[0];
      if (deviceRow?.platform === 'ios') {
        rulePlatform = 'ios';
      }

      if (rulePlatform === 'android') {
        bridge = await this.bridgeManager.getBridge(deviceId);
        bridge.disableIdleTimeout();
      }

      const deviceAPI = new DeviceAPIImpl(
        deviceId,
        bridge?.port ?? 0, // 0 is safe: iOS path never calls callBridge()
        sessionId,
        this.db,
        undefined,
        this.trafficHookRegistry,
        rulePlatform,
        this.iosDeviceManager,
      );
      const documentStore = new DocumentStore(this.db);

      for (const rule of captureRules) {
        try {
          const compiled = this.compiler.compileWithCache(rule.code, `capture-rule-${rule.id}`);
          if (compiled.diagnostics?.some((d) => d.category === 1)) {
            error(`Capture rule "${rule.name}" has compilation errors, skipping`);
            continue;
          }
          // Capture rules register traffic hooks whose callbacks fire AFTER
          // the rule's top-level code returns. The isolate must stay alive
          // for those callbacks to run, so we retain the dispose handle.
          const handle = await this.compiler.execute(
            compiled.code,
            deviceAPI,
            { documentStore, tools: this.buildToolsProxy(rule.id), authorizeHostCall: this.buildHostGate(rule.id) },
            { keepAlive: true },
          );
          const handles = this.captureRuleIsolates.get(deviceId) ?? [];
          handles.push(handle);
          this.captureRuleIsolates.set(deviceId, handles);
          log(`Capture rule "${rule.name}" executed successfully`);
        } catch (err: any) {
          error(`Capture rule "${rule.name}" failed: ${err.message}`);
        }
      }
    } catch (err: any) {
      error(`Failed to run capture rules: ${err.message}`);
    } finally {
      if (bridge && bridge.isRunning()) {
        bridge.enableIdleTimeout();
      }
    }
  }

  /**
   * Dispose every persistent capture-rule isolate for a device. Called when
   * capture stops or when rules are re-run. Safe to call when there are no
   * active isolates.
   */
  disposeCaptureRuleIsolates(deviceId: string): void {
    const handles = this.captureRuleIsolates.get(deviceId);
    if (!handles) return;
    for (const h of handles) {
      try { h.dispose(); } catch (err: any) {
        error(`Failed to dispose capture-rule isolate for ${deviceId}: ${err.message}`);
      }
    }
    this.captureRuleIsolates.delete(deviceId);
  }

  async runRules(deviceAPI: DeviceAPIImpl): Promise<void> {
    const did = deviceAPI.getDeviceId();
    // Non-recursive guard (per-device)
    if (this.runningRules.has(did)) return;
    this.runningRules.add(did);

    try {
      const rules = this.getRules();
      if (rules.length === 0) return;

      // Capture DOM once for all rules to avoid repeated dump_hierarchy calls
      const dom = await deviceAPI.getDOM();
      deviceAPI.setCachedDOM(dom);

      const documentStore = new DocumentStore(this.db);

      for (const rule of rules) {
        try {
          const compiled = this.compiler.compileWithCache(
            rule.code,
            `rule-${rule.id}`,
          );

          if (compiled.diagnostics?.some((d) => d.category === 1)) {
            error(`Rule "${rule.name}" has compilation errors, skipping`);
            continue;
          }

          await this.compiler.execute(compiled.code, deviceAPI, {
            documentStore, tools: this.buildToolsProxy(rule.id), authorizeHostCall: this.buildHostGate(rule.id),
          });
        } catch (err: any) {
          error(`Rule "${rule.name}" failed: ${err.message}`);
        }
      }
    } finally {
      deviceAPI.clearCachedDOM();
      this.runningRules.delete(did);
    }
  }

  /**
   * Create proxy and TLS profile handler closures that share state.
   *
   * The handlers remember whether the script started a capture itself via
   * device.setProxy(), so the runner's cleanup can stop it on a throw,
   * timeout, or cancel. close() ends the handlers' life: it reports that
   * flag and makes any later or still-in-flight setProxy tear down what it
   * started instead of leaving an orphaned capture on the device.
   */
  /**
   * After a capture (re)start on an iPhone with an always-on tunnel, wait for
   * the phone to reconnect (MitmproxyManager.awaitTunnel), so a script's
   * requests do not go out into the gap. Returns at once for other devices.
   */
  private async awaitIosTunnel(deviceId: string): Promise<void> {
    const back = await this.mitmproxyManager?.awaitTunnel?.(deviceId);
    if (back === false) log(`iPhone ${deviceId} did not reconnect to the capture tunnel in time; running anyway`);
  }

  private createCaptureHandlers(deviceId: string, sessionId: number, isIos = false) {
    let currentTlsProfile: string = 'default';
    let scriptCaptureStarted = false;
    let closed = false;

    // iOS has no adb: the phone's WireGuard tunnel and CA trust are set up by
    // the user, so only the capture proxy itself is started and stopped here.
    const deactivateTunnel = async (): Promise<void> => {
      if (isIos) return;
      await this.deviceManager?.deactivateWireGuardTunnel(deviceId);
    };

    // Called after each await in a capture start. Returns true when the run
    // ended meanwhile, after undoing whatever this start set up.
    const abandonIfClosed = async (): Promise<boolean> => {
      if (!closed) return false;
      try { await deactivateTunnel(); }
      catch { /* tunnel may not be active */ }
      if (this.mitmproxyManager?.isCapturing(deviceId)) {
        try { await this.mitmproxyManager.stopCapture(deviceId); }
        catch (err: any) { error(`Failed to stop capture started after run ended: ${err.message}`); }
      }
      log(`setProxy: run ${sessionId} ended during capture startup, tore it down for ${deviceId}`);
      return true;
    };

    const proxyHandler = async (mode: 'none' | 'normal' | 'nordvpn', options?: { country?: string }) => {
      if (!this.mitmproxyManager || !this.deviceManager) {
        throw new Error('Proxy infrastructure not available');
      }
      if (closed) {
        throw new Error('Automation run has ended; setProxy is no longer available');
      }

      if (mode === 'none') {
        // Tear down proxy if running
        if (this.mitmproxyManager.isCapturing(deviceId)) {
          await this.mitmproxyManager.stopCapture(deviceId);
          try { await deactivateTunnel(); }
          catch { /* tunnel may not be active */ }
          log(`setProxy('none'): stopped proxy for ${deviceId}`);
        }
        scriptCaptureStarted = false;
        return;
      }

      // Build mitmproxy options
      const mitmOptions: any = { sessionId, deviceId, tlsProfile: currentTlsProfile, interceptHooks: true };

      if (mode === 'nordvpn') {
        // Read NordVPN credentials from settings
        const usernameRow = this.db
          .select()
          .from(settings)
          .where(eq(settings.key, 'nordvpn_username'))
          .all()[0];
        const passwordRow = this.db
          .select()
          .from(settings)
          .where(eq(settings.key, 'nordvpn_password'))
          .all()[0];

        if (!usernameRow || !passwordRow) {
          throw new Error('NordVPN credentials not configured. Set them in Settings.');
        }

        mitmOptions.socks5Proxy = {
          host: `${options!.country}.socks.nordhold.net`,
          port: 1080,
          username: usernameRow.value,
          password: passwordRow.value,
        };
        mitmOptions.useProxy = false; // Skip normal proxy rotation
      } else {
        // mode === 'normal': use existing proxy rotation
        mitmOptions.useProxy = true;
      }

      // Mark before awaiting: if the run ends while mitmproxy is starting,
      // cleanup must still treat this capture as the run's own.
      scriptCaptureStarted = true;

      if (this.mitmproxyManager.isCapturing(deviceId)) {
        // Restart with new config
        const tunnelInfo = await this.mitmproxyManager.restartCapture(deviceId, mitmOptions);
        if (isIos) await this.awaitIosTunnel(deviceId);
        if (await abandonIfClosed()) return;
        if (tunnelInfo && !isIos) {
          try {
            await this.deviceManager.activateWireGuardTunnel(deviceId, tunnelInfo);
          } catch (err: any) {
            log(`WireGuard reactivation failed: ${err.message}`);
          }
          if (await abandonIfClosed()) return;
        }
      } else {
        // First time — full WireGuard + mitmproxy startup
        const tunnelInfo = await this.mitmproxyManager.startCapture(deviceId, mitmOptions);
        if (isIos) await this.awaitIosTunnel(deviceId);
        if (await abandonIfClosed()) return;
        if (tunnelInfo && !isIos) {
          try {
            await this.deviceManager.injectMitmproxyCaCert(deviceId);
            if (await abandonIfClosed()) return;
            await this.deviceManager.activateWireGuardTunnel(deviceId, tunnelInfo);
            if (await abandonIfClosed()) return;
            await this.waitForInterceptReady(deviceId, sessionId);
          } catch (err: any) {
            log(`WireGuard tunnel setup failed: ${err.message}`);
          }
          if (await abandonIfClosed()) return;
        }
      }

      log(`setProxy('${mode}'${options?.country ? `, country=${options.country}` : ''}): configured for ${deviceId}`);
    };

    const tlsProfileHandler = async (profile: string) => {
      if (closed) {
        throw new Error('Automation run has ended; setTlsProfile is no longer available');
      }
      currentTlsProfile = profile;

      if (this.mitmproxyManager?.isCapturing(deviceId)) {
        const tunnelInfo = await this.mitmproxyManager.restartCapture(deviceId, {
          sessionId,
          deviceId,
          tlsProfile: profile,
          interceptHooks: true,
        });
        if (isIos) await this.awaitIosTunnel(deviceId);
        if (tunnelInfo && this.deviceManager && !isIos) {
          try {
            await this.deviceManager.activateWireGuardTunnel(deviceId, tunnelInfo);
          } catch (err: any) {
            log(`WireGuard reactivation failed after TLS profile change: ${err.message}`);
          }
        }
        log(`setTlsProfile('${profile}'): restarted capture for ${deviceId}`);
      } else {
        log(`setTlsProfile('${profile}'): stored for next capture start on ${deviceId}`);
      }
    };

    /** Lock the handlers and report whether the script left a capture of its own running. */
    const close = (): boolean => {
      closed = true;
      return scriptCaptureStarted;
    };

    return { proxyHandler, tlsProfileHandler, getTlsProfile: () => currentTlsProfile, close };
  }

  /**
   * Wait for tunnel connectivity by making a test HTTP request from the device.
   * Retries until curl succeeds, confirming the tunnel is routing traffic.
   */
  private async waitForInterceptReady(
    deviceId: string,
    _sessionId: number,
    maxAttempts: number = 5,
    intervalMs: number = 1000,
  ): Promise<boolean> {
    if (!this.deviceManager) return false;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const result = await this.deviceManager.testTunnelConnectivity(deviceId);
      if (result.success) {
        log(`Tunnel ready (attempt ${attempt}/${maxAttempts})`);
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }

    return false;
  }

  private updateSession(
    sessionId: number,
    status: 'success' | 'failed' | 'cancelled',
    logs?: string,
  ): void {
    const updates: Record<string, any> = {
      status,
      completedAt: new Date(),
    };
    if (logs !== undefined) updates.logs = logs;

    this.db
      .update(automationSessions)
      .set(updates)
      .where(eq(automationSessions.id, sessionId))
      .run();
  }

  /**
   * Record a "this automation was queued but never got to run" outcome as a
   * regular failed automation_sessions row + broadcast + notification.
   *
   * Called by AutomationScheduler when a queued entry waits past its deadline
   * (default 5 min) without a matching available device. The operator then
   * sees it in the normal automation session history with the reason, instead
   * of having to inspect the live queue tab to notice things are stuck.
   */
  recordQueueTimeout(
    automationId: number,
    triggerType: TriggerType,
    errorMsg: string,
  ): void {
    const automation = this.db
      .select({ name: automations.name, managedBy: automations.managedBy })
      .from(automations)
      .where(eq(automations.id, automationId))
      .all()[0];
    const name = automation?.name ?? `Automation #${automationId}`;
    const now = new Date();
    // If the automation row was deleted while the entry sat in the queue,
    // the FK from automation_sessions.automation_id would reject our insert
    // and the timeout would never get surfaced. Schema marks the column
    // nullable for exactly this case — fall back to null so the failed
    // session still shows up in history under its captured name.
    const automationIdForRow = automation ? automationId : null;

    const insertResult = this.db
      .insert(automationSessions)
      .values({
        automationId: automationIdForRow,
        deviceId: null,
        name,
        status: 'failed',
        triggerType,
        startedAt: now,
        completedAt: now,
        // The schema doesn't have a dedicated error column — runner uses `logs`
        // for both successful execution traces and failure reasons (see
        // updateSession()), so do the same here.
        logs: errorMsg,
        // Denormalised from the live row; if the row is gone (FK fall-back
        // above) treat it as not-managed so the timeout shows up in the
        // operator's default history view alongside their other failures.
        managed: automation?.managedBy != null,
      })
      .run();
    const sessionId = Number(insertResult.lastInsertRowid);

    error(`Automation "${name}" (session ${sessionId}) dropped from queue: ${errorMsg}`);

    // broadcastSessionStatus also fires the notificationService for failed
    // status, so operators get the same push/desktop notification as a
    // regular run failure — no separate notification path.
    this.broadcastSessionStatus(
      sessionId,
      'failed',
      automationIdForRow ?? undefined,
      undefined,
      triggerType,
      errorMsg,
    );
  }

  private broadcastSessionStatus(
    sessionId: number,
    status: 'running' | 'success' | 'failed' | 'cancelled',
    automationId?: number,
    deviceId?: string,
    triggerType?: TriggerType,
    errorMsg?: string,
  ): void {
    const message: SessionStatusUpdate = {
      type: 'session-status',
      sessionId,
      automationId,
      deviceId,
      status,
      triggerType,
      completedAt: status !== 'running' ? new Date().toISOString() : undefined,
    };
    broadcastToAll(message);

    // Emit notifications for terminal states. Managed automations are
    // suppressed by default — the operator didn't author the script and
    // most plugins surface health in their own UI by reading sessions.
    // Plugins that want the standard pipeline opt in by setting
    // emitFailureNotification=true on the declared entry, which the
    // reconciler writes into the automations row.
    if (this.notificationService && (status === 'success' || status === 'failed')) {
      const row = automationId
        ? this.db
            .select({
              name: automations.name,
              managedBy: automations.managedBy,
              emitFailureNotification: automations.emitFailureNotification,
            })
            .from(automations)
            .where(eq(automations.id, automationId))
            .all()[0]
        : undefined;
      const automationName = row?.name ?? (automationId ? `#${automationId}` : `Session #${sessionId}`);

      // Suppress for managed rows that didn't opt in.
      const isManagedSuppressed = row?.managedBy != null && row.emitFailureNotification === false;
      if (!isManagedSuppressed) {
        this.notificationService.emit({
          type: status === 'success' ? 'automation:success' : 'automation:failure',
          title: status === 'success'
            ? `Automation "${automationName}" completed`
            : `Automation "${automationName}" failed`,
          body: status === 'failed' && errorMsg ? errorMsg : '',
          sourceType: 'automation',
          sourceId: String(sessionId),
          url: `/ui/automations/session/${sessionId}`,
        });
      }
    }
  }
}

/** The scopes both sets allow: each grant of one that the other covers. */
function narrowerScopes(a: Set<string>, b: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const sc of a) if (scopeMatches(b, sc)) out.add(sc);
  for (const sc of b) if (scopeMatches(a, sc)) out.add(sc);
  return out;
}
