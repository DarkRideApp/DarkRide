import { describe, it, expect, vi, beforeEach } from 'vitest';

// A scripted DNS: each lookup takes the next answer, as a rebinding server would give them.
const answers: Array<Array<{ address: string; family: number }>> = [];
vi.mock('dns', async (orig) => ({
  ...(await orig<typeof import('dns')>()),
  lookup: (_host: string, _opts: unknown, cb: (e: Error | null, a: unknown) => void) => cb(null, answers.shift() ?? []),
}));

const { guardedLookup, isPrivateHost, PRIVATE_ADDRESS_ERROR } = await import('./private-host');

function run(options: object): Promise<{ err: any; address?: unknown; family?: number }> {
  return new Promise((resolve) =>
    guardedLookup('rebind.example', options as any, (err: any, address?: any, family?: number) => resolve({ err, address, family })),
  );
}

const PUBLIC = { address: '93.184.216.34', family: 4 };

beforeEach(() => { answers.length = 0; });

describe('guardedLookup', () => {
  it('refuses the private answer a rebinding name gives after a public one', async () => {
    answers.push([PUBLIC], [{ address: '127.0.0.1', family: 4 }]);
    expect(await isPrivateHost('rebind.example')).toBe(false); // the early check is fooled
    const { err } = await run({});
    expect(err?.message).toBe(PRIVATE_ADDRESS_ERROR);
    expect(err?.code).toBe('EPRIVATEADDR');
  });

  it('refuses when any of several answers is private', async () => {
    answers.push([PUBLIC, { address: '::1', family: 6 }]);
    expect((await run({ all: true })).err?.code).toBe('EPRIVATEADDR');
  });

  it('refuses an empty answer', async () => {
    answers.push([]);
    expect((await run({})).err?.code).toBe('EPRIVATEADDR');
  });

  it('returns the checked public address, in either callback form', async () => {
    answers.push([PUBLIC]);
    expect(await run({})).toEqual({ err: null, address: '93.184.216.34', family: 4 });
    answers.push([PUBLIC, { address: '2606:4700::1111', family: 6 }]);
    const all = await run({ all: true });
    expect(all.err).toBeNull();
    expect(all.address).toEqual([PUBLIC, { address: '2606:4700::1111', family: 6 }]);
  });
});

describe('isPrivateHost', () => {
  it('checks every address a name resolves to, not only the first', async () => {
    answers.push([PUBLIC, { address: '10.0.0.7', family: 4 }]);
    expect(await isPrivateHost('mixed.example')).toBe(true);
  });
});
