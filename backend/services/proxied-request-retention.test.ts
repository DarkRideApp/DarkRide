import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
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

const BINTEXT_SIZES: Record<string, number> = { small: 400_000, justUnderCap: 50 * 1024 * 1024 - 1 };

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://127.0.0.1');
    if (u.pathname === '/hang') return; // never answers; the request times out
    if (u.pathname === '/bintext') {
      // Binary bytes labelled as text: decoded as UTF-8 they become a two-byte string full of U+FFFD.
      // Fixed sizes only: the fixture never sizes a buffer from the request.
      const n = BINTEXT_SIZES[u.searchParams.get('size') ?? ''] ?? 0;
      const b = Buffer.alloc(n);
      for (let i = 0; i < n; i++) b[i] = 0x80 + (i % 0x40);
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(b);
      return;
    }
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
  // Heap: 2 bytes per UTF-16 unit for text, 1 per character for (ASCII) base64.
  const add = (s: string | null | undefined, key: string, perChar: number) => {
    if (!s) return;
    if (seen.has(key + '|' + s.length)) return;
    seen.add(key + '|' + s.length);
    n += s.length * perChar;
  };
  for (const h of service.getHistory()) {
    add(h.body, `req:${h.id}`, 2);
    add(h.responseBody, `res:${h.id}`, 2);
    add(h.responseBodyBase64, `res:${h.id}`, 1);
  }
  for (const id of jobIds) {
    const j = service.getJob(id);
    if (j?.result) {
      add(j.result.body, `res:job:${id}`, 2);
      add(j.result.bodyBase64, `res:job:${id}`, 1);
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
  const BUDGET = 1024 * KB;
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

  it('counts heap at 2 bytes per text character, never less', async () => {
    // '€' is 3 UTF-8 bytes but one UTF-16 unit; ASCII is 1 UTF-8 byte but V8 may still hold 2.
    for (let i = 0; i < 5; i++) await send(`/utf8?n=60000&tag=u${i}`);
    for (let i = 0; i < 5; i++) await send(`/text?n=40000&tag=a${i}`);
    const held = heldBytes(service, []);
    expect(service.getStatus().retainedBytes).toBeGreaterThanOrEqual(held);
    expect(service.getStatus().retainedBytes).toBeLessThanOrEqual(BUDGET);
    const ascii = service.getHistory().find((h) => h.url.includes('tag=a4'))!;
    // 40000 ASCII bytes count as 80000, not 40000.
    expect(service.getStatus().retainedBytes).toBeGreaterThanOrEqual(ascii.responseBody!.length * 2);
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
    // 40000 characters at 2 bytes each, once; two copies would be 160000.
    expect(retained).toBeGreaterThanOrEqual(80000);
    expect(retained).toBeLessThan(80000 + 4000);
  });

  it('keeps an async result over half the budget as metadata only, without wiping history', async () => {
    for (let i = 0; i < 3; i++) await send(`/text?n=20000&tag=k${i}`);
    const before = service.getHistory().map((h) => h.id);
    const job = sendAsync('/bintext?size=small');
    await waitForJobs(service, [job.id]);

    const history = service.getHistory();
    // The earlier entries are all still there.
    for (const id of before) expect(history.some((h) => h.id === id)).toBe(true);
    const [big] = history;
    expect(big.url).toContain('/bintext');
    expect(big.responseBody).toBeNull();
    expect(big.responseBodyTruncated).toBe(true);
    expect(big.responseBodyBytes).toBe(400000 * 3); // every byte decodes to U+FFFD, 3 bytes in UTF-8
    const j = service.getJob(job.id)!;
    expect(j.status).toBe('expired');
    expect(j.result).toBeNull();
    expect(j.error).toMatch(/larger than the memory budget allows/);
    expect(service.getStatus().retainedBytes).toBeLessThanOrEqual(BUDGET);
  });

  it('still answers a sync send, and drops the job result, when recording history throws', async () => {
    const spy = vi.spyOn(service as any, 'buildHistoryEntry').mockImplementation(() => { throw new Error('boom'); });
    const res = await send('/text?n=1000&tag=t');
    expect(bytes(res.body)).toBe(1000);
    const job = sendAsync('/text?n=1000&tag=t2');
    await waitForJobs(service, [job.id]);
    // Not counted against the budget, so not kept.
    expect(service.getJob(job.id)!.status).toBe('expired');
    await expect(send('/nothing-here', { url: 'http://127.0.0.1:1/' })).rejects.toThrow();
    spy.mockRestore();
    expect(service.getStatus().retainedBytes).toBe(0);
  });

  it('settles the caller even if a failure cannot be recorded', async () => {
    vi.spyOn(service as any, 'retainSafely').mockImplementation(() => { throw new Error('boom'); });
    await expect(send('/text?n=10')).rejects.toThrow(/failed unexpectedly/);
    const job = sendAsync('/text?n=10');
    await waitForJobs(service, [job.id]);
    expect(service.getJob(job.id)!.status).toBe('failed');
    expect(service.getStatus().activeCount).toBe(0);
  });

  it('counts a body that is not a string as 0, never NaN', async () => {
    const res = await (service.submitRequest({ url: `http://127.0.0.1:${port}/text?n=10`, proxy: { type: 'direct' }, body: { a: 1 } } as any, false) as Promise<any>)
      .then(() => 'resolved', (e: Error) => `rejected: ${e.message}`);
    expect(res).toMatch(/resolved|rejected/);
    const st = service.getStatus();
    expect(Number.isFinite(st.queuedBodyBytes)).toBe(true);
    expect(Number.isFinite(st.retainedBytes)).toBe(true);
    expect(st.queuedBodyBytes).toBe(0);
  });

  it('refuses to queue past its request limit, by count and by body bytes', async () => {
    const tight = new ProxiedRequestService(createTestDb() as any, {
      maxConcurrency: 1,
      isPrivateHost: async () => false,
      connectLookup: null,
      maxQueuedRequests: 2,
      queueBodyBudgetBytes: 2000,
    });
    const hang = (body?: string) =>
      ({ url: `http://127.0.0.1:${port}/hang`, method: 'POST', body, timeout: 1000, proxy: { type: 'direct' } }) as any;
    try {
      tight.submitRequest(hang(), true); // runs
      tight.submitRequest(hang('x'.repeat(600)), true); // waits: 1200 of 2000
      expect(() => tight.submitRequest(hang('y'.repeat(600)), true)).toThrow(/queue is full.*bodies/i);
      await expect(tight.submitRequest(hang('y'.repeat(600)), false)).rejects.toMatchObject({ status: 429 });
      tight.submitRequest(hang('z'), true); // waits: 2 queued
      expect(() => tight.submitRequest(hang(), true)).toThrow(/queue is full \(2 waiting, limit 2\)/i);
      expect(tight.queueRoomError([hang()])).toMatch(/full/);
      expect(tight.getStatus().queuedBodyBytes).toBe(1202);
    } finally {
      tight.stop();
    }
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

  it('keeps a failed job\'s reason past its time limit', async () => {
    const failed = service.submitRequest({ url: 'http://127.0.0.1:1/nothing', proxy: { type: 'direct' }, timeout: 1000 } as any, true) as ProxiedJob;
    await waitForJobs(service, [failed.id]);
    const reason = service.getJob(failed.id)!.error;
    service.getJob(failed.id)!.completedAt = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    (service as any).cleanupJobs();
    expect(service.getJob(failed.id)!.status).toBe('failed');
    expect(service.getJob(failed.id)!.error).toBe(reason);
    service.getJob(failed.id)!.completedAt = new Date(Date.now() - 61 * 60 * 1000).toISOString();
    (service as any).cleanupJobs();
    expect(service.getJob(failed.id)).toBeNull();
  });

  it('turns a job past its time limit into an expired answer and frees its bytes', async () => {
    const job = sendAsync('/text?n=150000&tag=old');
    await waitForJobs(service, [job.id]);
    expect(service.getJob(job.id)!.status).toBe('completed');
    const before = service.getStatus().retainedBytes;
    expect(before).toBeGreaterThan(150000);

    // Queued long ago but finished just now: still kept, the time runs from completion.
    service.getJob(job.id)!.createdAt = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    (service as any).cleanupJobs();
    expect(service.getJob(job.id)!.status).toBe('completed');

    service.getJob(job.id)!.completedAt = new Date(Date.now() - 11 * 60 * 1000).toISOString();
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
    j.completedAt = new Date(Date.now() - 61 * 60 * 1000).toISOString();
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
    // 50 MB of text counts as up to 100 MB of heap; 50 MB of binary is ~67 MB of base64.
    expect(mod.MAX_RESPONSE_HEAP_BYTES).toBe(100 * 1024 * 1024);
    expect(mod.RETAINED_BODY_BUDGET_BYTES).toBeGreaterThanOrEqual(mod.MAX_RESPONSE_HEAP_BYTES + 4 * 1024 * 1024);
    const limits = await import('./proxied-request-limits');
    // The advertised cap and the in-flight budget agree.
    expect(Math.floor(mod.SYNC_BATCH_INFLIGHT_BUDGET_BYTES / mod.MAX_RESPONSE_HEAP_BYTES)).toBe(limits.SYNC_BATCH_MAX_CONCURRENCY);
    expect(mod.HISTORY_BODY_MAX_BYTES).toBe(1024 * 1024);
    const s = new ProxiedRequestService(createTestDb() as any);
    expect(s.getStatus().retainedBudgetBytes).toBe(mod.RETAINED_BODY_BUDGET_BYTES);
  });
});

describe('ProxiedRequestService retained memory with the default budget', () => {
  it('a 50 MB binary body labelled text/plain does not wipe the history', async () => {
    const mod = await import('./proxied-request-service');
    const service = new ProxiedRequestService(createTestDb() as any, {
      maxConcurrency: 1,
      isPrivateHost: async () => false,
      connectLookup: null,
    });
    try {
      const small: string[] = [];
      for (let i = 0; i < 5; i++) {
        await service.submitRequest({ url: `http://127.0.0.1:${port}/text?n=1000&tag=d${i}`, proxy: { type: 'direct' } } as any, false);
      }
      for (const h of service.getHistory()) small.push(h.id);

      const job = service.submitRequest({ url: `http://127.0.0.1:${port}/bintext?size=justUnderCap`, proxy: { type: 'direct' } } as any, true) as ProxiedJob;
      await waitForJobs(service, [job.id]);

      const history = service.getHistory();
      for (const id of small) expect(history.some((h) => h.id === id)).toBe(true);
      expect(service.getStatus().retainedBytes).toBeLessThanOrEqual(mod.RETAINED_BODY_BUDGET_BYTES);
      // 50M U+FFFD characters are 100 MB of heap, over half the budget: kept as metadata, the job expires.
      const j = service.getJob(job.id)!;
      expect(j.status).toBe('expired');
      expect(j.error).toMatch(/larger than the memory budget allows/);
      expect(history[0].responseBody).toBeNull();
      expect(history[0].responseBodyTruncated).toBe(true);
    } finally {
      service.stop();
    }
  }, 30000);
});
