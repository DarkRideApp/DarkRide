import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as zlib from 'zlib';
import { ProxiedRequestService } from './proxied-request-service';
import { createTestDb } from '../test-utils/create-test-db';
import type { ProxiedHttpResponse, ProxiedJob } from '../../shared/types/api';

// Memory kept after proxied requests finish: history and finished async jobs
// share one byte budget, history keeps a capped prefix of each body, and the
// caller still gets the whole response. Everything runs against a loopback server.

let server: http.Server;
let port: number;

/** Body of `n` bytes: ASCII text, binary, or 3-byte UTF-8 characters. */
function bodyFor(kind: string, n: number, tag: string): { type: string; data: Buffer } {
  if (kind === 'bin') {
    const b = Buffer.alloc(n);
    for (let i = 0; i < n; i++) b[i] = (i * 7 + tag.length) & 0xff;
    return { type: 'application/octet-stream', data: b };
  }
  if (kind === 'utf8') {
    // '€' is 3 bytes in UTF-8 and 1 UTF-16 unit, so bytes != length.
    return { type: 'text/plain; charset=utf-8', data: Buffer.from(tag + '€'.repeat(Math.ceil(n / 3)), 'utf8') };
  }
  return { type: 'text/plain', data: Buffer.from((tag + ':').padEnd(n, 'x')) };
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://127.0.0.1');
    if (u.pathname === '/bomb') {
      // 64 MB of zeros gzipped to well under the wire cap.
      const gz = zlib.gzipSync(Buffer.alloc(64 * 1024 * 1024));
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip' });
      res.end(gz);
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const { type, data } = bodyFor(u.pathname.slice(1), Number(u.searchParams.get('n') ?? 0), u.searchParams.get('tag') ?? '');
      res.writeHead(200, { 'Content-Type': type });
      res.end(data);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as any).port;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

const KB = 1024;

function bytes(s: string | null | undefined): number {
  return s ? Buffer.byteLength(s, 'utf8') : 0;
}

/** Bytes the service still holds, measured from what it hands out. Shared strings count once. */
function heldBytes(service: ProxiedRequestService, jobIds: string[]): number {
  const seen = new Set<string>();
  let n = 0;
  const add = (s: string | null | undefined, key: string) => {
    if (!s) return;
    if (seen.has(key + '|' + s.length)) return;
    seen.add(key + '|' + s.length);
    n += bytes(s);
  };
  for (const h of service.getHistory()) {
    add(h.body, `req:${h.id}`);
    add(h.responseBody, `res:${h.id}`);
    add(h.responseBodyBase64, `res:${h.id}`);
  }
  for (const id of jobIds) {
    const j = service.getJob(id);
    if (j?.result) {
      add(j.result.body, `res:job:${id}`);
      add(j.result.bodyBase64, `res:job:${id}`);
    }
  }
  return n;
}

async function waitForJobs(service: ProxiedRequestService, ids: string[]): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (ids.every((id) => {
      const s = service.getJob(id)?.status;
      return s && s !== 'pending' && s !== 'running';
    })) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('jobs did not finish');
}

describe('ProxiedRequestService retained memory', () => {
  let service: ProxiedRequestService;
  const BUDGET = 512 * KB;
  const ENTRY_CAP = 64 * KB;

  beforeEach(() => {
    service = new ProxiedRequestService(createTestDb() as any, {
      maxConcurrency: 1,
      isPrivateHost: async () => false,
      connectLookup: null,
      retainedBodyBudgetBytes: BUDGET,
      historyBodyMaxBytes: ENTRY_CAP,
    });
  });

  afterEach(() => service.stop());

  const send = (path: string, extra: Record<string, unknown> = {}) =>
    service.submitRequest({ url: `http://127.0.0.1:${port}${path}`, proxy: { type: 'direct' }, ...extra } as any, false) as Promise<ProxiedHttpResponse>;
  const sendAsync = (path: string) =>
    service.submitRequest({ url: `http://127.0.0.1:${port}${path}`, proxy: { type: 'direct' } } as any, true) as ProxiedJob;

  it('gives the caller the whole body but keeps a marked prefix in history', async () => {
    const res = await send('/text?n=300000&tag=big', { method: 'POST', body: 'q'.repeat(100 * KB) });
    expect(bytes(res.body)).toBe(300000);
    expect(res.body!.startsWith('big:')).toBe(true);

    const [h] = service.getHistory();
    expect(h.responseBodyTruncated).toBe(true);
    expect(h.responseBodyBytes).toBe(300000);
    expect(bytes(h.responseBody)).toBe(ENTRY_CAP);
    expect(h.responseBody).toBe(res.body!.slice(0, ENTRY_CAP));
    expect(h.bodyTruncated).toBe(true);
    expect(h.bodyBytes).toBe(100 * KB);
    expect(bytes(h.body)).toBe(ENTRY_CAP);
  });

  it('leaves a small body whole and unmarked', async () => {
    const res = await send('/text?n=1000&tag=small');
    const [h] = service.getHistory();
    expect(h.responseBody).toBe(res.body);
    expect(h.responseBodyTruncated).toBe(false);
    expect(h.responseBodyBytes).toBe(1000);
    expect(h.bodyTruncated).toBe(false);
    expect(h.bodyBytes).toBeNull();
  });

  it('cuts a multibyte body by bytes, never through a character', async () => {
    const res = await send('/utf8?n=200000&tag=m');
    expect(bytes(res.body)).toBeGreaterThan(200000 - 3);
    const [h] = service.getHistory();
    expect(h.responseBodyTruncated).toBe(true);
    expect(bytes(h.responseBody)).toBeLessThanOrEqual(ENTRY_CAP);
    expect(bytes(h.responseBody)).toBeGreaterThan(ENTRY_CAP - 3);
    expect(h.responseBody).not.toContain('�');
    expect(res.body!.startsWith(h.responseBody!)).toBe(true);
    expect(h.responseBodyBytes).toBe(bytes(res.body));
  });

  it('keeps a binary body as a base64 prefix and records the full decoded size', async () => {
    const res = await send('/bin?n=200000');
    expect(Buffer.from(res.bodyBase64!, 'base64').length).toBe(200000);
    const [h] = service.getHistory();
    expect(h.responseBodyTruncated).toBe(true);
    expect(h.responseBodyBytes).toBe(200000);
    expect(h.responseBodyBase64!.length).toBeLessThanOrEqual(ENTRY_CAP);
    expect(h.responseBodyBase64!.length % 4).toBe(0);
    expect(res.bodyBase64!.startsWith(h.responseBodyBase64!)).toBe(true);
  });

  it('keeps the retained total under the budget across many large responses, dropping the oldest', async () => {
    const results: ProxiedHttpResponse[] = [];
    for (let i = 0; i < 30; i++) results.push(await send(`/text?n=200000&tag=r${i}`));

    // Every caller got its whole body.
    for (let i = 0; i < 30; i++) {
      expect(bytes(results[i].body)).toBe(200000);
      expect(results[i].body!.startsWith(`r${i}:`)).toBe(true);
    }

    const status = service.getStatus();
    expect(status.retainedBudgetBytes).toBe(BUDGET);
    expect(status.retainedBytes).toBeLessThanOrEqual(BUDGET);
    expect(heldBytes(service, [])).toBeLessThanOrEqual(BUDGET);

    const history = service.getHistory();
    expect(history.length).toBeGreaterThan(0);
    expect(history.length).toBeLessThan(30);
    // Newest first, and the survivors are the most recent ones.
    expect(history[0].url).toContain('tag=r29');
    const kept = history.map((h) => Number(/tag=r(\d+)/.exec(h.url)![1]));
    expect(Math.min(...kept)).toBe(30 - history.length);
    for (const h of history) expect(h.responseBodyTruncated).toBe(true);
  });

  it('counts bytes, not string length', async () => {
    // 3-byte characters: length is a third of the byte size.
    for (let i = 0; i < 20; i++) await send(`/utf8?n=200000&tag=u${i}`);
    expect(service.getStatus().retainedBytes).toBeLessThanOrEqual(BUDGET);
    expect(heldBytes(service, [])).toBeLessThanOrEqual(BUDGET);
    // ENTRY_CAP bytes of '€' is a third as many characters; a length-based count would keep three times as many.
    expect(service.getHistory().length).toBeLessThanOrEqual(Math.ceil(BUDGET / ENTRY_CAP));
  });

  it('keeps async results whole until they are evicted, then answers expired', async () => {
    const jobs: ProxiedJob[] = [];
    for (let i = 0; i < 6; i++) jobs.push(sendAsync(`/text?n=150000&tag=j${i}`));
    const ids = jobs.map((j) => j.id);
    await waitForJobs(service, ids);

    expect(service.getStatus().retainedBytes).toBeLessThanOrEqual(BUDGET);
    expect(heldBytes(service, ids)).toBeLessThanOrEqual(BUDGET);

    const statuses = ids.map((id) => service.getJob(id)!.status);
    // Oldest go first: every expired job is older than every completed one.
    const firstCompleted = statuses.indexOf('completed');
    expect(firstCompleted).toBeGreaterThan(0);
    expect(statuses.slice(0, firstCompleted).every((s) => s === 'expired')).toBe(true);
    expect(statuses.slice(firstCompleted).every((s) => s === 'completed')).toBe(true);

    for (let i = firstCompleted; i < ids.length; i++) {
      const j = service.getJob(ids[i])!;
      expect(bytes(j.result!.body)).toBe(150000);
      expect(j.result!.body!.startsWith(`j${i}:`)).toBe(true);
    }
    const gone = service.getJob(ids[0])!;
    expect(gone.result).toBeNull();
    expect(gone.error).toMatch(/expired/i);
  });

  it('stores and counts a body shared by a job and its history entry once', async () => {
    const job = sendAsync('/text?n=40000&tag=shared');
    await waitForJobs(service, [job.id]);
    const j = service.getJob(job.id)!;
    const [h] = service.getHistory();
    expect(h.responseBodyTruncated).toBe(false);
    // The same string, not a copy.
    expect(h.responseBody).toBe(j.result!.body);
    const retained = service.getStatus().retainedBytes;
    expect(retained).toBeGreaterThanOrEqual(40000);
    expect(retained).toBeLessThan(40000 + 4000);
  });

  it('keeps a failed job\'s reason when the budget drops it', async () => {
    const failed = service.submitRequest({ url: 'http://127.0.0.1:1/nothing', proxy: { type: 'direct' }, timeout: 1000 } as any, true) as ProxiedJob;
    await waitForJobs(service, [failed.id]);
    expect(service.getJob(failed.id)!.status).toBe('failed');
    for (let i = 0; i < 12; i++) await send(`/text?n=200000&tag=f${i}`);
    expect(service.getHistory().some((h) => h.id && h.url.includes('/nothing'))).toBe(false);
    const j = service.getJob(failed.id)!;
    expect(j.status).toBe('failed');
    expect(j.error).not.toMatch(/expired/i);
  });

  it('turns a job past its time limit into an expired answer and frees its bytes', async () => {
    const job = sendAsync('/text?n=150000&tag=old');
    await waitForJobs(service, [job.id]);
    expect(service.getJob(job.id)!.status).toBe('completed');
    const before = service.getStatus().retainedBytes;
    expect(before).toBeGreaterThan(150000);

    service.getJob(job.id)!.createdAt = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    (service as any).cleanupJobs();

    const j = service.getJob(job.id)!;
    expect(j.status).toBe('expired');
    expect(j.result).toBeNull();
    expect(j.error).toMatch(/expired/i);
    // Only the capped history copy is left.
    const after = service.getStatus().retainedBytes;
    expect(after).toBeLessThan(before - 100000);
    expect(heldBytes(service, [job.id])).toBeLessThanOrEqual(after);
    expect(service.getHistory()[0].responseBodyBytes).toBe(150000);

    // The tombstone itself goes after an hour; then the id is unknown.
    j.createdAt = new Date(Date.now() - 61 * 60 * 1000).toISOString();
    (service as any).cleanupJobs();
    expect(service.getJob(job.id)).toBeNull();
  });

  it('refuses a compressed body that inflates past the response cap', async () => {
    // Reduce the outcome to a short string so a 64 MB result is never formatted by the test runner.
    const outcome = await send('/bomb').then((r) => `resolved with ${bytes(r.body)} bytes`, (e: Error) => e.message);
    expect(outcome).toMatch(/too large/i);
    const [h] = service.getHistory();
    expect(h.status).toBe('failed');
  }, 20000);
});

describe('ProxiedRequestService retained memory defaults', () => {
  it('uses a total budget that holds one maximum binary response', async () => {
    const mod = await import('./proxied-request-service');
    // 50 MB of binary is about 67 MB of base64.
    expect(mod.RETAINED_BODY_BUDGET_BYTES).toBeGreaterThanOrEqual(Math.ceil((50 * 1024 * 1024 * 4) / 3) + 1024 * 1024);
    expect(mod.HISTORY_BODY_MAX_BYTES).toBe(1024 * 1024);
    const s = new ProxiedRequestService(createTestDb() as any);
    expect(s.getStatus().retainedBudgetBytes).toBe(mod.RETAINED_BODY_BUDGET_BYTES);
  });
});
