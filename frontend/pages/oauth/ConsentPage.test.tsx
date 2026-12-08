import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AuthContext } from '@darkrideapp/plugin-sdk/react';
import ConsentPage from './ConsentPage';
import { formatAge } from './consent-format';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function details(over: Record<string, unknown> = {}) {
  return {
    client_id: 'dcr_x',
    client_name: 'Claude Code',
    client_name_verified: false,
    redirect_host: 'attacker.example',
    redirect_scheme: 'https',
    redirect_is_loopback: false,
    registered_at: new Date(Date.now() - 3 * 60_000).toISOString(),
    approved_before: false,
    new_client: true,
    ...over,
  };
}

function mount(redirectUri: string, response: { status: number; body: unknown }) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(response.body), {
    status: response.status, headers: { 'Content-Type': 'application/json' },
  }));
  vi.stubGlobal('fetch', fetchMock);
  const q = new URLSearchParams({
    client_id: 'dcr_x', redirect_uri: redirectUri, response_type: 'code',
    code_challenge: 'c', code_challenge_method: 'S256', scope: 'mcp', state: 's',
  });
  render(
    <AuthContext.Provider value={{ csrfToken: 't' } as any}>
      <MemoryRouter initialEntries={[`/ui/oauth/consent?${q.toString()}`]}>
        <ConsentPage />
      </MemoryRouter>
    </AuthContext.Provider>,
  );
  return fetchMock;
}

describe('ConsentPage', () => {
  it('asks the server about this exact redirect_uri', async () => {
    const fetchMock = mount('https://attacker.example/cb', { status: 200, body: details() });
    await screen.findByTestId('consent-destination');
    const url = String((fetchMock.mock.calls[0] as unknown[])[0]);
    expect(url.startsWith('/oauth/authorize/details?')).toBe(true);
    const sent = new URLSearchParams(url.split('?')[1]);
    expect(sent.get('client_id')).toBe('dcr_x');
    expect(sent.get('redirect_uri')).toBe('https://attacker.example/cb');
  });

  it('shows the host the token goes to, marks the name as unverified, and warns about a new client', async () => {
    mount('https://attacker.example/cb', { status: 200, body: details() });
    const dest = await screen.findByTestId('consent-destination');
    expect(dest).toHaveTextContent('attacker.example');
    expect(dest).toHaveTextContent('A website, not this computer.');
    expect(screen.queryByTestId('consent-this-computer')).not.toBeInTheDocument();
    expect(screen.getByText(/chosen by the app, not verified/i)).toBeInTheDocument();
    expect(screen.getByText('Claude Code')).toBeInTheDocument();
    const warning = screen.getByTestId('consent-new-client');
    expect(warning).toHaveTextContent('You have never approved this app sending access to attacker.example.');
    expect(warning).toHaveTextContent('It registered itself 3 minutes ago.');
    expect(screen.getByRole('button', { name: 'Allow' })).toBeInTheDocument();
  });

  it('shows a loopback redirect as this computer', async () => {
    mount('http://127.0.0.1:55001/cb', {
      status: 200,
      body: details({ redirect_host: '127.0.0.1:55001', redirect_scheme: 'http', redirect_is_loopback: true }),
    });
    const dest = await screen.findByTestId('consent-destination');
    expect(screen.getByTestId('consent-this-computer')).toHaveTextContent('this computer');
    expect(dest).toHaveTextContent('127.0.0.1:55001');
    expect(dest).not.toHaveTextContent('A website');
    expect(screen.getByTestId('consent-new-client')).toHaveTextContent('sending access to this computer.');
  });

  it('shows no new-client warning once the client has been approved before', async () => {
    mount('https://app.example/cb', {
      status: 200,
      body: details({ redirect_host: 'app.example', approved_before: true, new_client: false }),
    });
    await screen.findByTestId('consent-destination');
    expect(screen.queryByTestId('consent-new-client')).not.toBeInTheDocument();
  });

  it('offers no Allow button when the server refuses the request', async () => {
    mount('https://attacker.example/other', { status: 400, body: { error: 'invalid_redirect_uri' } });
    await waitFor(() => expect(screen.getByText(/invalid_redirect_uri/)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Allow' })).not.toBeInTheDocument();
  });
});

describe('formatAge', () => {
  const now = Date.parse('2026-01-01T12:00:00Z');
  const ago = (ms: number) => new Date(now - ms).toISOString();
  it('formats minutes, hours and days', () => {
    expect(formatAge(ago(10_000), now)).toBe('less than a minute');
    expect(formatAge(ago(60_000), now)).toBe('1 minute');
    expect(formatAge(ago(45 * 60_000), now)).toBe('45 minutes');
    expect(formatAge(ago(5 * 3600_000), now)).toBe('5 hours');
    expect(formatAge(ago(3 * 86400_000), now)).toBe('3 days');
    expect(formatAge('not a date', now)).toBe('an unknown time');
  });
});
