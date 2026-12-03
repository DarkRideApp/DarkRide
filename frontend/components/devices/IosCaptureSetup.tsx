import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useWebSocket } from '@darkrideapp/plugin-sdk/react';
import { WireGuardSetup } from './WireGuardSetup';

/** What GET /v1/device/ios-capture/:id returns (backend/services/ios/ios-capture-tunnel.ts). */
export interface IosCaptureStatus {
  enabled: boolean;
  port: number | null;
  endpoint: string | null;
  currentEndpoint: string;
  endpointChanged: boolean;
  pushedAt: string | null;
  connectedAt: string | null;
  profileInstalled: boolean | null;
  wireguardAppInstalled: boolean | null;
  passthroughRunning: boolean;
  capturing: boolean;
  lastTrafficAt: string | null;
  certificateName: string | null;
  checkedAt: string | null;
}

type StepState = 'done' | 'todo' | 'unknown';

/** Traffic this recent counts as the tunnel being up (keepalive is every 25 s; connections come and go). */
const TRAFFIC_FRESH_MS = 3 * 60_000;
const POLL_MS = 5_000;

export function tunnelUp(status: IosCaptureStatus, now = Date.now()): boolean {
  return !!status.lastTrafficAt && now - Date.parse(status.lastTrafficAt) < TRAFFIC_FRESH_MS;
}

const asState = (v: boolean | null): StepState => (v === null ? 'unknown' : v ? 'done' : 'todo');

const ICON: Record<StepState, string> = { done: '✓', todo: '○', unknown: '?' };
const COLOUR: Record<StepState, string> = {
  done: 'var(--color-success, #22c55e)',
  todo: 'var(--text-muted)',
  unknown: 'var(--color-warning, #f59e0b)',
};

function Step({ n, title, state, children, action }: {
  n: number;
  title: string;
  state: StepState;
  children?: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <li data-testid={`ios-capture-step-${n}`} data-state={state} style={{ display: 'flex', gap: 10, marginBottom: 10 }}>
      <span aria-label={state} style={{ color: COLOUR[state], fontWeight: 700, width: 16, textAlign: 'center' }}>{ICON[state]}</span>
      <div style={{ flex: 1 }}>
        <div style={{ fontWeight: 600 }}>{n}. {title}</div>
        {children && <div style={{ color: 'var(--text-muted)', marginTop: 2 }}>{children}</div>}
      </div>
      {action && <div>{action}</div>}
    </li>
  );
}

/**
 * One-time setup for always-on HTTPS capture on an iPhone, done from the
 * browser: DarkRide sends the profile over USB, and the taps the phone needs
 * (Install, trusting the certificate) are made in the live view. After that
 * every capture starts with nothing to do on the phone.
 */
export function IosCaptureSetup({ deviceId }: { deviceId: string }) {
  const ws = useWebSocket();
  const [status, setStatus] = useState<IosCaptureStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showQr, setShowQr] = useState(false);
  /** The profile could not be removed, so the tunnel is still up: offer to stop it anyway. */
  const [offerForce, setOfferForce] = useState(false);
  const base = `/v1/device/ios-capture/${encodeURIComponent(deviceId)}`;
  /** A poll still waiting on the server: the next one is skipped, so a slow phone never stacks requests. */
  const inFlight = useRef(false);

  /** `ask`: have the server ask the phone now (two go-ios commands); polls reuse its answer from the last minute. */
  const refresh = useCallback(async (ask = false) => {
    if (inFlight.current && !ask) return;
    inFlight.current = true;
    try {
      const res = await ws.sendRestApi('GET', ask ? `${base}?refresh=1` : base);
      if (res.body?.success) {
        setStatus(res.body.data);
        setError(null);
      } else {
        setError(res.body?.error ?? 'Could not read the capture setup');
      }
    } catch (err: any) {
      setError(err?.message ?? 'Could not read the capture setup');
    } finally {
      inFlight.current = false;
    }
  }, [ws, base]);

  useEffect(() => {
    if (!ws.connected) return;
    void refresh(true);
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [ws.connected, refresh]);

  const call = async (method: 'POST', path: string, body?: unknown, done?: (data: any) => string | null) => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await ws.sendRestApi(method, `${base}${path}`, body);
      if (!res.body?.success) throw new Error(res.body?.error ?? 'Request failed');
      setNotice(done?.(res.body.data) ?? null);
      setError(null);
      await refresh(true);
    } catch (err: any) {
      setError(err?.message ?? 'Request failed');
    } finally {
      setBusy(false);
    }
  };

  const open = (app: 'settings' | 'appstore' | 'wireguard') => call('POST', '/open', { app });
  const button = (label: string, onClick: () => void, testId: string) => (
    <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={onClick} data-testid={testId}>{label}</button>
  );

  const up = status ? status.enabled && tunnelUp(status) : false;

  return (
    <div className="card" data-testid="ios-capture-setup">
      <h3 style={{ marginBottom: 8, fontSize: 15 }}>HTTPS capture setup (iPhone)</h3>
      <p style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 12 }}>
        One-time setup. DarkRide sends the settings over USB; tap through the steps on the phone in the live view.
        Afterwards every capture starts with nothing to do on the phone. Without WebDriverAgent, type a passcode
        or a search by tapping the phone&apos;s on-screen keyboard.
      </p>

      {error && <div style={{ color: 'var(--color-danger, #ef4444)', fontSize: 13, marginBottom: 8 }} data-testid="ios-capture-error">{error}</div>}
      {notice && <div style={{ fontSize: 13, marginBottom: 8 }} data-testid="ios-capture-notice">{notice}</div>}
      {status?.endpointChanged && (
        <div style={{ color: 'var(--color-warning, #f59e0b)', fontSize: 13, marginBottom: 8 }} data-testid="ios-capture-endpoint-changed">
          This machine&apos;s address changed from {status.endpoint} to {status.currentEndpoint}. Send the profile again and install it.
        </div>
      )}

      {status && (
        <ol style={{ listStyle: 'none', padding: 0, margin: 0, fontSize: 13 }}>
          <Step n={1} title="Install the WireGuard app" state={asState(status.wireguardAppInstalled)}
            action={button('Open App Store', () => void open('appstore'), 'ios-capture-open-appstore')}>
            Search for WireGuard in the App Store and install it.
          </Step>
          <Step n={2} title="Send the capture profile" state={status.enabled ? 'done' : 'todo'}
            action={button(status.enabled ? 'Send again' : 'Send profile', () => void call('POST', '/enable', undefined,
              (d) => `Sent. On the phone: Settings → Profile Downloaded → Install. It waits there for a few minutes; send it again if it has gone. Tunnel to ${d.endpoint}.`),
            'ios-capture-send')}>
            Holds the tunnel to DarkRide and the certificate it decrypts HTTPS with.
          </Step>
          <Step n={3} title="Install the profile on the phone" state={status.enabled ? asState(status.profileInstalled) : 'todo'}
            action={button('Open Settings', () => void open('settings'), 'ios-capture-open-settings')}>
            In Settings tap <strong>Profile Downloaded</strong>, then <strong>Install</strong>, and enter the passcode if asked.
          </Step>
          <Step n={4} title="Trust the certificate" state={status.profileInstalled ? 'unknown' : 'todo'}
            action={button('Open Settings', () => void open('settings'), 'ios-capture-open-settings-trust')}>
            Settings → General → About → <strong>Certificate Trust Settings</strong> → turn on <strong>{status.certificateName ?? 'mitmproxy'}</strong>.
            DarkRide cannot read this setting: if a capture shows HTTPS requests failing, it is still off.
          </Step>
          <Step n={5} title="Open WireGuard once" state={status.connectedAt ? 'done' : 'todo'}
            action={button('Open WireGuard', () => void open('wireguard'), 'ios-capture-open-wireguard')}>
            WireGuard takes over the tunnel the first time it opens. It connects by itself from then on.
          </Step>
          <Step n={6} title="Tunnel connected" state={up ? 'done' : 'todo'}>
            {up
              ? `Traffic seen at ${new Date(status.lastTrafficAt!).toLocaleTimeString()}${status.capturing ? ' (capturing).' : ' (passing through, not recorded).'}`
              : status.enabled
                ? `Waiting for the phone. It connects to ${status.endpoint} over UDP, so it must be on a network that reaches this machine.`
                : 'Not set up yet.'}
          </Step>
        </ol>
      )}

      {status?.enabled && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
          <a className="btn btn-secondary btn-sm" href={`${base}/profile`} data-testid="ios-capture-download">Download profile</a>
          {button('Turn off', () => {
            if (!window.confirm('Turn off always-on capture for this iPhone? DarkRide removes the profile from the phone first.')) return;
            void call('POST', '/disable', undefined, (d) => {
              setOfferForce(!d.disabled);
              return d.disabled
                ? 'Turned off and the profile removed.'
                : `The profile could not be removed (${d.detail ?? 'unknown reason'}), so the tunnel stays up: without it the phone would have no internet. Remove the profile on the phone (Settings → General → VPN & Device Management), then turn off again.`;
            });
          }, 'ios-capture-disable')}
          {offerForce && button('Turn off anyway', () => {
            if (!window.confirm('Stop the tunnel with the profile still on the phone? The phone has no internet until the profile is removed.')) return;
            void call('POST', '/disable', { force: true }, () => {
              setOfferForce(false);
              return 'Turned off. Remove the profile on the phone to give it its internet back.';
            });
          }, 'ios-capture-disable-force')}
        </div>
      )}

      <div style={{ marginTop: 12, fontSize: 13 }}>
        {status?.enabled ? (
          // Captures use this phone's own port now; the QR tunnel points at the shared one.
          <span style={{ color: 'var(--text-muted)' }} data-testid="ios-capture-qr-off">
            The QR code setup works only while always-on capture is off.
          </span>
        ) : (
          <>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowQr((v) => !v)} data-testid="ios-capture-qr-toggle">
              {showQr ? 'Hide' : 'Set up with a QR code instead'}
            </button>
            {showQr && <div style={{ marginTop: 8 }}><WireGuardSetup deviceId={deviceId} /></div>}
          </>
        )}
      </div>
    </div>
  );
}
