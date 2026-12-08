import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '@darkrideapp/plugin-sdk/react';
import { formatAge } from './consent-format';

// Served by the backend for this exact authorization request. The host comes
// from the validated redirect_uri; nothing here is display text the client chose
// except client_name, which is shown as unverified.
interface ConsentDetails {
  client_id: string;
  client_name: string;
  client_name_verified: boolean;
  software_id?: string | null;
  software_version?: string | null;
  redirect_host: string;
  redirect_scheme: string;
  redirect_is_loopback: boolean;
  registered_at: string;
  approved_before: boolean;
  new_client: boolean;
}

export default function ConsentPage() {
  const [params] = useSearchParams();
  const { csrfToken } = useAuth();
  const [client, setClient] = useState<ConsentDetails | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const clientId = params.get('client_id') ?? '';
  const redirectUri = params.get('redirect_uri') ?? '';
  const scope = params.get('scope') ?? 'mcp';
  const state = params.get('state') ?? '';
  const codeChallenge = params.get('code_challenge') ?? '';
  const codeChallengeMethod = params.get('code_challenge_method') ?? '';

  useEffect(() => {
    if (!clientId) { setErr('missing client_id'); return; }
    if (!redirectUri) { setErr('missing redirect_uri'); return; }
    const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri });
    fetch(`/oauth/authorize/details?${q.toString()}`)
      .then(async (res) => {
        if (res.status >= 400) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body?.error ?? `HTTP ${res.status}`);
        }
        return res.json();
      })
      .then((data) => setClient(data))
      .catch((e: any) => setErr(String(e.message ?? e)));
  }, [clientId, redirectUri]);

  async function submit(allow: boolean) {
    setSubmitting(true);
    const body = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      scope,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: codeChallengeMethod,
      allow: String(allow),
    });
    try {
      // The endpoint returns { location } rather than a 302: the client's
      // redirect_uri is usually a loopback listener with no CORS headers, so
      // letting fetch follow a cross-origin 302 would fail with "Failed to
      // fetch". We navigate the browser top-level instead.
      const res = await fetch('/oauth/authorize/consent', {
        method: 'POST',
        body,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
        },
      });
      const json = await res.json().catch(() => ({} as any));
      if (!res.ok) {
        setErr(json?.error ?? `HTTP ${res.status}`);
        setSubmitting(false);
        return;
      }
      if (!json?.location) {
        setErr('consent response missing location');
        setSubmitting(false);
        return;
      }
      window.location.href = json.location;
    } catch (e: any) {
      setErr(String(e.message ?? e));
      setSubmitting(false);
    }
  }

  if (err) return <div style={{ padding: 24, color: 'var(--danger)' }}>Error: {err}</div>;
  if (!client) return <div style={{ padding: 24 }}>Loading...</div>;

  return (
    <div style={{
      maxWidth: 520, margin: '64px auto', padding: 24,
      background: 'var(--bg-secondary)', borderRadius: 8,
      border: '1px solid var(--border-color)',
    }}>
      <h1 style={{ marginBottom: 8 }}>Allow an app to access DarkRide?</h1>
      <p style={{ color: 'var(--text-muted)', marginBottom: 16 }}>
        An app wants to access DarkRide on your behalf.
      </p>

      <div
        data-testid="consent-destination"
        style={{
          marginBottom: 16, padding: 12, borderRadius: 6,
          border: `2px solid ${client.redirect_is_loopback ? 'var(--border-color)' : 'var(--warning)'}`,
        }}
      >
        <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 4 }}>
          If you allow, access is sent to
        </div>
        {client.redirect_is_loopback ? (
          <>
            <div data-testid="consent-this-computer" style={{ fontSize: 20, fontWeight: 700 }}>this computer</div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              <code>{client.redirect_host}</code>, an app running on the computer you are using now.
            </div>
          </>
        ) : (
          <>
            <div style={{ fontSize: 20, fontWeight: 700, wordBreak: 'break-all' }}>
              <code>{client.redirect_host}</code>
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              A website, not this computer. Allow only if you trust <code>{client.redirect_host}</code>.
            </div>
          </>
        )}
      </div>

      <p style={{ marginBottom: 16 }}>
        <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>App name (chosen by the app, not verified): </span>
        <strong>{client.client_name}</strong>
      </p>

      {client.new_client && (
        <div
          role="alert"
          data-testid="consent-new-client"
          style={{
            marginBottom: 16, padding: 12, borderRadius: 6,
            background: 'color-mix(in srgb, var(--warning) 16%, transparent)',
            border: '1px solid var(--warning)',
          }}
        >
          You have never approved this app sending access to{' '}
          {client.redirect_is_loopback ? 'this computer' : <code>{client.redirect_host}</code>}.
          It registered itself {formatAge(client.registered_at)} ago.
          Allow it only if you started connecting it yourself just now.
        </div>
      )}

      <h3 style={{ marginBottom: 8 }}>Requested access</h3>
      <ul style={{ marginBottom: 24, paddingLeft: 20 }}>
        {scope.split(/\s+/).filter(Boolean).map(s => (
          <li key={s} style={{ marginBottom: 8 }}>
            <strong>{s}</strong> — Call DarkRide MCP tools on your behalf, with your current permissions.
          </li>
        ))}
      </ul>

      <p style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 24 }}>
        You can revoke this authorization anytime from your profile.
      </p>

      <div style={{ display: 'flex', gap: 12, justifyContent: 'flex-end' }}>
        <button
          type="button"
          className="btn"
          disabled={submitting}
          onClick={() => submit(false)}
        >
          Deny
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={submitting}
          onClick={() => submit(true)}
        >
          {submitting ? 'Processing...' : 'Allow'}
        </button>
      </div>
    </div>
  );
}
