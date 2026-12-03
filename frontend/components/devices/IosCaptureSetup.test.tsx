import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { WebSocketContext } from '@darkrideapp/plugin-sdk/react';
import { IosCaptureSetup, tunnelUp, type IosCaptureStatus } from './IosCaptureSetup';

const status = (over: Partial<IosCaptureStatus> = {}): IosCaptureStatus => ({
  enabled: false, port: null, endpoint: null, currentEndpoint: '192.168.1.10:51821', endpointChanged: false,
  pushedAt: null, connectedAt: null, profileInstalled: false, wireguardAppInstalled: false, passthroughRunning: false,
  capturing: false, lastTrafficAt: null, certificateName: 'mitmproxy', checkedAt: null, ...over,
});

function renderWith(responses: Record<string, any>) {
  const sendRestApi = vi.fn(async (method: string, url: string) => {
    const key = `${method} ${url.replace(/^\/v1\/device\/ios-capture\/[^/?]+/, '').replace(/\?refresh=1$/, '')}`;
    const data = typeof responses[key] === 'function' ? responses[key]() : responses[key];
    return { type: 'restapi', id: '1', status: 200, body: data instanceof Error ? { success: false, error: data.message } : { success: true, data } };
  });
  const ws = { connected: true, serverReady: true, startupMessage: '', sendMessage: vi.fn(), sendRestApi, subscribe: vi.fn(() => () => {}) } as any;
  render(<WebSocketContext.Provider value={ws}><IosCaptureSetup deviceId="IPHONE1" /></WebSocketContext.Provider>);
  return sendRestApi;
}

const stepState = (n: number) => screen.getByTestId(`ios-capture-step-${n}`).getAttribute('data-state');

describe('IosCaptureSetup', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('shows a fresh phone with every step to do', async () => {
    renderWith({ 'GET ': status() });
    await waitFor(() => expect(screen.getByTestId('ios-capture-step-1')).toBeInTheDocument());
    expect([1, 2, 3, 4, 5, 6].map(stepState)).toEqual(['todo', 'todo', 'todo', 'todo', 'todo', 'todo']);
    expect(screen.queryByTestId('ios-capture-download')).not.toBeInTheDocument();
  });

  it('sends the profile and says what to tap next', async () => {
    let current = status({ wireguardAppInstalled: true });
    const send = renderWith({
      'GET ': () => current,
      'POST /enable': () => { current = status({ wireguardAppInstalled: true, enabled: true, port: 51821, endpoint: '192.168.1.10:51821' }); return { port: 51821, endpoint: '192.168.1.10:51821' }; },
    });
    await waitFor(() => expect(stepState(1)).toBe('done'));
    fireEvent.click(screen.getByTestId('ios-capture-send'));
    await waitFor(() => expect(screen.getByTestId('ios-capture-notice')).toHaveTextContent('Profile Downloaded → Install'));
    expect(send).toHaveBeenCalledWith('POST', '/v1/device/ios-capture/IPHONE1/enable', undefined);
    await waitFor(() => expect(stepState(2)).toBe('done'));
    expect(screen.getByTestId('ios-capture-send')).toHaveTextContent('Send again');
    expect(screen.getByTestId('ios-capture-download')).toHaveAttribute('href', '/v1/device/ios-capture/IPHONE1/profile');
  });

  it('marks the tunnel connected when the phone carried traffic recently, and certificate trust as unknowable', async () => {
    renderWith({ 'GET ': status({ enabled: true, port: 51821, endpoint: 'h:51821', profileInstalled: true, wireguardAppInstalled: true, lastTrafficAt: new Date().toISOString(), passthroughRunning: true }) });
    await waitFor(() => expect(stepState(6)).toBe('done'));
    expect(stepState(3)).toBe('done');
    expect(stepState(4)).toBe('unknown');
    expect(screen.getByTestId('ios-capture-step-6')).toHaveTextContent('passing through, not recorded');
  });

  it('opens the right app on the phone for each step', async () => {
    const send = renderWith({ 'GET ': status(), 'POST /open': { bundleId: 'x' } });
    await waitFor(() => screen.getByTestId('ios-capture-open-appstore'));
    fireEvent.click(screen.getByTestId('ios-capture-open-appstore'));
    await waitFor(() => expect(send).toHaveBeenCalledWith('POST', '/v1/device/ios-capture/IPHONE1/open', { app: 'appstore' }));
    fireEvent.click(screen.getByTestId('ios-capture-open-wireguard'));
    await waitFor(() => expect(send).toHaveBeenCalledWith('POST', '/v1/device/ios-capture/IPHONE1/open', { app: 'wireguard' }));
  });

  it('warns when the machine moved since the push', async () => {
    renderWith({ 'GET ': status({ enabled: true, endpoint: '192.168.1.10:51821', currentEndpoint: '192.168.1.99:51821', endpointChanged: true }) });
    await waitFor(() => expect(screen.getByTestId('ios-capture-endpoint-changed')).toHaveTextContent('192.168.1.99:51821'));
  });

  it('shows a failed push', async () => {
    renderWith({ 'GET ': status(), 'POST /enable': new Error('The mitmproxy certificate does not exist yet') });
    await waitFor(() => screen.getByTestId('ios-capture-send'));
    fireEvent.click(screen.getByTestId('ios-capture-send'));
    await waitFor(() => expect(screen.getByTestId('ios-capture-error')).toHaveTextContent('certificate does not exist yet'));
  });

  it('keeps the tunnel when the profile cannot be removed, and offers to stop it anyway', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const send = renderWith({
      'GET ': status({ enabled: true, endpoint: 'h:1' }),
      'POST /disable': () => ({ disabled: false, profileRemoved: false, detail: 'not allowed' }),
    });
    await waitFor(() => screen.getByTestId('ios-capture-disable'));
    fireEvent.click(screen.getByTestId('ios-capture-disable'));
    await waitFor(() => expect(screen.getByTestId('ios-capture-notice')).toHaveTextContent('VPN & Device Management'));
    fireEvent.click(screen.getByTestId('ios-capture-disable-force'));
    await waitFor(() => expect(send).toHaveBeenCalledWith('POST', '/v1/device/ios-capture/IPHONE1/disable', { force: true }));
  });

  it('names the certificate as the phone lists it', async () => {
    renderWith({ 'GET ': status({ enabled: true, profileInstalled: true }) });
    await waitFor(() => expect(screen.getByTestId('ios-capture-step-4')).toHaveTextContent('turn on mitmproxy'));
  });

  it('asks the phone on open and after an action, and polls cheaply in between', async () => {
    const send = renderWith({ 'GET ': status(), 'POST /open': { bundleId: 'x' } });
    await waitFor(() => expect(send).toHaveBeenCalledWith('GET', '/v1/device/ios-capture/IPHONE1?refresh=1'));
    fireEvent.click(screen.getByTestId('ios-capture-open-settings'));
    await waitFor(() => expect(send.mock.calls.filter((c) => c[1].endsWith('?refresh=1'))).toHaveLength(2));
  });

  it('keeps the QR code route as a fallback', async () => {
    renderWith({ 'GET ': status(), 'GET /v1/device/wg-qr/IPHONE1': { qrCode: 'AAAA' } });
    await waitFor(() => screen.getByTestId('ios-capture-qr-toggle'));
    fireEvent.click(screen.getByTestId('ios-capture-qr-toggle'));
    expect(screen.getByTestId('wireguard-setup')).toBeInTheDocument();
  });
  // Review: step 5 is one-time but un-ticked when the phone went quiet; a QR-code capture ticked 5 and 6 on a phone not set up.
  it('keeps "Open WireGuard once" done after traffic goes quiet, and ignores traffic before setup', async () => {
    renderWith({ 'GET ': status({ enabled: true, port: 51821, endpoint: 'h:51821', profileInstalled: true, connectedAt: '2026-12-01T10:00:00Z', lastTrafficAt: '2026-12-01T10:00:00Z' }) });
    await waitFor(() => expect(stepState(5)).toBe('done'));
    expect(stepState(6)).toBe('todo');
  });

  it('does not tick the tunnel for a phone that is not set up', async () => {
    renderWith({ 'GET ': status({ lastTrafficAt: new Date().toISOString() }) });
    await waitFor(() => screen.getByTestId('ios-capture-step-6'));
    expect(stepState(5)).toBe('todo');
    expect(stepState(6)).toBe('todo');
  });

  // Review: the QR tunnel points at the shared port, which a set-up phone's captures no longer use.
  it('hides the QR code route once always-on capture is set up', async () => {
    renderWith({ 'GET ': status({ enabled: true, port: 51821, endpoint: 'h:51821' }) });
    await waitFor(() => screen.getByTestId('ios-capture-qr-off'));
    expect(screen.queryByTestId('ios-capture-qr-toggle')).toBeNull();
  });

  // Review: a slow phone check made every 5 s poll start another request.
  it('skips a poll while the previous request is still waiting', async () => {
    vi.useFakeTimers();
    try {
      const send = vi.fn(() => new Promise(() => {})); // the server never answers
      const ws = { connected: true, serverReady: true, startupMessage: '', sendMessage: vi.fn(), sendRestApi: send, subscribe: vi.fn(() => () => {}) } as any;
      render(<WebSocketContext.Provider value={ws}><IosCaptureSetup deviceId="IPHONE1" /></WebSocketContext.Provider>);
      await vi.advanceTimersByTimeAsync(16_000);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('tunnelUp', () => {
  it('needs traffic within the last few minutes', () => {
    const now = Date.parse('2026-12-02T12:00:00Z');
    expect(tunnelUp(status({ lastTrafficAt: '2026-12-02T11:59:00Z' }), now)).toBe(true);
    expect(tunnelUp(status({ lastTrafficAt: '2026-12-02T11:50:00Z' }), now)).toBe(false);
    expect(tunnelUp(status(), now)).toBe(false);
  });
});
