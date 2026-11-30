import type { DOMNode, Selector } from '../../../shared/types/automation';
import { bestLocator, wdaXmlToDomNode } from './wda-source';

export class WdaError extends Error {
  constructor(
    message: string,
    /** 'unreachable' = nothing answering on the WDA port; 'wda' = WDA replied with an error. */
    public readonly kind: 'unreachable' | 'http' | 'wda',
    public readonly status?: number,
    public readonly wdaError?: string,
  ) {
    super(message);
    this.name = 'WdaError';
  }
}

export interface WdaElement {
  elementId: string;
  bounds: [number, number, number, number];
  text: string;
  className: string;
  enabled: boolean;
  clickable: boolean;
}

export interface WdaClientOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

const W3C_ELEMENT_KEY = 'element-6066-11e4-a52e-4f735466cecf';

/**
 * HTTP client for a running WebDriverAgent (the signed XCUITest runner on the
 * phone, reached through a forwarded port). Sessions are created lazily and
 * re-created once if WDA reports the session gone (it restarts, the screen
 * locks, …).
 */
export class WdaClient {
  private sessionId: string | null = null;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(readonly baseUrl: string, opts: WdaClientOptions = {}) {
    this.fetchFn = opts.fetchFn ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  /** Low-level request. Returns the parsed JSON body; throws WdaError on any failure. */
  async request(method: string, pathname: string, body?: unknown, timeoutMs = this.timeoutMs): Promise<any> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}${pathname}`, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err: any) {
      throw new WdaError(`WebDriverAgent is not reachable at ${this.baseUrl} (${method} ${pathname}): ${err?.message ?? err}`, 'unreachable');
    }

    const text = await res.text();
    let json: any = null;
    if (text) {
      try { json = JSON.parse(text); } catch { /* non-JSON body */ }
    }

    const value = json?.value;
    const wdaError: string | undefined = value && typeof value === 'object' ? value.error : undefined;
    if (!res.ok || wdaError) {
      const detail = (value && typeof value === 'object' && value.message) || text.slice(0, 200) || `HTTP ${res.status}`;
      throw new WdaError(`WebDriverAgent ${method} ${pathname} failed: ${detail}`, wdaError ? 'wda' : 'http', res.status, wdaError);
    }
    return json;
  }

  async isReachable(): Promise<boolean> {
    try {
      await this.request('GET', '/status', undefined, 2000);
      return true;
    } catch {
      return false;
    }
  }

  async status(): Promise<any> {
    return (await this.request('GET', '/status', undefined, 5000))?.value ?? null;
  }

  private async ensureSession(): Promise<string> {
    if (this.sessionId) return this.sessionId;
    const res = await this.request('POST', '/session', { capabilities: {} });
    const id: string | undefined = res?.sessionId ?? res?.value?.sessionId;
    if (!id) throw new WdaError('WebDriverAgent did not return a session id', 'wda');
    this.sessionId = id;
    return id;
  }

  /** Run `fn` with a session id; if WDA says the session is gone, start a new one and retry once. */
  private async withSession<T>(fn: (sessionId: string) => Promise<T>): Promise<T> {
    try {
      return await fn(await this.ensureSession());
    } catch (err) {
      if (err instanceof WdaError && /invalid session id|session does not exist|no such session/i.test(`${err.wdaError ?? ''} ${err.message}`)) {
        this.sessionId = null;
        return fn(await this.ensureSession());
      }
      throw err;
    }
  }

  resetSession(): void {
    this.sessionId = null;
  }

  // ---- Observation ---------------------------------------------------------

  /** Base64 PNG. */
  async screenshot(): Promise<string> {
    const res = await this.request('GET', '/screenshot', undefined, 10_000);
    const b64 = res?.value;
    if (typeof b64 !== 'string' || !b64) throw new WdaError('WebDriverAgent returned an empty screenshot', 'wda');
    return b64;
  }

  async sourceXml(): Promise<string> {
    const res = await this.request('GET', '/source', undefined, 30_000);
    const xml = res?.value;
    if (typeof xml !== 'string' || !xml) throw new WdaError('WebDriverAgent returned an empty UI source', 'wda');
    return xml;
  }

  async domTree(): Promise<DOMNode> {
    return wdaXmlToDomNode(await this.sourceXml());
  }

  async windowSize(): Promise<{ width: number; height: number }> {
    return this.withSession(async (id) => {
      const res = await this.request('GET', `/session/${id}/window/size`);
      return { width: Number(res?.value?.width ?? 0), height: Number(res?.value?.height ?? 0) };
    });
  }

  async activeApp(): Promise<{ bundleId: string; name: string; pid: number }> {
    const res = await this.request('GET', '/wda/activeAppInfo');
    const v = res?.value ?? {};
    return { bundleId: String(v.bundleId ?? ''), name: String(v.name ?? ''), pid: Number(v.pid ?? 0) };
  }

  // ---- Input ---------------------------------------------------------------

  async tap(x: number, y: number): Promise<void> {
    await this.withSession((id) => this.request('POST', `/session/${id}/wda/tap/0`, { x, y }));
  }

  async swipe(fromX: number, fromY: number, toX: number, toY: number, durationSec = 0.3): Promise<void> {
    await this.withSession((id) => this.request('POST', `/session/${id}/wda/dragfromtoforduration`, { fromX, fromY, toX, toY, duration: durationSec }));
  }

  async longPress(x: number, y: number, durationSec = 1): Promise<void> {
    await this.withSession((id) => this.request('POST', `/session/${id}/wda/touchAndHold`, { x, y, duration: durationSec }));
  }

  /** Type into the focused element. WDA takes the text as an array of characters. */
  async typeText(text: string): Promise<void> {
    await this.withSession((id) => this.request('POST', `/session/${id}/wda/keys`, { value: Array.from(text) }));
  }

  /** Hardware buttons WDA supports: home, volumeUp, volumeDown. */
  async pressButton(name: string): Promise<void> {
    await this.withSession((id) => this.request('POST', `/session/${id}/wda/pressButton`, { name }));
  }

  async lock(): Promise<void> {
    await this.withSession((id) => this.request('POST', `/session/${id}/wda/lock`, {}));
  }

  async launchApp(bundleId: string): Promise<void> {
    await this.withSession((id) => this.request('POST', `/session/${id}/wda/apps/launch`, { bundleId }, 30_000));
  }

  async terminateApp(bundleId: string): Promise<void> {
    await this.withSession((id) => this.request('POST', `/session/${id}/wda/apps/terminate`, { bundleId }));
  }

  // ---- Element lookup ------------------------------------------------------

  private elementIdOf(raw: any): string {
    return String(raw?.ELEMENT ?? raw?.[W3C_ELEMENT_KEY] ?? '');
  }

  private async describe(sessionId: string, elementId: string, withState: boolean): Promise<WdaElement> {
    const get = async (suffix: string, fallback: any) => {
      try { return (await this.request('GET', `/session/${sessionId}/element/${elementId}${suffix}`))?.value ?? fallback; }
      catch { return fallback; }
    };
    const rect = await get('/rect', {});
    const x = Number(rect.x ?? 0);
    const y = Number(rect.y ?? 0);
    return {
      elementId,
      bounds: [x, y, x + Number(rect.width ?? 0), y + Number(rect.height ?? 0)],
      text: String(await get('/attribute/label', '')),
      className: String(await get('/attribute/type', '')),
      enabled: withState ? (await get('/enabled', true)) !== false : true,
      clickable: true,
    };
  }

  async findElement(selector: Selector): Promise<WdaElement> {
    const locator = bestLocator(selector);
    if (!locator) throw new WdaError('Cannot build an iOS locator from an empty selector', 'wda');
    return this.withSession(async (id) => {
      const res = await this.request('POST', `/session/${id}/element`, locator);
      const elementId = this.elementIdOf(res?.value);
      if (!elementId) throw new WdaError('Element not found', 'wda', undefined, 'no such element');
      return this.describe(id, elementId, true);
    });
  }

  async findElements(selector: Selector): Promise<WdaElement[]> {
    const locator = bestLocator(selector);
    if (!locator) throw new WdaError('Cannot build an iOS locator from an empty selector', 'wda');
    return this.withSession(async (id) => {
      const res = await this.request('POST', `/session/${id}/elements`, locator);
      const found: WdaElement[] = [];
      for (const raw of Array.isArray(res?.value) ? res.value : []) {
        const elementId = this.elementIdOf(raw);
        if (elementId) found.push(await this.describe(id, elementId, false));
      }
      return found;
    });
  }

  async clickElement(elementId: string): Promise<void> {
    await this.withSession((id) => this.request('POST', `/session/${id}/element/${elementId}/click`, {}));
  }
}
