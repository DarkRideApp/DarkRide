import { WdaError } from '../../ios/wda-client';
import { describe, it, expect, beforeEach } from 'vitest';
import { clearEndpoints } from '../../../api/api-service';
import { registerDeviceEndpoints } from '../../../api/devices';
import { registerIosCaptureEndpoints, SETUP_APPS } from '../../../api/ios-capture';
import { WIREGUARD_APP_ID } from '../../ios/ios-capture-tunnel';
import { devices } from '../../../db/schema';
import { createTestDb } from '../../../test-utils/create-test-db';
import { MASKED_VALUE } from '../../secret-masking';
import type { ToolCaller } from '../../ai-tools';
import type { DOMNode } from '../../../../shared/types/automation';
import { runRouteTool, type RouteToolSpec } from '../dispatch';
import {
  DEVICE_TOOLS,
  DOM_OUTLINE_CHAR_BUDGET,
  CRASH_DEFAULT_LENGTH,
  FIND_ELEMENTS_DEFAULT_LIMIT,
  SELECTOR_FIELDS,
} from './device';

const ANDROID = 'emulator-5554';
const IPHONE = '00008110-000A1B2C3D4E5F60';

function caller(scopes: string[]): ToolCaller {
  return { userId: 3, username: 'tester', via: 'oauth', effectiveScopes: new Set(scopes) };
}
const READ = caller(['core.devices:read']);
const ALL = caller(['core.devices:read', 'core.devices:manage', 'core.traffic:manage']);

function tool(name: string): RouteToolSpec {
  const t = DEVICE_TOOLS.find((s) => s.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

// ---- fakes -------------------------------------------------------------------

const ANDROID_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">
<node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[0,0][1080,2400]">
  <node index="0" text="" resource-id="" class="android.widget.LinearLayout" package="com.example.app" content-desc="" clickable="false" enabled="true" password="false" bounds="[0,0][1080,2400]">
    <node index="0" text="Welcome &amp; hello" resource-id="com.example.app:id/title" class="android.widget.TextView" package="com.example.app" content-desc="" clickable="false" enabled="true" password="false" bounds="[40,100][1040,200]" />
    <node index="1" text="hunter2" resource-id="com.example.app:id/password" class="android.widget.EditText" package="com.example.app" content-desc="" clickable="true" enabled="true" focused="true" password="true" bounds="[40,300][1040,400]" />
    <node index="2" text="Sign in" resource-id="com.example.app:id/login" class="android.widget.Button" package="com.example.app" content-desc="Sign in button" clickable="true" enabled="false" password="false" bounds="[40,500][1040,600]" />
  </node>
</node>
</hierarchy>`;

function fakeAndroid(xml = ANDROID_XML) {
  const commands: string[] = [];
  return {
    commands,
    async getDeviceStatus(id: string) { return id === ANDROID ? { id, isOnline: true } : null; },
    async getAllDeviceStatuses() { return []; },
    executeShellCommand(_id: string, cmd: string) {
      commands.push(cmd);
      if (cmd.startsWith('uiautomator dump')) return Promise.resolve('UI hierchary dumped to: /sdcard/x.xml');
      if (cmd.startsWith('cat ')) return Promise.resolve(xml);
      return Promise.resolve('');
    },
  };
}

const IOS_DOM: DOMNode = {
  className: 'XCUIElementTypeApplication', text: 'Example', resourceId: 'Example', description: 'Example',
  bounds: [0, 0, 390, 844], clickable: true, enabled: true,
  children: [
    {
      className: 'XCUIElementTypeOther', text: '', resourceId: '', description: '', bounds: [0, 0, 390, 844],
      clickable: false, enabled: true,
      children: [
        { className: 'XCUIElementTypeSecureTextField', text: 'topsecret', resourceId: 'pw', description: '', bounds: [20, 200, 370, 244], clickable: true, enabled: true, children: [] },
        { className: 'XCUIElementTypeButton', text: 'Continue', resourceId: 'continue', description: 'Continue', bounds: [20, 300, 370, 344], clickable: true, enabled: false, children: [] },
      ],
    },
  ],
};

function fakeIos() {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const rec = (method: string, ...args: unknown[]) => calls.push({ method, args });
  return {
    calls,
    crashContent: 'Incident Identifier: X\n' + 'x'.repeat(50_000),
    crashes: [
      { filename: 'ExampleApp-2026-12-01-101010.ips', path: 'ExampleApp-2026-12-01-101010.ips' },
      { filename: 'OtherThing-2026-11-30-090000.ips', path: 'Retired/OtherThing-2026-11-30-090000.ips' },
    ],
    elements: [] as unknown[],
    isOnline: (id: string) => id === IPHONE,
    async getAllDeviceStatuses() { return []; },
    async wdaStatus(id: string) { rec('wdaStatus', id); return { running: true, port: 9401 }; },
    async wdaDom(id: string) { rec('wdaDom', id); return { source: '<XCUIElementTypeApplication/>', format: 'xml' }; },
    async wdaDomParsed(id: string) { rec('wdaDomParsed', id); return IOS_DOM; },
    async wdaFindElement(id: string, selector: unknown) {
      rec('wdaFindElement', id, selector);
      return { elementId: 'E1', bounds: [20, 300, 370, 344], text: 'Continue', className: 'XCUIElementTypeButton', enabled: true, clickable: true };
    },
    async wdaFindElements(id: string, selector: unknown) { rec('wdaFindElements', id, selector); return this.elements; },
    async listCrashLogs(id: string, opts: { contains?: string } = {}) {
      rec('listCrashLogs', id, opts);
      const needle = opts.contains?.toLowerCase();
      const items = needle ? this.crashes.filter((c) => c.path.toLowerCase().includes(needle)) : this.crashes;
      return { items, total: items.length };
    },
    async getCrashLog(id: string, p: string) { rec('getCrashLog', id, p); return { content: this.crashContent }; },
    async listProcesses(id: string) {
      rec('listProcesses', id);
      return [{ pid: 30, name: 'SpringBoard' }, { pid: 10, name: 'ExampleApp' }, { pid: 20, name: 'backboardd' }];
    },
  };
}

function fakeTunnel() {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  return {
    calls,
    async status(id: string, opts: { refresh?: boolean }) {
      calls.push({ method: 'status', args: [id, opts] });
      return { enabled: true, port: 51830, endpoint: '192.0.2.10:51830', currentEndpoint: '192.0.2.10:51830', endpointChanged: false };
    },
    async enable(id: string) {
      calls.push({ method: 'enable', args: [id] });
      return { port: 51830, endpoint: '192.0.2.10:51830', profileIdentifier: 'com.example.capture' };
    },
    async disable(id: string, opts: { force?: boolean }) {
      calls.push({ method: 'disable', args: [id, opts] });
      return { disabled: true, profileRemoved: true };
    },
    profileFor() { return '<plist>PrivateKey = SECRET</plist>'; },
  };
}

let db: ReturnType<typeof createTestDb>;
let android: ReturnType<typeof fakeAndroid>;
let ios: ReturnType<typeof fakeIos>;
let tunnel: ReturnType<typeof fakeTunnel>;
let launched: Array<[string, string]>;

function boot(xml?: string) {
  clearEndpoints();
  db = createTestDb();
  db.insert(devices).values([{ id: ANDROID, platform: 'android' }, { id: IPHONE, platform: 'ios' }]).run();
  android = fakeAndroid(xml);
  ios = fakeIos();
  tunnel = fakeTunnel();
  launched = [];
  registerDeviceEndpoints(android as any, db as any, ios as any);
  registerIosCaptureEndpoints({
    db: db as any,
    tunnel,
    async launchApp(udid, bundleId) { launched.push([udid, bundleId]); },
  });
}

beforeEach(() => boot());

// ---- specs as a whole ----------------------------------------------------------

describe('DEVICE_TOOLS', () => {
  it('never wraps a route that hands out the capture tunnel key', () => {
    for (const s of DEVICE_TOOLS) {
      expect(s.route, s.name).not.toMatch(/\/profile$/);
      expect(s.route, s.name).not.toMatch(/wg-qr/);
    }
  });

  it('the open tool offers exactly the setup apps the route accepts', () => {
    const app = (tool('open_ios_setup_app').inputSchema.properties.app as { enum: string[] }).enum;
    expect(app).toEqual(Object.keys(SETUP_APPS));
  });

  it('offers only selector fields the iOS locator uses', () => {
    expect(SELECTOR_FIELDS).not.toContain('index');
    expect(SELECTOR_FIELDS).not.toContain('instance');
  });
});

// ---- UI hierarchy ----------------------------------------------------------------

describe('get_device_ui_hierarchy', () => {
  const spec = () => tool('get_device_ui_hierarchy');

  it('dumps an Android screen over ADB and returns a compact outline', async () => {
    const out = (await runRouteTool(spec(), { id: ANDROID }, READ)) as any;

    expect(android.commands[0]).toMatch(/^uiautomator dump \/sdcard\/darkride_dom_\d+\.xml$/);
    expect(android.commands[1]).toMatch(/^cat /);
    expect(out.platform).toBe('android');
    expect(out.view).toBe('outline');
    expect(out.packages).toEqual(['com.example.app']);
    expect(out.totalNodes).toBe(5);
    // The two layout containers are dropped; their children move up.
    expect(out.lines).toEqual([
      'android.widget.TextView text="Welcome & hello" id=com.example.app:id/title bounds=[40,100,1040,200]',
      `android.widget.EditText text="${MASKED_VALUE}" id=com.example.app:id/password bounds=[40,300,1040,400] clickable focused password`,
      'android.widget.Button text="Sign in" id=com.example.app:id/login desc="Sign in button" bounds=[40,500,1040,600] clickable disabled',
    ]);
    expect(JSON.stringify(out)).not.toContain('hunter2');
    expect(out.truncated).toBe(false);
  });

  it('keeps layout containers, indented, when asked', async () => {
    const out = (await runRouteTool(spec(), { id: ANDROID, includeLayout: true }, READ)) as any;
    expect(out.lines).toHaveLength(5);
    expect(out.lines[0]).toBe('android.widget.FrameLayout bounds=[0,0,1080,2400]');
    expect(out.lines[1]).toBe('  android.widget.LinearLayout bounds=[0,0,1080,2400]');
    expect(out.lines[2]).toMatch(/^ {4}android\.widget\.TextView/);
  });

  it('filters with contains, flat', async () => {
    const out = (await runRouteTool(spec(), { id: ANDROID, contains: 'SIGN IN' }, READ)) as any;
    expect(out.lines).toEqual([
      'android.widget.Button text="Sign in" id=com.example.app:id/login desc="Sign in button" bounds=[40,500,1040,600] clickable disabled',
    ]);
    expect(out.matchingNodes).toBe(1);
  });

  it('caps a huge dump by node count and character budget and says so', async () => {
    const dump = (pad: number) => {
      const many = Array.from(
        { length: 5000 },
        (_, i) => `<node text="Item number ${i} ${'y'.repeat(pad)}" resource-id="com.example.app:id/row" class="android.widget.TextView" package="com.example.app" content-desc="" clickable="true" enabled="true" bounds="[0,${i}][1080,${i + 1}]" />`,
      ).join('');
      return `<?xml version="1.0"?><hierarchy rotation="0"><node class="android.widget.ListView" package="com.example.app" bounds="[0,0][1080,2400]">${many}</node></hierarchy>`;
    };

    boot(dump(0));
    const capped = (await runRouteTool(spec(), { id: ANDROID }, READ)) as any;
    expect(capped.truncated).toBe(true);
    expect(capped.shownNodes).toBe(300);
    expect(capped.matchingNodes).toBe(5000);
    expect(capped.hint).toMatch(/contains/);

    boot(dump(150));
    const big = (await runRouteTool(spec(), { id: ANDROID, maxNodes: 2000 }, READ)) as any;
    expect(big.truncated).toBe(true);
    expect(big.shownNodes).toBeLessThan(2000);
    expect(big.lines.join('\n').length).toBeLessThanOrEqual(DOM_OUTLINE_CHAR_BUDGET);
    // Still a whole object, not the dispatcher's cut string.
    expect(Array.isArray(big.lines)).toBe(true);
  });

  it('returns the raw dump when asked, password text masked', async () => {
    const out = (await runRouteTool(spec(), { id: ANDROID, view: 'raw' }, READ)) as any;
    expect(out).toEqual({ deviceId: ANDROID, dom: ANDROID_XML.replace('text="hunter2"', `text="${MASKED_VALUE}"`), format: 'xml' });
    expect(out.dom).toContain('text="Sign in"');
  });

  it('masks secure fields in the raw iOS tree', async () => {
    const out = (await runRouteTool(spec(), { id: IPHONE, view: 'raw' }, READ)) as any;
    expect(out.format).toBe('json');
    expect(JSON.stringify(out)).not.toContain('topsecret');
    expect(out.dom.children[0].children[0].text).toBe(MASKED_VALUE);
    expect(out.dom.children[0].children[1].text).toBe('Continue');
  });

  it('never matches contains against password text', async () => {
    const out = (await runRouteTool(spec(), { id: ANDROID, contains: 'hunter' }, READ)) as any;
    expect(out.lines).toEqual([]);
    const ios2 = (await runRouteTool(spec(), { id: IPHONE, contains: 'topsec' }, READ)) as any;
    expect(ios2.lines).toEqual([]);
  });

  it('keeps the outline a whole object when text is quote and backslash heavy', async () => {
    const nasty = '&quot;\\'.repeat(60);
    const rows = Array.from(
      { length: 3000 },
      (_, i) => `<node text="${nasty}${i}" resource-id="" class="android.widget.TextView" package="com.example.app" content-desc="${nasty}" clickable="true" enabled="true" bounds="[0,${i}][1,${i + 1}]" />`,
    ).join('');
    boot(`<?xml version="1.0"?><hierarchy rotation="0">${rows}</hierarchy>`);
    const out = (await runRouteTool(spec(), { id: ANDROID, maxNodes: 2000 }, READ)) as any;
    expect(Array.isArray(out.lines)).toBe(true);
    expect(out.truncated).toBe(true);
    expect(JSON.stringify(out).length).toBeLessThan(60_000);
  });

  it('falls back to the raw dump when the XML cannot be read', async () => {
    boot('<?xml version="1.0"?><hierarchy rotation="0"></hierarchy>');
    const out = (await runRouteTool(spec(), { id: ANDROID }, READ)) as any;
    expect(out.view).toBe('raw');
    expect(out.dom).toContain('<hierarchy');
  });

  it('reads an iOS screen through WDA, masks secure fields and skips duplicated names', async () => {
    const out = (await runRouteTool(spec(), { id: IPHONE }, READ)) as any;
    expect(ios.calls).toEqual([{ method: 'wdaDomParsed', args: [IPHONE] }]);
    expect(out.platform).toBe('ios');
    expect(out.packages).toBeUndefined();
    expect(out.lines).toEqual([
      'XCUIElementTypeApplication text="Example" bounds=[0,0,390,844] clickable',
      `  XCUIElementTypeSecureTextField text="${MASKED_VALUE}" id=pw bounds=[20,200,370,244] clickable password`,
      '  XCUIElementTypeButton text="Continue" id=continue bounds=[20,300,370,344] clickable disabled',
    ]);
    expect(JSON.stringify(out)).not.toContain('topsecret');
  });
});

// ---- iOS element search ----------------------------------------------------------

describe('find_ios_element / find_ios_elements', () => {
  it('sends only known selector fields as { selector }', async () => {
    const out = await runRouteTool(
      tool('find_ios_element'),
      { id: IPHONE, selector: { resourceId: 'continue', clickable: true, index: 2, bogus: 'x' } },
      READ,
    );
    expect(ios.calls).toEqual([{ method: 'wdaFindElement', args: [IPHONE, { resourceId: 'continue', clickable: true }] }]);
    expect(out).toMatchObject({ elementId: 'E1', text: 'Continue' });
  });

  it('refuses selector values of the wrong type before calling the device', async () => {
    await expect(
      runRouteTool(tool('find_ios_element'), { id: IPHONE, selector: { clickable: 'false' } }, READ),
    ).rejects.toThrow(/selector.clickable must be a boolean/);
    await expect(
      runRouteTool(tool('find_ios_elements'), { id: IPHONE, selector: { text: 5 } }, READ),
    ).rejects.toThrow(/selector.text must be a string/);
    expect(ios.calls).toEqual([]);
  });

  it('refuses an empty selector before calling the device', async () => {
    await expect(runRouteTool(tool('find_ios_element'), { id: IPHONE, selector: { index: 1 } }, READ)).rejects.toThrow(/at least one/);
    expect(ios.calls).toEqual([]);
  });

  it('is iOS only', async () => {
    await expect(
      runRouteTool(tool('find_ios_element'), { id: ANDROID, selector: { text: 'x' } }, READ),
    ).rejects.toThrow(/400 .*only available for iOS/);
  });

  it.each([
    ['no match', new WdaError('WebDriverAgent POST /session/s/element failed: unable to find', 'wda', 404, 'no such element'), /404 Element not found/],
    ['WDA not running', new WdaError('WebDriverAgent is not running for this device. Launch it first.', 'unreachable'), /503 WebDriverAgent is not running/],
    ['a selector WDA rejects', new WdaError('WebDriverAgent POST /session/s/element failed: bad xpath', 'wda', 400, 'invalid selector'), /400 .*bad xpath/],
    ['another WDA error', new WdaError('WebDriverAgent POST /session/s/element failed: session gone', 'wda', 500, 'unknown error'), /502 .*session gone/],
    ['a non-WDA error', new Error('boom'), /500 boom/],
  ])('reports %s with its own status and message', async (_label, err, expected) => {
    ios.wdaFindElement = async () => { throw err; };
    ios.wdaFindElements = async () => { throw err; };
    await expect(runRouteTool(tool('find_ios_element'), { id: IPHONE, selector: { text: 'x' } }, READ)).rejects.toThrow(expected);
    if (!String(expected).includes('Element not found')) {
      await expect(runRouteTool(tool('find_ios_elements'), { id: IPHONE, selector: { text: 'x' } }, READ)).rejects.toThrow(expected);
    }
  });

  it('caps the element list', async () => {
    ios.elements = Array.from({ length: 120 }, (_, i) => ({ elementId: `E${i}`, bounds: [0, 0, 1, 1], text: `t${i}`, className: 'XCUIElementTypeCell' }));
    const spec = tool('find_ios_elements');

    const def = (await runRouteTool(spec, { id: IPHONE, selector: { className: 'XCUIElementTypeCell' } }, READ)) as any;
    expect(ios.calls[0]).toEqual({ method: 'wdaFindElements', args: [IPHONE, { className: 'XCUIElementTypeCell' }] });
    expect(def.total).toBe(120);
    expect(def.shown).toBe(FIND_ELEMENTS_DEFAULT_LIMIT);
    expect(def.elements).toHaveLength(FIND_ELEMENTS_DEFAULT_LIMIT);

    const few = (await runRouteTool(spec, { id: IPHONE, selector: { className: 'XCUIElementTypeCell' }, limit: 3 }, READ)) as any;
    expect(few.elements.map((e: any) => e.elementId)).toEqual(['E0', 'E1', 'E2']);
  });
});

// ---- WDA, crashes, processes ----------------------------------------------------

describe('get_wda_status', () => {
  it('reports the runner state', async () => {
    expect(await runRouteTool(tool('get_wda_status'), { id: IPHONE }, READ)).toEqual({ running: true, port: 9401 });
    expect(ios.calls).toEqual([{ method: 'wdaStatus', args: [IPHONE] }]);
  });

  it('refuses an Android device', async () => {
    await expect(runRouteTool(tool('get_wda_status'), { id: ANDROID }, READ)).rejects.toThrow(/iOS device required/);
  });
});

describe('list_ios_crash_reports', () => {
  it('lists and filters', async () => {
    const all = (await runRouteTool(tool('list_ios_crash_reports'), { id: IPHONE }, READ)) as any;
    expect(all).toEqual({ total: 2, shown: 2, crashes: ios.crashes });
    const some = (await runRouteTool(tool('list_ios_crash_reports'), { id: IPHONE, contains: 'exampleapp' }, READ)) as any;
    expect(ios.calls.at(-1)).toEqual({ method: 'listCrashLogs', args: [IPHONE, { contains: 'exampleapp' }] });
    expect(some.total).toBe(1);
    expect(some.crashes.map((c: any) => c.filename)).toEqual(['ExampleApp-2026-12-01-101010.ips']);
  });
});

describe('get_ios_crash_report', () => {
  const path = 'Retired/OtherThing-2026-11-30-090000.ips';

  it('passes path as the query and returns a capped window', async () => {
    const out = (await runRouteTool(tool('get_ios_crash_report'), { id: IPHONE, path }, READ)) as any;
    expect(ios.calls).toEqual([{ method: 'getCrashLog', args: [IPHONE, path] }]);
    expect(out.totalChars).toBe(ios.crashContent.length);
    expect(out.content).toHaveLength(CRASH_DEFAULT_LENGTH);
    expect(out.content.startsWith('Incident Identifier')).toBe(true);
    expect(out.truncated).toBe(true);
    expect(out.nextOffset).toBe(CRASH_DEFAULT_LENGTH);
  });

  it('pages to the end', async () => {
    const total = ios.crashContent.length;
    const out = (await runRouteTool(tool('get_ios_crash_report'), { id: IPHONE, path, offset: total - 10, length: 500 }, READ)) as any;
    expect(out.content).toHaveLength(10);
    expect(out.truncated).toBe(false);
    expect(out.nextOffset).toBeNull();
  });

  it('keeps a JSON-dense window under the result cap, with nextOffset', async () => {
    ios.crashContent = '"\n'.repeat(60_000);
    const out = (await runRouteTool(tool('get_ios_crash_report'), { id: IPHONE, path, length: 50_000 }, READ)) as any;
    expect(typeof out.nextOffset).toBe('number');
    expect(out.nextOffset).toBe(out.content.length);
    expect(JSON.stringify(out).length).toBeLessThan(60_000);
  });

  it('refuses a path go-ios would read as a flag', async () => {
    await expect(runRouteTool(tool('get_ios_crash_report'), { id: IPHONE, path: '--help' }, READ)).rejects.toThrow(/must not start/);
    expect(ios.calls).toEqual([]);
  });

  it('needs a path', async () => {
    await expect(runRouteTool(tool('get_ios_crash_report'), { id: IPHONE }, READ)).rejects.toThrow(/path is required/);
  });
});

describe('list_ios_processes', () => {
  it('sorts by name and filters', async () => {
    const out = (await runRouteTool(tool('list_ios_processes'), { id: IPHONE }, READ)) as any;
    expect(out.processes.map((p: any) => p.name)).toEqual(['backboardd', 'ExampleApp', 'SpringBoard']);
    const one = (await runRouteTool(tool('list_ios_processes'), { id: IPHONE, contains: 'example' }, READ)) as any;
    expect(one).toEqual({ total: 3, shown: 1, processes: [{ pid: 10, name: 'ExampleApp' }] });
  });
});

// ---- iOS capture ---------------------------------------------------------------

describe('iOS capture tools', () => {
  it('reads status, reusing the phone answer unless refresh is 1', async () => {
    const out = await runRouteTool(tool('get_ios_capture_status'), { id: IPHONE }, READ);
    expect(out).toMatchObject({ enabled: true, port: 51830 });
    await runRouteTool(tool('get_ios_capture_status'), { id: IPHONE, refresh: 1 }, READ);
    expect(tunnel.calls).toEqual([
      { method: 'status', args: [IPHONE, { refresh: false }] },
      { method: 'status', args: [IPHONE, { refresh: true }] },
    ]);
  });

  it('enables', async () => {
    const out = await runRouteTool(tool('enable_ios_capture'), { id: IPHONE }, ALL);
    expect(out).toEqual({ port: 51830, endpoint: '192.0.2.10:51830', profileIdentifier: 'com.example.capture' });
    expect(tunnel.calls).toEqual([{ method: 'enable', args: [IPHONE] }]);
  });

  it('disables, passing force through', async () => {
    await runRouteTool(tool('disable_ios_capture'), { id: IPHONE }, ALL);
    await runRouteTool(tool('disable_ios_capture'), { id: IPHONE, force: true }, ALL);
    expect(tunnel.calls).toEqual([
      { method: 'disable', args: [IPHONE, { force: false }] },
      { method: 'disable', args: [IPHONE, { force: true }] },
    ]);
  });

  it('opens a setup app by name', async () => {
    expect(await runRouteTool(tool('open_ios_setup_app'), { id: IPHONE, app: 'wireguard' }, ALL)).toEqual({ bundleId: WIREGUARD_APP_ID });
    expect(launched).toEqual([[IPHONE, WIREGUARD_APP_ID]]);
  });

  it('refuses an Android device', async () => {
    await expect(runRouteTool(tool('enable_ios_capture'), { id: ANDROID }, ALL)).rejects.toThrow(/iOS device required/);
    expect(tunnel.calls).toEqual([]);
  });

  it('refuses enable and disable without core.traffic:manage', async () => {
    await expect(runRouteTool(tool('enable_ios_capture'), { id: IPHONE }, READ)).rejects.toThrow(/insufficient scope/);
    await expect(runRouteTool(tool('disable_ios_capture'), { id: IPHONE, force: true }, READ)).rejects.toThrow(/insufficient scope/);
    await expect(runRouteTool(tool('open_ios_setup_app'), { id: IPHONE, app: 'settings' }, READ)).rejects.toThrow(/insufficient scope/);
    expect(tunnel.calls).toEqual([]);
    expect(launched).toEqual([]);
  });

  it('refuses the read tools without core.devices:read', async () => {
    await expect(runRouteTool(tool('get_device_ui_hierarchy'), { id: ANDROID }, caller(['core.traffic:manage']))).rejects.toThrow(/insufficient scope/);
    expect(android.commands).toEqual([]);
  });
});
