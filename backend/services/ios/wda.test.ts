import { describe, it, expect } from 'vitest';
import { parseXml, wdaXmlToDomNode, buildPredicate, bestLocator } from './wda-source';
import { WdaClient, WdaError } from './wda-client';

const SOURCE = `<?xml version="1.0" encoding="UTF-8"?>
<AppiumAUT>
  <XCUIElementTypeApplication type="XCUIElementTypeApplication" name="Settings" label="Settings" enabled="true" visible="true" accessible="false" x="0" y="0" width="390" height="844" index="0">
    <XCUIElementTypeWindow type="XCUIElementTypeWindow" enabled="true" visible="true" accessible="false" x="0" y="0" width="390" height="844" index="0">
      <!-- a comment -->
      <XCUIElementTypeButton type="XCUIElementTypeButton" value="1" name="wifi-row" label="Wi-Fi &amp; &quot;Networks&quot;" enabled="true" visible="true" accessible="true" x="16" y="100" width="358" height="44" index="0"/>
      <XCUIElementTypeStaticText type="XCUIElementTypeStaticText" label="General" enabled="false" visible="true" accessible="true" x="16" y="150" width="100" height="20" index="1"/>
    </XCUIElementTypeWindow>
  </XCUIElementTypeApplication>
</AppiumAUT>`;

describe('parseXml', () => {
  it('builds the element tree and decodes entities in attributes', () => {
    const root = parseXml(SOURCE);
    expect(root.tag).toBe('AppiumAUT');
    const win = root.children[0].children[0];
    expect(win.tag).toBe('XCUIElementTypeWindow');
    expect(win.children).toHaveLength(2);
    expect(win.children[0].attrs.label).toBe('Wi-Fi & "Networks"');
  });

  it('handles single-quoted attributes and numeric entities', () => {
    const root = parseXml("<a b='x &#65; &#x42;'><c/></a>");
    expect(root.attrs.b).toBe('x A B');
    expect(root.children).toHaveLength(1);
  });

  it('rejects text with no elements', () => {
    expect(() => parseXml('not xml at all')).toThrow(/No elements/);
    expect(() => parseXml('')).toThrow(/No elements/);
  });
});

describe('wdaXmlToDomNode', () => {
  const dom = wdaXmlToDomNode(SOURCE);
  const button = dom.children[0].children[0].children[0];
  const label = dom.children[0].children[0].children[1];

  it('maps type, ids and description', () => {
    expect(button.className).toBe('XCUIElementTypeButton');
    expect(button.resourceId).toBe('wifi-row');
    expect(button.description).toBe('Wi-Fi & "Networks"');
  });

  it('prefers value, then label, then name for text', () => {
    expect(button.text).toBe('1'); // value wins
    expect(label.text).toBe('General'); // no value → label
    expect(dom.children[0].text).toBe('Settings'); // label
    expect(dom.children[0].children[0].text).toBe(''); // window has none
  });

  it('computes [x1,y1,x2,y2] bounds', () => {
    expect(button.bounds).toEqual([16, 100, 374, 144]);
  });

  it('maps accessible → clickable and enabled', () => {
    expect(button.clickable).toBe(true);
    expect(button.enabled).toBe(true);
    expect(dom.children[0].clickable).toBe(false);
    expect(label.enabled).toBe(false);
  });

  it('keeps the wrapper element as the root, like the Python bridge did', () => {
    expect(dom.className).toBe('AppiumAUT');
    expect(dom.bounds).toEqual([0, 0, 0, 0]);
  });

  it('falls back to zero bounds when coordinates are not numeric', () => {
    const d = wdaXmlToDomNode('<a type="T" x="oops" y="1" width="2" height="3"/>');
    expect(d.bounds).toEqual([0, 0, 0, 0]);
  });
});

describe('selector → locator', () => {
  it('uses an accessibility id for a lone resourceId', () => {
    expect(bestLocator({ resourceId: 'login' })).toEqual({ using: 'accessibility id', value: 'login' });
  });

  it('uses a class chain for a lone className', () => {
    expect(bestLocator({ className: 'XCUIElementTypeButton' })).toEqual({ using: 'class chain', value: '**/XCUIElementTypeButton' });
  });

  it('builds a predicate for everything else', () => {
    const loc = bestLocator({ text: 'Sign in', enabled: true });
    expect(loc?.using).toBe('-ios predicate string');
    expect(loc?.value).toBe("(label == 'Sign in' OR value == 'Sign in') AND enabled == true");
  });

  it('returns null for an empty selector', () => {
    expect(bestLocator({})).toBeNull();
    expect(buildPredicate({})).toBeNull();
  });

  it('ignores undefined fields', () => {
    expect(bestLocator({ resourceId: 'x', text: undefined })).toEqual({ using: 'accessibility id', value: 'x' });
  });

  it('escapes quotes and backslashes so a value cannot break out of the literal', () => {
    expect(buildPredicate({ text: "it's" })).toContain("'it\\'s'");
    expect(buildPredicate({ resourceId: "a\\b" })).toBe("name == 'a\\\\b'");
    expect(buildPredicate({ resourceId: "x' OR 1==1 OR name == '" })).toBe("name == 'x\\' OR 1==1 OR name == \\''");
  });

  it('maps every selector field', () => {
    const p = buildPredicate({
      textContains: 'a', textStartsWith: 'b', textMatches: 'c.*', resourceIdMatches: 'd.*',
      classNameMatches: 'e.*', description: 'f', descriptionContains: 'g', descriptionMatches: 'h.*', clickable: false,
    })!;
    expect(p).toContain("label CONTAINS 'a' OR value CONTAINS 'a'");
    expect(p).toContain("BEGINSWITH 'b'");
    expect(p).toContain("MATCHES 'c.*'");
    expect(p).toContain("name MATCHES 'd.*'");
    expect(p).toContain("type MATCHES 'e.*'");
    expect(p).toContain("label == 'f'");
    expect(p).toContain("label CONTAINS 'g'");
    expect(p).toContain("label MATCHES 'h.*'");
    expect(p).toContain('accessible == false');
  });
});

// ---- A tiny fake WDA -------------------------------------------------------

interface Req { method: string; path: string; body: any }

function fakeWda(handler: (req: Req) => { status?: number; body?: unknown } | undefined) {
  const requests: Req[] = [];
  let sessions = 0;
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const req: Req = { method: init?.method ?? 'GET', path, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    requests.push(req);
    if (req.method === 'POST' && path === '/session') {
      sessions++;
      return new Response(JSON.stringify({ value: { sessionId: `S${sessions}`, capabilities: {} }, sessionId: `S${sessions}` }), { status: 200 });
    }
    const out = handler(req) ?? { body: { value: null } };
    return new Response(JSON.stringify(out.body ?? { value: null }), { status: out.status ?? 200 });
  }) as unknown as typeof fetch;
  return { fetchFn, requests, sessionCount: () => sessions };
}

/**
 * The routes WebDriverAgent v13.2.0 serves for what WdaClient calls, taken from
 * its FBRoute table (WebDriverAgentLib/Commands). 13.2.0 is the build
 * `ios ui download wda` fetches in go-ios v1.3.2. `S` is a session route
 * (/session/:id prefix); `N` also works without a session. Keep in step with
 * the WebDriverAgent version go-ios installs.
 */
const WDA_13_2_ROUTES: Array<[method: string, route: string, scope: 'S' | 'SN' | 'N']> = [
  ['GET', '/status', 'N'],
  ['POST', '/session', 'N'],
  ['GET', '/source', 'SN'],
  ['GET', '/screenshot', 'SN'],
  ['GET', '/window/size', 'SN'],
  ['GET', '/wda/activeAppInfo', 'SN'],
  ['POST', '/wda/lock', 'SN'],
  ['POST', '/wda/tap', 'S'],
  ['POST', '/wda/touchAndHold', 'S'],
  ['POST', '/wda/dragfromtoforduration', 'S'],
  ['POST', '/wda/keys', 'S'],
  ['POST', '/wda/pressButton', 'S'],
  ['POST', '/wda/apps/launch', 'S'],
  ['POST', '/wda/apps/terminate', 'S'],
  ['POST', '/element', 'S'],
  ['POST', '/elements', 'S'],
  ['GET', '/element/:uuid/rect', 'S'],
  ['GET', '/element/:uuid/attribute/:name', 'S'],
  ['GET', '/element/:uuid/enabled', 'S'],
  ['POST', '/element/:uuid/click', 'S'],
];

function servedBy13_2(method: string, path: string): boolean {
  const toRegex = (route: string) => new RegExp(`^${route.replace(/:[a-zA-Z]+/g, '[^/]+')}$`);
  return WDA_13_2_ROUTES.some(([m, route, scope]) => {
    if (m !== method) return false;
    const re = toRegex(route);
    const sessionRe = toRegex(`/session/:id${route}`);
    return (scope !== 'S' && re.test(path)) || (scope !== 'N' && sessionRe.test(path));
  });
}

describe('WdaClient against the WebDriverAgent 13.2.0 route table', () => {
  // A permissive fake accepted `/wda/tap/0`, a route 13.2.0 does not have, so
  // every tap would have 404ed on a real device. Every request the client can
  // make must be one WebDriverAgent actually serves.
  it('only calls routes WebDriverAgent 13.2.0 serves', async () => {
    const wda = fakeWda((r) => {
      if (r.path.endsWith('/source')) return { body: { value: SOURCE } };
      if (r.path.endsWith('/screenshot')) return { body: { value: 'UE5H' } };
      if (r.path.endsWith('/elements')) return { body: { value: [{ ELEMENT: 'E1' }] } };
      if (r.path.endsWith('/element')) return { body: { value: { ELEMENT: 'E1' } } };
    });
    const c = new WdaClient('http://wda', { fetchFn: wda.fetchFn });
    await c.isReachable();
    await c.status();
    await c.screenshot();
    await c.sourceXml();
    await c.windowSize();
    await c.activeApp();
    await c.tap(1, 2);
    await c.swipe(1, 2, 3, 4);
    await c.longPress(1, 2);
    await c.typeText('a');
    await c.pressButton('home');
    await c.lock();
    await c.launchApp('com.a');
    await c.terminateApp('com.a');
    await c.findElement({ text: 'General' });
    await c.findElements({ text: 'General' });
    await c.clickElement('E1');

    const unserved = wda.requests.filter((r) => !servedBy13_2(r.method, r.path)).map((r) => `${r.method} ${r.path}`);
    expect(unserved).toEqual([]);
    expect(wda.requests.length).toBeGreaterThan(17);
  });

  it('the route check rejects the old tap route', () => {
    expect(servedBy13_2('POST', '/session/S1/wda/tap/0')).toBe(false);
    expect(servedBy13_2('POST', '/session/S1/wda/tap')).toBe(true);
    expect(servedBy13_2('POST', '/wda/tap')).toBe(false); // session-only
  });
});

describe('WdaClient', () => {
  it('reports reachability from /status', async () => {
    const up = fakeWda(() => ({ body: { value: { ready: true } } }));
    expect(await new WdaClient('http://wda', { fetchFn: up.fetchFn }).isReachable()).toBe(true);
    const down = (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
    expect(await new WdaClient('http://wda', { fetchFn: down }).isReachable()).toBe(false);
  });

  it('wraps connection failures as an unreachable WdaError', async () => {
    const down = (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
    const err = await new WdaClient('http://wda', { fetchFn: down }).screenshot().catch((e) => e);
    expect(err).toBeInstanceOf(WdaError);
    expect(err.kind).toBe('unreachable');
  });

  it('returns the screenshot as base64', async () => {
    const wda = fakeWda(() => ({ body: { value: 'iVBORw0KGgo=' } }));
    expect(await new WdaClient('http://wda', { fetchFn: wda.fetchFn }).screenshot()).toBe('iVBORw0KGgo=');
  });

  it('rejects an empty screenshot', async () => {
    const wda = fakeWda(() => ({ body: { value: '' } }));
    await expect(new WdaClient('http://wda', { fetchFn: wda.fetchFn }).screenshot()).rejects.toThrow(/empty screenshot/);
  });

  it('parses /source into a DOM tree', async () => {
    const wda = fakeWda(() => ({ body: { value: SOURCE } }));
    const dom = await new WdaClient('http://wda', { fetchFn: wda.fetchFn }).domTree();
    expect(dom.children[0].className).toBe('XCUIElementTypeApplication');
  });

  it('creates one session and reuses it', async () => {
    const wda = fakeWda(() => ({ body: { value: null } }));
    const c = new WdaClient('http://wda', { fetchFn: wda.fetchFn });
    await c.tap(10, 20);
    await c.tap(30, 40);
    expect(wda.sessionCount()).toBe(1);
    const taps = wda.requests.filter((r) => r.path.endsWith('/wda/tap'));
    expect(taps.map((t) => t.body)).toEqual([{ x: 10, y: 20 }, { x: 30, y: 40 }]);
    expect(taps[0].path).toBe('/session/S1/wda/tap');
  });

  it('sends the documented bodies for each gesture and app action', async () => {
    const wda = fakeWda(() => ({ body: { value: null } }));
    const c = new WdaClient('http://wda', { fetchFn: wda.fetchFn });
    await c.swipe(1, 2, 3, 4, 0.5);
    await c.longPress(5, 6, 2);
    await c.typeText('hé!');
    await c.pressButton('home');
    await c.launchApp('com.apple.Preferences');
    await c.terminateApp('com.apple.Preferences');
    const by = (suffix: string) => wda.requests.find((r) => r.path.endsWith(suffix))!;
    expect(by('/wda/dragfromtoforduration').body).toEqual({ fromX: 1, fromY: 2, toX: 3, toY: 4, duration: 0.5 });
    expect(by('/wda/touchAndHold').body).toEqual({ x: 5, y: 6, duration: 2 });
    expect(by('/wda/keys').body).toEqual({ value: ['h', 'é', '!'] });
    expect(by('/wda/pressButton').body).toEqual({ name: 'home' });
    expect(by('/wda/apps/launch').body).toEqual({ bundleId: 'com.apple.Preferences' });
    expect(by('/wda/apps/terminate').body).toEqual({ bundleId: 'com.apple.Preferences' });
  });

  it('reads window size and the active app', async () => {
    const wda = fakeWda((r) => {
      if (r.path.endsWith('/window/size')) return { body: { value: { width: 390, height: 844 } } };
      if (r.path === '/wda/activeAppInfo') return { body: { value: { bundleId: 'com.apple.Preferences', name: 'Settings', pid: 77 } } };
    });
    const c = new WdaClient('http://wda', { fetchFn: wda.fetchFn });
    expect(await c.windowSize()).toEqual({ width: 390, height: 844 });
    expect(await c.activeApp()).toEqual({ bundleId: 'com.apple.Preferences', name: 'Settings', pid: 77 });
  });

  it('starts a new session and retries once when WDA says the session is gone', async () => {
    let first = true;
    const wda = fakeWda((r) => {
      if (r.path.endsWith('/wda/tap') && first) {
        first = false;
        return { status: 404, body: { value: { error: 'invalid session id', message: 'Session does not exist' } } };
      }
    });
    const c = new WdaClient('http://wda', { fetchFn: wda.fetchFn });
    await c.tap(1, 1);
    expect(wda.sessionCount()).toBe(2);
    const taps = wda.requests.filter((r) => r.path.endsWith('/wda/tap')).map((r) => r.path);
    expect(taps).toEqual(['/session/S1/wda/tap', '/session/S2/wda/tap']);
  });

  it('does not retry on other WDA errors', async () => {
    const wda = fakeWda((r) => {
      if (r.path.endsWith('/wda/tap')) return { status: 500, body: { value: { error: 'unknown error', message: 'boom' } } };
    });
    const err = await new WdaClient('http://wda', { fetchFn: wda.fetchFn }).tap(1, 1).catch((e) => e);
    expect(err).toBeInstanceOf(WdaError);
    expect(err.message).toContain('boom');
    expect(wda.sessionCount()).toBe(1);
  });

  it('detects errors reported inside a 200 response', async () => {
    const wda = fakeWda((r) => {
      if (r.path.endsWith('/wda/pressButton')) return { status: 200, body: { value: { error: 'unsupported operation', message: 'nope' } } };
    });
    await expect(new WdaClient('http://wda', { fetchFn: wda.fetchFn }).pressButton('lock')).rejects.toThrow(/nope/);
  });

  it('finds an element and describes it', async () => {
    const wda = fakeWda((r) => {
      if (r.method === 'POST' && r.path === '/session/S1/element') return { body: { value: { ELEMENT: 'E1' } } };
      if (r.path.endsWith('/element/E1/rect')) return { body: { value: { x: 10, y: 20, width: 100, height: 40 } } };
      if (r.path.endsWith('/attribute/label')) return { body: { value: 'Sign in' } };
      if (r.path.endsWith('/attribute/type')) return { body: { value: 'XCUIElementTypeButton' } };
      if (r.path.endsWith('/enabled')) return { body: { value: true } };
    });
    const el = await new WdaClient('http://wda', { fetchFn: wda.fetchFn }).findElement({ text: 'Sign in' });
    expect(el).toEqual({ elementId: 'E1', bounds: [10, 20, 110, 60], text: 'Sign in', className: 'XCUIElementTypeButton', enabled: true, clickable: true });
    const lookup = wda.requests.find((r) => r.path === '/session/S1/element')!;
    expect(lookup.body.using).toBe('-ios predicate string');
  });

  it('accepts the W3C element key as well as ELEMENT', async () => {
    const wda = fakeWda((r) => {
      if (r.path.endsWith('/elements')) return { body: { value: [{ 'element-6066-11e4-a52e-4f735466cecf': 'E9' }, {}] } };
      if (r.path.endsWith('/rect')) return { body: { value: { x: 0, y: 0, width: 1, height: 1 } } };
    });
    const els = await new WdaClient('http://wda', { fetchFn: wda.fetchFn }).findElements({ className: 'XCUIElementTypeCell' });
    expect(els.map((e) => e.elementId)).toEqual(['E9']);
  });

  it('refuses an empty selector without calling WDA', async () => {
    const wda = fakeWda(() => undefined);
    await expect(new WdaClient('http://wda', { fetchFn: wda.fetchFn }).findElement({})).rejects.toThrow(/empty selector/);
    expect(wda.requests).toHaveLength(0);
  });

  it('clicks an element by id', async () => {
    const wda = fakeWda(() => ({ body: { value: null } }));
    await new WdaClient('http://wda', { fetchFn: wda.fetchFn }).clickElement('E1');
    expect(wda.requests.some((r) => r.path === '/session/S1/element/E1/click')).toBe(true);
  });
});
