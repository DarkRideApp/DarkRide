import { describe, it, expect } from 'vitest';
import { existsSync } from 'fs';
import path from 'path';
import { ServerMitmproxyPool } from './server-mitmproxy-pool';

describe('ServerMitmproxyPool.spawnArgs', () => {
  it('loads the private-address guard before the bridge, so it pins every upstream connection', () => {
    const args = new ServerMitmproxyPool('python/mitmproxy_bridge.py').spawnArgs(41234, 'chrome');
    const scripts = args.flatMap((a, i) => (args[i - 1] === '-s' ? [a] : []));
    expect(scripts.map((s) => path.basename(s))).toEqual(['mitm_private_guard.py', 'mitmproxy_bridge.py']);
    for (const s of scripts) expect(existsSync(s)).toBe(true);
    expect(args).toEqual(expect.arrayContaining(['--listen-host', '127.0.0.1', '--listen-port', '41234', 'tls_profile=chrome']));
  });
});
