import { spawn, ChildProcess } from 'child_process';
import net from 'net';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { createLoggers } from '../logs';
import { ProxyRotator } from './proxy-rotator';
import { ensureConfigs, getDeviceLanIp, type WireGuardTunnelInfo } from './wireguard-config';
import { getBlocklistPath } from './blocklist-writer';
import { getHiddenlistPath } from './hiddenlist-writer';
import { SocksProxyServer } from './socks-proxy-server';
import { syncInterceptConfig, getInterceptConfigPath } from './intercept-config-writer';
import { writeHoldConfig, getInterceptHoldConfigPath } from './intercept-hold-config-writer';
import { getArmed, dropAllHeld } from './intercept-hold-store';
import { clearWsFlowMap } from '../api/traffic';
import { resolveVenvBin } from './venv-bin';
import type { AppDatabase } from '../db';
import { bridgeChildEnv } from '../auth/bridge-token';

const { log, error } = createLoggers('mitmproxy-manager');

/** Ask the OS for a free TCP port on 127.0.0.1. Subject to TOCTOU but acceptable here. */
async function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Persistent directory for mitmproxy CA certs. Uses MITMPROXY_DATA env var
 * (set in Dockerfile/ansible) or falls back to ~/.mitmproxy.
 * This ensures the same CA cert is reused across restarts so devices
 * (especially iPhones) don't need to reinstall the certificate.
 */
export function getMitmproxyConfdir(): string {
  return process.env.MITMPROXY_DATA
    ? path.resolve(process.env.MITMPROXY_DATA)
    : path.join(os.homedir(), '.mitmproxy');
}

/**
 * If certs exist in ~/.mitmproxy but not in the configured confdir,
 * copy them over so existing installations keep working.
 */
function migrateCertsIfNeeded(confdir: string): void {
  const defaultDir = path.join(os.homedir(), '.mitmproxy');
  if (confdir === defaultDir) return;

  const certFile = 'mitmproxy-ca.pem';
  const target = path.join(confdir, certFile);
  const source = path.join(defaultDir, certFile);

  if (!fs.existsSync(target) && fs.existsSync(source)) {
    fs.mkdirSync(confdir, { recursive: true });
    // Copy all mitmproxy CA files to preserve the full key set
    for (const f of fs.readdirSync(defaultDir)) {
      if (f.startsWith('mitmproxy-ca')) {
        fs.copyFileSync(path.join(defaultDir, f), path.join(confdir, f));
      }
    }
    log(`Migrated existing CA certs from ${defaultDir} to ${confdir}`);
  }
}

export interface Socks5Proxy {
  host: string;
  port: number;
  username: string;
  password: string;
}

export interface MitmproxyOptions {
  useProxy?: boolean;
  webhookUrl?: string;
  wgConfigPath?: string;
  wgPort?: number;
  sessionId?: number;
  deviceId?: string;
  socks5Proxy?: Socks5Proxy;
  tlsProfile?: string;
  interceptHooks?: boolean;
}

/**
 * How long a phone on an always-on tunnel gets to reconnect after a swap of
 * mitmdump processes (WireGuard re-handshakes when it hears nothing back;
 * keepalive is 25 s).
 */
export const TUNNEL_RECONNECT_WAIT_MS = 30_000;
/** How long to wait for a SIGKILLed mitmdump to exit (and free its UDP port) before going on anyway. */
const KILL_EXIT_WAIT_MS = 1_000;

export class MitmproxyManager {
  private processes = new Map<string, ChildProcess>();
  private socksProxies = new Map<string, SocksProxyServer>();
  /**
   * Always-on tunnels (iOS): devices whose phone keeps a WireGuard tunnel to
   * this port permanently. Between captures a pass-through mitmdump serves the
   * port, so the phone stays online; a capture swaps it for a recording one on
   * the same port and keys, and every way out of recording swaps it back.
   */
  private passthroughPorts = new Map<string, number>();
  private passthrough = new Map<string, ChildProcess>();
  private passthroughRetry = new Map<string, ReturnType<typeof setTimeout>>();
  private passthroughFailures = new Map<string, number>();
  /** When each device's tunnel last carried a new connection ("[DarkRide] CLIENT"). */
  private lastClientAt = new Map<string, number>();
  private clientWaiters = new Map<string, Set<() => void>>();
  /** Per device, whether the phone came back after the last swap (always-on tunnels). */
  private reconnects = new Map<string, Promise<boolean>>();
  private shuttingDown = false;

  constructor(
    private proxyRotator: ProxyRotator,
    private defaultWebhookUrl: string,
    private bridgeScriptPath: string = 'python/mitmproxy_bridge.py',
    private db?: AppDatabase,
  ) {}

  /**
   * Start a mitmdump capture for a device in WireGuard mode.
   * Returns WireGuardTunnelInfo so the caller can configure the device tunnel.
   */
  async startCapture(deviceId: string, options?: MitmproxyOptions): Promise<WireGuardTunnelInfo | undefined> {
    if (this.processes.has(deviceId)) {
      log(`Capture already running for device ${deviceId}`);
      return undefined;
    }
    const port = this.passthroughPorts.get(deviceId);
    if (port === undefined) return this.startRecording(deviceId, options);
    // Always-on tunnel: the recording process takes over the pass-through's port and keys.
    this.cancelPassthroughRetry(deviceId);
    await this.stopPassthrough(deviceId);
    const swapAt = Date.now();
    let info: WireGuardTunnelInfo | undefined;
    try {
      info = await this.startRecording(deviceId, { ...options, wgPort: port });
    } catch (err) {
      // The phone must not be left with a tunnel to nothing.
      this.restorePassthrough(deviceId, 'the capture failed to start');
      throw err;
    }
    // The phone only reconnects once it notices its old session is gone.
    this.reconnects.set(deviceId, this.waitForClient(deviceId, swapAt, TUNNEL_RECONNECT_WAIT_MS).then((ok) => {
      log(ok
        ? `${deviceId} reconnected to the recording tunnel ${Date.now() - swapAt} ms after the swap`
        : `${deviceId} did not reconnect to the recording tunnel within ${TUNNEL_RECONNECT_WAIT_MS / 1000} s of the swap`);
      return ok;
    }));
    return info;
  }

  /**
   * Resolves once a device on an always-on tunnel has reconnected after its
   * last swap to recording (false: not within TUNNEL_RECONNECT_WAIT_MS), so
   * callers do not send traffic into the gap. True at once for any other
   * device: there was no swap to wait for.
   */
  awaitTunnel(deviceId: string): Promise<boolean> {
    if (!this.passthroughPorts.has(deviceId)) return Promise.resolve(true);
    return this.reconnects.get(deviceId) ?? Promise.resolve(true);
  }

  private async startRecording(deviceId: string, options?: MitmproxyOptions): Promise<WireGuardTunnelInfo | undefined> {
    const wgPort = options?.wgPort ?? 51820;
    // Resolve the device's LAN IP first (before any tunnel exists) so the
    // WireGuard endpoint is chosen on the device's own subnet — otherwise, on a
    // host that's also on a VPN (NordVPN/Tailscale), the endpoint defaults to a
    // host-only VPN address the phone can't reach and the handshake never
    // happens (tunnel comes up, 0 bytes, capture is silent).
    // Never fatal: this is an optimisation over the heuristic, so a device that
    // can't answer must degrade to the old behaviour rather than block capture.
    const deviceLanIp = await getDeviceLanIp(deviceId).catch((err: any) => {
      log(`Could not resolve LAN IP for ${deviceId} (${err?.message ?? err}); falling back to heuristic endpoint`);
      return undefined;
    });
    const configs = ensureConfigs(deviceId, wgPort, deviceLanIp);
    if (deviceLanIp) {
      log(`Device ${deviceId} LAN IP ${deviceLanIp} -> WireGuard endpoint ${configs.serverEndpoint}`);
    } else {
      log(`Device ${deviceId} LAN IP unknown; using heuristic WireGuard endpoint ${configs.serverEndpoint}`);
    }
    const webhookUrl = options?.webhookUrl || this.defaultWebhookUrl;
    const wgConfigPath = configs.serverConfigPath;

    const absoluteScriptPath = path.resolve(this.bridgeScriptPath);
    const confdir = getMitmproxyConfdir();
    migrateCertsIfNeeded(confdir);
    const mitmdumpArgs: string[] = [
      '--set', `confdir=${confdir}`,
      '--mode', `wireguard:${wgConfigPath}@${wgPort}`,
      '-s', absoluteScriptPath,
      '--set', `node_webhook=${webhookUrl}`,
    ];

    // Pass blocklist file path so the bridge can enforce domain blocking
    mitmdumpArgs.push('--set', `blocklist_file=${path.resolve(getBlocklistPath())}`);

    // Pass hiddenlist file path so the bridge can silently skip hidden domain traffic
    mitmdumpArgs.push('--set', `hiddenlist_file=${path.resolve(getHiddenlistPath())}`);

    // Write and pass intercept config file (rules + client certs) to the bridge
    if (this.db) {
      syncInterceptConfig(this.db);
      mitmdumpArgs.push('--set', `intercept_config_file=${getInterceptConfigPath()}`);
    }

    // Interactive-intercept armed config file (breakpoints). Written fresh so
    // the addon reads the current armed state at launch, then reloads by mtime.
    writeHoldConfig(getArmed());
    mitmdumpArgs.push('--set', `intercept_hold_config_file=${getInterceptHoldConfigPath()}`);

    // Pass device/session context to the Python bridge
    if (options?.deviceId) {
      mitmdumpArgs.push('--set', `device_id=${options.deviceId}`);
    }
    if (options?.sessionId != null) {
      mitmdumpArgs.push('--set', `session_id=${options.sessionId}`);
    }

    // TLS fingerprint profile
    if (options?.tlsProfile) {
      mitmdumpArgs.push('--set', `tls_profile=${options.tlsProfile}`);
    }

    // Enable traffic interception hooks
    if (options?.interceptHooks) {
      mitmdumpArgs.push('--set', 'intercept_hooks=true');
    }

    // SOCKS5 mode: start a local HTTP proxy that tunnels through SOCKS5,
    // then tell mitmproxy to use it via the addon's server_connect hook
    if (options?.socks5Proxy) {
      const proxyServer = new SocksProxyServer(options.socks5Proxy);
      const localPort = await proxyServer.start();
      this.socksProxies.set(deviceId, proxyServer);

      // Verify SOCKS5 connectivity with a test request
      const testIp = await proxyServer.testConnection();
      if (testIp) {
        log(`SOCKS5 proxy verified for ${deviceId}: external IP = ${testIp}`);
      } else {
        // Stop the proxy server since we're not going to use it
        proxyServer.stop();
        this.socksProxies.delete(deviceId);
        throw new Error('NordVPN proxy connection failed — check credentials and connectivity. The SOCKS5 proxy at ' +
          `${options.socks5Proxy.host}:${options.socks5Proxy.port} did not respond.`);
      }

      mitmdumpArgs.push('--set', `upstream_proxy_url=http://127.0.0.1:${localPort}`);
      log(`Using SOCKS5 proxy via local bridge for device ${deviceId}: ${options.socks5Proxy.host}:${options.socks5Proxy.port} -> localhost:${localPort}`);
    } else if (options?.useProxy !== false) {
      // Direct or HTTP proxy mode (existing rotation)
      const proxy = this.proxyRotator.getNextProxy();
      if (proxy) {
        let proxyUrl = proxy.url;
        if (proxy.username && proxy.password) {
          const urlObj = new URL(proxy.url);
          urlObj.username = proxy.username;
          urlObj.password = proxy.password;
          proxyUrl = urlObj.toString();
        }
        mitmdumpArgs.push('--set', `upstream_proxy_url=${proxyUrl}`);
        log(`Using upstream proxy ${proxy.id} for device ${deviceId}`);
      }
    }

    const mitmdumpBin = resolveVenvBin('mitmdump');
    log(`Starting mitmdump for ${deviceId} (${mitmdumpBin})`);
    const child = spawn(mitmdumpBin, mitmdumpArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      // The bridge secret goes in the child's environment, not argv (ps).
      env: bridgeChildEnv(),
    });

    // Wait for [DarkRide] READY sentinel before declaring capture started.
    // mitmproxy needs time to initialise the WireGuard listener and the addon
    // before the device tunnel can be activated.
    const readyPromise = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error('mitmproxy did not become ready within 30s')),
        30_000,
      );

      const onData = (data: Buffer) => {
        if (data.toString().includes('[DarkRide] READY')) {
          clearTimeout(timeout);
          child.stdout?.off('data', onData);
          resolve();
        }
      };

      child.stdout?.on('data', onData);

      child.once('exit', (code) => {
        clearTimeout(timeout);
        child.stdout?.off('data', onData);
        reject(new Error(`mitmproxy exited with code ${code} before becoming ready`));
      });
    });

    // Log all [DarkRide] lines from stdout for observability
    child.stdout?.on('data', (data: Buffer) => this.onDarkRideOutput(deviceId, data, child));

    // Surface all mitmproxy stderr — [DarkRide] lines as errors, rest as info
    child.stderr?.on('data', (data: Buffer) => {
      for (const line of data.toString().split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (trimmed.includes('[DarkRide]')) {
          error(`[mitm-${deviceId}] ${trimmed}`);
        } else {
          log(`[mitm-${deviceId}] ${trimmed}`);
        }
      }
    });

    // Guard against stale exit/error handlers from a previous process.
    // After restartCapture, the old process may fire 'exit' after the new one
    // is already registered in the map. Only delete if it's still OUR child.
    child.on('exit', (code) => {
      log(`mitmdump for device ${deviceId} exited with code ${code}`);
      if (this.processes.get(deviceId) === child) {
        this.processes.delete(deviceId);
        // Crashed while recording (stopCapture removes it from the map first):
        // an always-on tunnel goes back to pass-through.
        if (this.passthroughPorts.has(deviceId)) this.restorePassthrough(deviceId, 'the capture crashed');
      }
    });

    child.on('error', (err) => {
      error(`mitmdump for device ${deviceId} error: ${err.message}`);
      if (this.processes.get(deviceId) === child) {
        this.processes.delete(deviceId);
      }
    });

    this.processes.set(deviceId, child);

    // Block until addon signals readiness (or timeout/crash)
    try {
      await readyPromise;
    } catch (err: any) {
      this.processes.delete(deviceId);
      child.kill('SIGKILL');
      throw err;
    }

    return {
      clientPrivateKey: configs.clientPrivateKey,
      serverPublicKey: configs.serverPublicKey,
      clientAddress: configs.clientAddress,
      serverEndpoint: configs.serverEndpoint,
    };
  }

  /**
   * Start a mitmdump capture in regular HTTP forward-proxy mode (no
   * WireGuard tunnel). Used by docker-android emulators (the emu-http-proxy
   * capture mode) instead of the WireGuard routing physical devices use.
   *
   * Picks a free port and binds mitmdump to 0.0.0.0 (NOT loopback): a
   * docker-android emulator's QEMU NAT only reaches the host via the
   * docker-bridge gateway (typically 172.17.0.1), not 127.0.0.1. The caller
   * (CaptureSessionManager.startCapture) then spawns an in-container TCP
   * forwarder and points the emulator at 10.0.2.2:<port>, which relays to the
   * gateway and on to mitmproxy. `adb reverse` only works for the adb
   * transport itself, not arbitrary forward-proxy ports.
   *
   * Shares the same `processes` map as `startCapture` so `stopCapture`
   * and `isCapturing` work uniformly across modes.
   */
  async startHttpProxyCapture(deviceId: string, options?: MitmproxyOptions): Promise<{ port: number }> {
    if (this.processes.has(deviceId)) {
      log(`Capture already running for device ${deviceId}`);
      // The caller doesn't know the port the existing process is on;
      // return a sentinel that forces them to reconcile rather than
      // silently reusing a (potentially different) port.
      throw new Error(`Capture already running for device ${deviceId} — stop it first`);
    }

    // Pick a free port on localhost so several emulators can capture in parallel.
    const port = await pickFreePort();

    const absoluteScriptPath = path.resolve(this.bridgeScriptPath);
    const confdir = getMitmproxyConfdir();
    migrateCertsIfNeeded(confdir);
    const webhookUrl = options?.webhookUrl || this.defaultWebhookUrl;
    const mitmdumpArgs: string[] = [
      '--set', `confdir=${confdir}`,
      // Listen on all interfaces so docker-android emulators can reach
      // mitmproxy via the host's docker-bridge gateway (typically
      // 172.17.0.1 on Linux). adb reverse + 127.0.0.1 doesn't work for
      // arbitrary ports on emulators — only the adb transport itself.
      '--listen-host', '0.0.0.0',
      '--listen-port', String(port),
      '-s', absoluteScriptPath,
      '--set', `node_webhook=${webhookUrl}`,
      '--set', `blocklist_file=${path.resolve(getBlocklistPath())}`,
      '--set', `hiddenlist_file=${path.resolve(getHiddenlistPath())}`,
    ];
    if (this.db) {
      syncInterceptConfig(this.db);
      mitmdumpArgs.push('--set', `intercept_config_file=${getInterceptConfigPath()}`);
    }
    writeHoldConfig(getArmed());
    mitmdumpArgs.push('--set', `intercept_hold_config_file=${getInterceptHoldConfigPath()}`);
    if (options?.deviceId) mitmdumpArgs.push('--set', `device_id=${options.deviceId}`);
    if (options?.sessionId != null) mitmdumpArgs.push('--set', `session_id=${options.sessionId}`);
    if (options?.tlsProfile) mitmdumpArgs.push('--set', `tls_profile=${options.tlsProfile}`);
    if (options?.interceptHooks) mitmdumpArgs.push('--set', 'intercept_hooks=true');

    const mitmdumpBin = resolveVenvBin('mitmdump');
    log(`Starting mitmdump (http-proxy mode) for ${deviceId} on 0.0.0.0:${port} (${mitmdumpBin})`);
    const child = spawn(mitmdumpBin, mitmdumpArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      // The bridge secret goes in the child's environment, not argv (ps).
      env: bridgeChildEnv(),
    });

    const readyPromise = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error('mitmproxy did not become ready within 30s')),
        30_000,
      );
      const onData = (data: Buffer) => {
        if (data.toString().includes('[DarkRide] READY')) {
          clearTimeout(timeout);
          child.stdout?.off('data', onData);
          resolve();
        }
      };
      child.stdout?.on('data', onData);
      child.once('exit', (code) => {
        clearTimeout(timeout);
        child.stdout?.off('data', onData);
        reject(new Error(`mitmproxy exited with code ${code} before becoming ready`));
      });
    });

    child.stdout?.on('data', (data: Buffer) => this.onDarkRideOutput(deviceId, data, child));
    child.stderr?.on('data', (data: Buffer) => {
      for (const line of data.toString().split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (trimmed.includes('[DarkRide]')) {
          error(`[mitm-${deviceId}] ${trimmed}`);
        } else {
          log(`[mitm-${deviceId}] ${trimmed}`);
        }
      }
    });

    child.on('exit', (code) => {
      log(`mitmdump for device ${deviceId} exited with code ${code}`);
      if (this.processes.get(deviceId) === child) this.processes.delete(deviceId);
    });
    child.on('error', (err) => {
      error(`mitmdump for device ${deviceId} error: ${err.message}`);
      if (this.processes.get(deviceId) === child) this.processes.delete(deviceId);
    });

    this.processes.set(deviceId, child);

    try {
      await readyPromise;
    } catch (err: any) {
      this.processes.delete(deviceId);
      child.kill('SIGKILL');
      throw err;
    }

    return { port };
  }

  /**
   * Stop the mitmdump capture for a device.
   * Returns a Promise that resolves when the process has exited.
   */
  stopCapture(deviceId: string, opts: { restorePassthrough?: boolean } = {}): Promise<void> {
    const stopped = this.stopRecording(deviceId);
    if (opts.restorePassthrough === false || !this.passthroughPorts.has(deviceId)) return stopped;
    // Resolves once the recording has exited, not when the pass-through is up:
    // the session is not held busy for the pass-through's start-up.
    return stopped.then(() => this.restorePassthrough(deviceId, 'the capture stopped'));
  }

  /** Put the pass-through back in the background; failures are logged and retried by startPassthrough. */
  private restorePassthrough(deviceId: string, why: string): void {
    this.startPassthrough(deviceId).catch((err) => {
      error(`Pass-through tunnel for ${deviceId} did not come back after ${why} (retrying): ${err?.message ?? err}`);
    });
  }

  /** After SIGKILL, wait for the exit (which frees the UDP port), but never hang on it. */
  private static killAndWait(child: ChildProcess, resolve: () => void): void {
    child.kill('SIGKILL');
    setTimeout(resolve, KILL_EXIT_WAIT_MS);
  }

  private stopRecording(deviceId: string): Promise<void> {
    const child = this.processes.get(deviceId);
    if (!child) {
      log(`No capture running for device ${deviceId}`);
      return Promise.resolve();
    }

    log(`Stopping mitmdump for device ${deviceId}`);
    this.processes.delete(deviceId);

    // Clean up any tracked WebSocket flows for this device
    clearWsFlowMap(deviceId);

    // Fail open any flows held for interactive intercept — capture is stopping,
    // so nothing will ever resolve them; forward them all instead of dangling.
    dropAllHeld();

    // Stop the local SOCKS5-to-HTTP bridge if one was running
    const proxyServer = this.socksProxies.get(deviceId);
    if (proxyServer) {
      proxyServer.stop();
      this.socksProxies.delete(deviceId);
    }

    return new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        log(`mitmdump for ${deviceId} did not exit in time, killing`);
        MitmproxyManager.killAndWait(child, resolve);
      }, 3000);

      child.once('exit', () => {
        clearTimeout(timeout);
        resolve();
      });

      // If the process already exited (e.g. crashed), resolve immediately
      if (child.exitCode !== null || child.signalCode !== null) {
        clearTimeout(timeout);
        resolve();
        return;
      }

      // Use SIGINT for graceful shutdown — mitmproxy handles it to flush and exit cleanly.
      child.kill('SIGINT');
    });
  }

  /**
   * Restart capture for a device with new options (e.g. switching proxy mode).
   * Waits for the old process to exit before starting the new one.
   */
  async restartCapture(deviceId: string, options?: MitmproxyOptions): Promise<WireGuardTunnelInfo | undefined> {
    // No pass-through in between: startCapture would only stop it again.
    await this.stopCapture(deviceId, { restorePassthrough: false });
    return this.startCapture(deviceId, options);
  }

  /**
   * Check if capture is active for a device.
   */
  isCapturing(deviceId: string): boolean {
    return this.processes.has(deviceId);
  }

  /**
   * Generate a WireGuard configuration for a device.
   */
  generateWireGuardConfig(serverPublicKey: string, serverEndpoint: string, clientPrivateKey: string, clientAddress: string): string {
    return [
      '[Interface]',
      `PrivateKey = ${clientPrivateKey}`,
      `Address = ${clientAddress}`,
      'DNS = 1.1.1.1',
      '',
      '[Peer]',
      `PublicKey = ${serverPublicKey}`,
      `Endpoint = ${serverEndpoint}`,
      'AllowedIPs = 0.0.0.0/0',
      'PersistentKeepalive = 25',
    ].join('\n');
  }

  /**
   * Inject SSL certificate onto a rooted device via ADB.
   * Returns the shell commands to run.
   */
  getSslCertInjectionCommands(certPath: string): string[] {
    return [
      `adb push ${certPath} /data/local/tmp/mitm.pem`,
      `adb shell "su -c '` +
        `hash=$(openssl x509 -inform PEM -subject_hash_old -in /data/local/tmp/mitm.pem | head -1) && ` +
        `cp /data/local/tmp/mitm.pem /data/local/tmp/$hash.0 && ` +
        `mount -t tmpfs tmpfs /system/etc/security/cacerts && ` +
        `cp /apex/com.android.conscrypt/cacerts/* /system/etc/security/cacerts/ && ` +
        `mv /data/local/tmp/$hash.0 /system/etc/security/cacerts/ && ` +
        `chown root:root /system/etc/security/cacerts/* && ` +
        `chmod 644 /system/etc/security/cacerts/*` +
        `'"`,
    ];
  }

  /**
   * Stop all active captures (for shutdown).
   */
  /** From now on nothing restarts a pass-through tunnel (server shutdown). */
  beginShutdown(): void {
    this.shuttingDown = true;
    for (const deviceId of [...this.passthroughRetry.keys()]) this.cancelPassthroughRetry(deviceId);
  }

  stopAll(): void {
    this.beginShutdown();
    for (const [deviceId] of this.processes) {
      // Fire-and-forget during shutdown — don't await
      this.stopCapture(deviceId, { restorePassthrough: false });
    }
    for (const deviceId of [...this.passthrough.keys()]) void this.stopPassthrough(deviceId);
    for (const deviceId of [...this.passthroughRetry.keys()]) this.cancelPassthroughRetry(deviceId);
  }

  // ---- Always-on tunnels (pass-through between captures) -------------------

  /**
   * Keep a pass-through mitmdump on `port` for this device whenever it is not
   * recording. Idempotent; a different port restarts it.
   */
  async enablePassthrough(deviceId: string, port: number): Promise<void> {
    const previous = this.passthroughPorts.get(deviceId);
    this.passthroughPorts.set(deviceId, port);
    if (previous !== undefined && previous !== port) await this.stopPassthrough(deviceId);
    if (!this.processes.has(deviceId)) await this.startPassthrough(deviceId);
  }

  /**
   * Register the device's port without starting anything yet, so a capture
   * that starts at boot, before restore reaches this device, still lands on
   * the phone's port and not on 51820.
   */
  reservePassthrough(deviceId: string, port: number): void {
    this.passthroughPorts.set(deviceId, port);
  }

  async disablePassthrough(deviceId: string): Promise<void> {
    this.passthroughPorts.delete(deviceId);
    this.cancelPassthroughRetry(deviceId);
    await this.stopPassthrough(deviceId);
  }

  passthroughPort(deviceId: string): number | undefined {
    return this.passthroughPorts.get(deviceId);
  }

  isPassthroughRunning(deviceId: string): boolean {
    return this.passthrough.has(deviceId);
  }

  /** When the device's tunnel last carried a new connection, or undefined if never this run. */
  lastClientActivity(deviceId: string): number | undefined {
    return this.lastClientAt.get(deviceId);
  }

  /**
   * Wait until the device's tunnel carries a connection after `since`. After a
   * swap the phone has to notice the old session is gone and handshake again,
   * so a capture is not really live until this resolves.
   */
  waitForClient(deviceId: string, since: number, timeoutMs: number): Promise<boolean> {
    if ((this.lastClientAt.get(deviceId) ?? 0) > since) return Promise.resolve(true);
    return new Promise((resolve) => {
      const waiters = this.clientWaiters.get(deviceId) ?? new Set();
      this.clientWaiters.set(deviceId, waiters);
      const done = (ok: boolean) => {
        clearTimeout(timer);
        waiters.delete(onClient);
        resolve(ok);
      };
      const onClient = () => done(true);
      const timer = setTimeout(() => done(false), timeoutMs);
      waiters.add(onClient);
    });
  }

  private onDarkRideOutput(deviceId: string, data: Buffer, from: ChildProcess): void {
    for (const line of data.toString().split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.includes('[DarkRide]')) continue;
      if (trimmed.includes('[DarkRide] CLIENT')) {
        // Only from the process serving the device now: a line from one being
        // stopped would make a swap look reconnected before it is.
        if (this.processes.get(deviceId) !== from && this.passthrough.get(deviceId) !== from) continue;
        this.lastClientAt.set(deviceId, Date.now());
        for (const w of [...(this.clientWaiters.get(deviceId) ?? [])]) w();
        continue; // every few seconds: too noisy to log
      }
      log(`[${deviceId}] ${trimmed}`);
    }
  }

  private cancelPassthroughRetry(deviceId: string): void {
    const t = this.passthroughRetry.get(deviceId);
    if (t) clearTimeout(t);
    this.passthroughRetry.delete(deviceId);
  }

  private passthroughScriptPath(): string {
    return path.join(path.dirname(path.resolve(this.bridgeScriptPath)), 'mitm_passthrough.py');
  }

  /** The pass-through process's arguments: forward everything, decrypt and record nothing. */
  passthroughArgs(deviceId: string, port: number): string[] {
    const configs = ensureConfigs(deviceId, port);
    return [
      '--set', `confdir=${getMitmproxyConfdir()}`,
      '--mode', `wireguard:${configs.serverConfigPath}@${port}`,
      '-s', this.passthroughScriptPath(),
      '--ignore-hosts', '.*',
      '--set', 'flow_detail=0',
    ];
  }

  private async startPassthrough(deviceId: string): Promise<void> {
    const port = this.passthroughPorts.get(deviceId);
    if (port === undefined || this.shuttingDown || this.processes.has(deviceId) || this.passthrough.has(deviceId)) return;
    this.cancelPassthroughRetry(deviceId);
    migrateCertsIfNeeded(getMitmproxyConfdir());
    const bin = resolveVenvBin('mitmdump');
    log(`Starting the pass-through tunnel for ${deviceId} on UDP ${port}`);
    const child = spawn(bin, this.passthroughArgs(deviceId, port), {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONUNBUFFERED: '1' },
    });
    this.passthrough.set(deviceId, child);
    child.stdout?.on('data', (data: Buffer) => this.onDarkRideOutput(deviceId, data, child));
    child.stderr?.on('data', (data: Buffer) => {
      for (const line of data.toString().split('\n')) if (line.trim()) log(`[passthrough-${deviceId}] ${line.trim()}`);
    });
    const ready = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('the pass-through mitmdump did not become ready within 30s')), 30_000);
      const onData = (data: Buffer) => {
        if (data.toString().includes('[DarkRide] READY')) {
          clearTimeout(timeout);
          child.stdout?.off('data', onData);
          resolve();
        }
      };
      child.stdout?.on('data', onData);
      child.once('exit', (code) => {
        clearTimeout(timeout);
        reject(new Error(`the pass-through mitmdump exited with code ${code} before becoming ready`));
      });
      child.once('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });
    child.once('exit', (code) => {
      if (this.passthrough.get(deviceId) !== child) return; // stopped on purpose
      this.passthrough.delete(deviceId);
      error(`The pass-through tunnel for ${deviceId} exited (code ${code}); restarting it`);
      this.schedulePassthroughRetry(deviceId);
    });
    try {
      await ready;
      this.passthroughFailures.delete(deviceId);
    } catch (err) {
      if (this.passthrough.get(deviceId) === child) {
        this.passthrough.delete(deviceId);
        child.kill('SIGKILL');
        this.schedulePassthroughRetry(deviceId);
      }
      throw err;
    }
  }

  /** Retry with backoff (5 s, doubling to 60 s): a phone left without its tunnel is offline. */
  private schedulePassthroughRetry(deviceId: string): void {
    if (this.shuttingDown || !this.passthroughPorts.has(deviceId) || this.passthroughRetry.has(deviceId)) return;
    const failures = (this.passthroughFailures.get(deviceId) ?? 0) + 1;
    this.passthroughFailures.set(deviceId, failures);
    const delay = Math.min(60_000, 5_000 * 2 ** (failures - 1));
    this.passthroughRetry.set(deviceId, setTimeout(() => {
      this.passthroughRetry.delete(deviceId);
      this.startPassthrough(deviceId).catch((err) => error(`Pass-through tunnel for ${deviceId}: ${err?.message ?? err}`));
    }, delay));
  }

  private stopPassthrough(deviceId: string): Promise<void> {
    const child = this.passthrough.get(deviceId);
    if (!child) return Promise.resolve();
    this.passthrough.delete(deviceId);
    return new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      // The port must be free before the recording process binds it.
      const timeout = setTimeout(() => MitmproxyManager.killAndWait(child, resolve), 3000);
      child.once('exit', () => {
        clearTimeout(timeout);
        resolve();
      });
      child.kill('SIGINT');
    });
  }
}
