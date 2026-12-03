import fs from 'fs';
import { createLoggers } from '../../logs';
import type { GoIosClient, ManagedProcess } from './go-ios-client';
import { describeLog, type GoIosLogLine } from './go-ios-errors';

const { log, error } = createLoggers('ios-tunnel');

export interface IosTunnel {
  udid: string;
  address: string;
  rsdPort: number;
  userspace: boolean;
  userspacePort: number;
}

export type TunnelAgentState = 'stopped' | 'starting' | 'running' | 'adopted' | 'failed';

export interface TunnelSupervisorOptions {
  /** Directory for the agent's pair records (it writes them to its cwd by default). */
  dir: string;
  fetchFn?: typeof fetch;
  /** How long to wait for the agent's first device sweep. */
  readyTimeoutMs?: number;
  /** Delay before restart attempt `n` (1-based). */
  backoffMs?: (attempt: number) => number;
}

const defaultBackoff = (attempt: number) => Math.min(2 ** attempt * 1000, 60_000);

/**
 * Runs the go-ios tunnel agent that iOS 17.4+ services (screenshot, launch,
 * ps, ostrace, file access…) route through. Started with `--userspace`, so it
 * needs no admin rights and no TUN driver. If an agent is already answering on
 * the configured port (the user ran `ios tunnel start` themselves), it is
 * adopted rather than replaced.
 *
 * go-ios's userspace tunnel supports iOS 17.4 and later only, and skips
 * devices attached over Wi-Fi.
 */
export class IosTunnelSupervisor {
  private proc: ManagedProcess | null = null;
  private starting: Promise<void> | null = null;
  private stopping = false;
  private attempts = 0;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private _state: TunnelAgentState = 'stopped';
  private _lastError: string | null = null;

  constructor(private readonly client: GoIosClient, private readonly opts: TunnelSupervisorOptions) {}

  get state(): TunnelAgentState { return this._state; }
  get lastError(): string | null { return this._lastError; }

  private get baseUrl(): string {
    return `http://${this.client.agentHost}:${this.client.agentPort}`;
  }

  private async get(pathname: string, timeoutMs = 1000): Promise<Response | null> {
    const fetchFn = this.opts.fetchFn ?? fetch;
    try {
      return await fetchFn(`${this.baseUrl}${pathname}`, { signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      return null;
    }
  }

  async isHealthy(): Promise<boolean> {
    const res = await this.get('/health');
    return res?.status === 200;
  }

  /** Make sure an agent is running. Safe to call repeatedly and concurrently. */
  ensureRunning(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    if (this._state === 'running' && this.proc) return Promise.resolve();
    this.starting ??= this.doStart().finally(() => { this.starting = null; });
    return this.starting;
  }

  private async doStart(): Promise<void> {
    if (await this.isHealthy()) {
      if (this._state !== 'adopted') log(`Using the go-ios tunnel agent already running on ${this.baseUrl}`);
      this._state = 'adopted';
      return;
    }

    this._state = 'starting';
    fs.mkdirSync(this.opts.dir, { recursive: true });
    try {
      const proc = await this.client.start(
        ['tunnel', 'start', '--userspace', `--pair-record-path=${this.opts.dir}`],
        {
          cwd: this.opts.dir,
          onLog: (l) => {
            const verdict = judgeTunnelAgentLog(l);
            if (verdict.level === 'error') error(`tunnel agent: ${verdict.text}`);
            else if (verdict.level === 'info') log(`tunnel agent: ${verdict.text}`);
          },
        },
      );
      this.proc = proc;
      void proc.exited.then((result) => {
        if (this.proc === proc) this.proc = null;
        if (this.stopping) { this._state = 'stopped'; return; }
        this._state = 'failed';
        this._lastError = result.error?.message ?? `tunnel agent exited (code ${result.code})`;
        error(`Tunnel agent stopped: ${this._lastError}`);
        this.scheduleRestart();
      });
    } catch (err: any) {
      this._state = 'failed';
      this._lastError = err?.message ?? String(err);
      error(`Could not start the tunnel agent: ${this._lastError}`);
      this.scheduleRestart();
      return;
    }

    const ready = await this.waitUntilReady(this.opts.readyTimeoutMs ?? 15_000);
    if (ready) {
      this._state = 'running';
      this.attempts = 0;
      this._lastError = null;
      log(`Tunnel agent ready on ${this.baseUrl}`);
    } else if (this._state === 'starting') {
      // The process is up but has not finished its first device sweep. Treat it
      // as running; tunnels appear as devices are found.
      this._state = this.proc ? 'running' : 'failed';
    }
  }

  private async waitUntilReady(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!this.proc) return false;
      const res = await this.get('/ready');
      if (res?.status === 200) return true;
      await new Promise((r) => setTimeout(r, 200));
    }
    return false;
  }

  private scheduleRestart(): void {
    if (this.stopping || this.restartTimer) return;
    this.attempts++;
    const delay = (this.opts.backoffMs ?? defaultBackoff)(this.attempts);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.ensureRunning().catch(() => {});
    }, delay);
    this.restartTimer.unref?.();
  }

  /** Tunnels the agent currently holds, one per device it could reach. Empty when no agent answers. */
  async listTunnels(): Promise<IosTunnel[]> {
    const res = await this.get('/tunnels', 2000);
    if (!res || res.status !== 200) return [];
    try {
      const raw = await res.json() as unknown;
      if (!Array.isArray(raw)) return [];
      return raw.map(normalizeTunnel).filter((t): t is IosTunnel => t !== null);
    } catch {
      return [];
    }
  }

  async tunnelFor(udid: string): Promise<IosTunnel | null> {
    return (await this.listTunnels()).find((t) => t.udid === udid) ?? null;
  }

  /** Drop one device's tunnel; the agent re-creates it on its next sweep. */
  async refresh(udid: string): Promise<void> {
    const fetchFn = this.opts.fetchFn ?? fetch;
    try {
      await fetchFn(`${this.baseUrl}/tunnel/${encodeURIComponent(udid)}`, { method: 'DELETE', signal: AbortSignal.timeout(5000) });
    } catch {
      // agent not reachable — nothing to refresh
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
    const proc = this.proc;
    this.proc = null;
    if (proc) {
      proc.kill();
      await Promise.race([proc.exited, new Promise((r) => setTimeout(r, 2000))]);
    }
    this._state = 'stopped';
  }
}

/**
 * How loud a tunnel-agent log line should be in DarkRide's log.
 *
 * The agent proxies each go-ios command's connection to the device
 * (ios/tunnel/userspace_tunnel.go proxyConns). When one side finishes, it
 * closes both, and the copy still running returns "use of closed network
 * connection" or a reset, which the agent logs as ERROR "userspace tunnel
 * connection failed". That is a normal end of a connection, especially for the
 * long-running commands DarkRide stops on purpose (os_trace, the screen
 * stream), so it is logged as info. A connection that could not be made at
 * all ("Connect to remote failed") and every other ERROR stay errors.
 */
export function judgeTunnelAgentLog(l: GoIosLogLine): { level: 'error' | 'info' | 'ignore'; text: string } {
  const text = describeLog(l);
  if (l.level !== 'ERROR') return { level: 'ignore', text };
  if (l.msg === 'userspace tunnel connection failed'
    && !/Connect to remote failed|NewEndpoint failed|Bind failed/i.test(text)
    && /use of closed network connection|connection reset|broken pipe|\bEOF\b|forcibly closed|connection was aborted|wsarecv|wsasend/i.test(text)) {
    return { level: 'info', text: `connection closed (${text})` };
  }
  return { level: 'error', text };
}

/**
 * go-ios v1.3.2 tags the fields `udid`, `address`, `rsdPort`, `userspaceTun`
 * and `userspaceTunPort` (ios/tunnel/tunnel.go). Go-default names are accepted
 * too. `userspaceTUN` was a guess that never matched, so a userspace tunnel
 * read as not userspace.
 */
export function normalizeTunnel(raw: unknown): IosTunnel | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const pick = (...keys: string[]): unknown => { for (const k of keys) if (o[k] !== undefined) return o[k]; return undefined; };
  const udid = pick('Udid', 'udid', 'UDID');
  if (typeof udid !== 'string' || !udid) return null;
  return {
    udid,
    address: String(pick('Address', 'address') ?? ''),
    rsdPort: Number(pick('RsdPort', 'rsdPort', 'RSDPort') ?? 0),
    userspace: pick('userspaceTun', 'UserspaceTUN', 'userspaceTUN', 'userspace') === true,
    userspacePort: Number(pick('userspaceTunPort', 'UserspaceTUNPort', 'userspaceTUNPort', 'userspacePort') ?? 0),
  };
}
