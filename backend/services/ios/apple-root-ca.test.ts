import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { APPLE_ROOT_CA_PEM, APPLE_ROOT_CA_SHA256, fingerprintSha256, goCertDirEnv, writeAppleRootCaDir, GO_LINUX_CERT_DIRS } from './apple-root-ca';
import { GoIosClient, type SpawnFn } from './go-ios-client';
import { EventEmitter } from 'events';
import { classifyError, remedyFor } from './go-ios-errors';

describe('Apple Root CA', () => {
  // Pinned: the same root gs.apple.com served on 2026-12-01 and apple.com publishes.
  it('is the pinned certificate', () => {
    expect(fingerprintSha256(APPLE_ROOT_CA_PEM)).toBe(APPLE_ROOT_CA_SHA256);
  });

  it('is written once into the given directory', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apple-ca-'));
    try {
      expect(writeAppleRootCaDir(dir)).toBe(dir);
      expect(fs.readFileSync(path.join(dir, 'AppleRootCA.pem'), 'utf8')).toBe(APPLE_ROOT_CA_PEM);
      const mtime = fs.statSync(path.join(dir, 'AppleRootCA.pem')).mtimeMs;
      writeAppleRootCaDir(dir);
      expect(fs.statSync(path.join(dir, 'AppleRootCA.pem')).mtimeMs).toBe(mtime);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('goCertDirEnv', () => {
  it('on Linux keeps Go\'s default directories and adds the Apple one', () => {
    expect(goCertDirEnv('linux', undefined, '/d/trust')).toBe([...GO_LINUX_CERT_DIRS, '/d/trust'].join(':'));
  });

  it('keeps a caller\'s own SSL_CERT_DIR in front, without duplicating the Apple one', () => {
    expect(goCertDirEnv('linux', '/custom/a:/custom/b', '/d/trust')).toBe('/custom/a:/custom/b:/d/trust');
    expect(goCertDirEnv('linux', '/custom/a:/d/trust', '/d/trust')).toBe('/custom/a:/d/trust');
  });

  it('does nothing on Windows (Go uses the Windows store) or macOS (already trusted)', () => {
    expect(goCertDirEnv('win32', undefined, '/d/trust')).toBeNull();
    expect(goCertDirEnv('darwin', undefined, '/d/trust')).toBeNull();
  });
});

describe('GoIosClient passes SSL_CERT_DIR to go-ios', () => {
  function capture(platform: NodeJS.Platform) {
    const envs: NodeJS.ProcessEnv[] = [];
    const spawn: SpawnFn = (_f, _a, o) => {
      envs.push(o.env);
      const p = new EventEmitter() as any;
      p.stdout = new EventEmitter();
      p.stderr = new EventEmitter();
      p.kill = () => true;
      setImmediate(() => { p.stdout.emit('data', '{"version":"1.3.2"}'); p.emit('close', 0, null); });
      return p;
    };
    return { client: new GoIosClient({ binary: 'ios', spawn, appleCertDir: '/d/trust', platform }), envs };
  }

  it('on Linux', async () => {
    const saved = process.env.SSL_CERT_DIR;
    delete process.env.SSL_CERT_DIR;
    try {
      const { client, envs } = capture('linux');
      await client.version();
      expect(envs[0].SSL_CERT_DIR).toBe([...GO_LINUX_CERT_DIRS, '/d/trust'].join(':'));
    } finally {
      if (saved !== undefined) process.env.SSL_CERT_DIR = saved;
    }
  });

  it('not on Windows', async () => {
    const saved = process.env.SSL_CERT_DIR;
    delete process.env.SSL_CERT_DIR;
    try {
      const { client, envs } = capture('win32');
      await client.version();
      expect(envs[0].SSL_CERT_DIR).toBeUndefined();
    } finally {
      if (saved !== undefined) process.env.SSL_CERT_DIR = saved;
    }
  });
});

describe('the untrusted-root mount failure', () => {
  // Verbatim from the device check on Windows against an iPhone on iOS 26.4.1, 2026-12-01.
  const REAL = 'error mounting image: MountImage: failed to get signature from Apple: getSignature: failed to send request: Post "https://gs.apple.com/TSS/controller?action=2": tls: failed to verify certificate: x509: certificate signed by unknown authority';

  it('is classified and comes with the Windows fix', () => {
    expect(classifyError(REAL)).toBe('APPLE_ROOT_UNTRUSTED');
    expect(remedyFor('APPLE_ROOT_UNTRUSTED')).toMatch(/certutil -user -addstore Root/);
  });

  it('other certificate errors are not', () => {
    expect(classifyError('Get "https://example.com": x509: certificate signed by unknown authority')).toBe('UNKNOWN');
  });
});
