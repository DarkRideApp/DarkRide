import { describe, it, expect } from 'vitest';
import { maskStoredLogs, redactExecutionLog, redactLogEntry, redactingLog, withMaskedLogs } from './execution-log-masking';

const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJsb2cifQ.c2lnbmF0dXJlLXZhbHVl';
const entry = (method: string, params: unknown, result?: unknown) => ({ timestamp: 't', method, params, result, durationMs: 1 });

describe('redactLogEntry', () => {
  it('masks a credential, keeping the user name and field names', () => {
    const real = { username: 'alice', password: 's3cret', customFields: { pin: '1234' } };
    const out = redactLogEntry(entry('getCredentials', { appId: 'com.example' }, real));
    expect(out.result).toEqual({ username: 'alice', password: '********', customFields: { pin: '********' } });
    // The script's own object is untouched.
    expect(real.password).toBe('s3cret');
  });

  it('keeps only the length of typed text', () => {
    const out = redactLogEntry(entry('setText', { selector: { resourceId: 'pw' }, text: 'hunter2' }));
    expect(out.params).toEqual({ selector: { resourceId: 'pw' }, text: '********', textLength: 7 });
    expect(redactLogEntry(out)).toEqual(out);
  });

  it('masks script and device HTTP auth, secret query values and secret body fields', () => {
    for (const method of ['http.post', 'httpPost', 'httpGet']) {
      const out = redactLogEntry(entry(method, {
        url: `https://api.example/x?access_token=${TOKEN}&page=2`,
        headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/json' },
        body: { password: 'hunter2', user: 'alice' },
      }, { status: 200, headers: { 'set-cookie': 'sid=abc' }, body: JSON.stringify({ access_token: TOKEN }) }));
      const text = JSON.stringify(out);
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain('hunter2');
      expect(text).toContain('page=2');
      expect(text).toContain('alice');
    }
  });

  it('masks secrets in documents and any other result', () => {
    const out = redactLogEntry(entry('getDoc', { docId: 'auth' }, { accessToken: TOKEN, refresh_token: 'r', user: 'alice' }));
    expect(out.result).toEqual({ accessToken: '********', refresh_token: '********', user: 'alice' });
  });

  it('masks name=value secrets and tokens inside console text', () => {
    const out = redactLogEntry(entry('console.log', { message: `signed in password=hunter2 token=${TOKEN} ok` }));
    expect((out.params as any).message).not.toContain('hunter2');
    expect((out.params as any).message).not.toContain(TOKEN);
    expect((out.params as any).message).toContain('signed in');
  });
});

describe('redactingLog', () => {
  it('masks every entry pushed onto it, from any writer', () => {
    const log = redactingLog<any>();
    log.push(entry('putDoc', { docId: 'auth' }, { accessToken: TOKEN }), entry('getCredentials', {}, { username: 'a', password: 'p' }));
    expect(JSON.stringify(log)).not.toContain(TOKEN);
    expect(log[1].result.password).toBe('********');
    expect(Array.isArray(log)).toBe(true);
    expect(JSON.stringify(log)).toMatch(/^\[/);
  });
});

describe('stored logs', () => {
  it('masks a log written before masking existed', () => {
    const old = JSON.stringify([entry('getCredentials', {}, { username: 'a', password: 's3cret', customFields: null })]);
    expect(maskStoredLogs(old)).not.toContain('s3cret');
    expect(withMaskedLogs({ id: 1, logs: old }).logs).not.toContain('s3cret');
    expect(redactExecutionLog(JSON.parse(old))[0].result.password).toBe('********');
  });

  it('keeps a compile error readable and passes null through', () => {
    expect(maskStoredLogs('Compilation errors: x is not defined')).toBe('Compilation errors: x is not defined');
    expect(maskStoredLogs(null)).toBeNull();
  });
});
