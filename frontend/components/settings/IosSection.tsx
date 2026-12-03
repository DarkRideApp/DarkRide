import React, { useCallback, useEffect, useState } from 'react';
import { useWebSocket } from '@darkrideapp/plugin-sdk/react';
import { SectionCard, SectionHeading, FieldRow, Field } from './SettingsShared';

/** What GET /v1/ios/settings returns per setting (backend/services/ios/ios-settings.ts). */
export interface IosSettingInEffect {
  key: 'ios_touch_backend' | 'ios_fast_stream' | 'ios_wda_bundle_id' | 'ios_capture_host';
  value: string;
  source: 'setting' | 'env' | 'default';
  env: string | null;
}

export const TOUCH_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'wda', label: 'WebDriverAgent only' },
  { value: 'hid', label: 'Touch over HID (iOS 27+)' },
  { value: 'auto', label: 'Automatic: HID where it works, else WebDriverAgent' },
];

function Source({ s }: { s: IosSettingInEffect }) {
  const text = s.source === 'setting'
    ? 'Saved here.'
    : s.source === 'env'
      ? `From the ${s.env} environment variable. Saving here takes precedence.`
      : 'Default.';
  return <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }} data-testid={`${s.key}-source`}>{text}</div>;
}

/** Settings → iOS: how DarkRide drives iPhones. Each change applies from the next use, with no restart. */
export function IosSection() {
  const ws = useWebSocket();
  const [items, setItems] = useState<IosSettingInEffect[] | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await ws.sendRestApi('GET', '/v1/ios/settings');
      if (!res.body?.success) throw new Error(res.body?.error ?? 'Could not read the iOS settings');
      const data = res.body.data as IosSettingInEffect[];
      setItems(data);
      setDraft(Object.fromEntries(data.map((s) => [s.key, s.value])));
    } catch (err: any) {
      setError(err?.message ?? 'Could not read the iOS settings');
    }
  }, [ws]);

  useEffect(() => {
    if (ws.connected) void load();
  }, [ws.connected, load]);

  /** Save a value, or clear the setting with null so the env var or default applies again. */
  const save = async (key: IosSettingInEffect['key'], value: string | null) => {
    setError(null);
    setSaved(null);
    try {
      const res = value === null
        ? await ws.sendRestApi('DELETE', `/v1/settings/${key}`)
        : await ws.sendRestApi('PUT', `/v1/settings/${key}`, { value });
      if (!res.body?.success) throw new Error(res.body?.error ?? 'Could not save');
      setSaved(key);
      await load();
    } catch (err: any) {
      setError(err?.message ?? 'Could not save');
    }
  };

  const get = (key: IosSettingInEffect['key']) => items?.find((s) => s.key === key);
  const touch = get('ios_touch_backend');
  const fast = get('ios_fast_stream');
  const bundle = get('ios_wda_bundle_id');
  const host = get('ios_capture_host');

  const clearButton = (s: IosSettingInEffect | undefined) =>
    s?.source === 'setting' && (
      <button type="button" className="btn btn-secondary btn-sm" onClick={() => void save(s.key, null)} data-testid={`${s.key}-clear`}>
        Use default
      </button>
    );

  const textField = (s: IosSettingInEffect | undefined, label: string, placeholder: string) => s && (
    <FieldRow>
      <Field label={label} width={380}>
        <input
          className="form-input"
          style={{ width: '100%' }}
          value={draft[s.key] ?? ''}
          placeholder={placeholder}
          onChange={(e) => setDraft((d) => ({ ...d, [s.key]: e.target.value }))}
          data-testid={`${s.key}-input`}
        />
        <Source s={s} />
      </Field>
      <button
        type="button"
        className="btn btn-primary btn-sm"
        disabled={!(draft[s.key] ?? '').trim() || (draft[s.key] ?? '').trim() === s.value}
        onClick={() => void save(s.key, (draft[s.key] ?? '').trim())}
        data-testid={`${s.key}-save`}
      >
        Save
      </button>
      {clearButton(s)}
    </FieldRow>
  );

  return (
    <div>
      <SectionHeading>iOS</SectionHeading>
      {error && <div style={{ color: 'var(--color-danger, #ef4444)', fontSize: 13, marginBottom: 12 }} data-testid="ios-settings-error">{error}</div>}
      {saved && <div style={{ fontSize: 13, marginBottom: 12 }} data-testid="ios-settings-saved">Saved.</div>}

      {touch && (
        <SectionCard
          id="ios-touch"
          title="Touch input"
          description="How the live view and scripts tap, swipe and press buttons on an iPhone. WebDriverAgent needs a signing identity to install. Touch over HID needs neither it nor an Apple account, but only works on iOS 27 and later, in portrait. Typing and the UI tree always need WebDriverAgent."
        >
          <FieldRow>
            <Field label="Touch with" width={380}>
              <select
                className="form-input"
                style={{ width: '100%' }}
                value={touch.value}
                onChange={(e) => void save('ios_touch_backend', e.target.value)}
                data-testid="ios_touch_backend-select"
              >
                {TOUCH_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
              <Source s={touch} />
            </Field>
            {clearButton(touch)}
          </FieldRow>
          <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 8, marginBottom: 0 }}>
            Applies from the next touch. Reopen a live view that is already open, so it measures the screen the new way.
          </p>
        </SectionCard>
      )}

      {fast && (
        <SectionCard
          id="ios-fast-stream"
          title="Faster live view"
          description="Streams the screen with go-ios instead of taking screenshots. Warning: go-ios serves that stream on every network interface with no password, so while a live view is open anyone who can reach this machine can watch the phone's screen. Leave it off on a shared network."
        >
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
            <input
              type="checkbox"
              checked={fast.value === 'true'}
              onChange={(e) => void save('ios_fast_stream', e.target.checked ? 'true' : 'false')}
              data-testid="ios_fast_stream-toggle"
            />
            Use the faster live view
          </label>
          <Source s={fast} />
          <div style={{ marginTop: 8 }}>{clearButton(fast)}</div>
        </SectionCard>
      )}

      {bundle && (
        <SectionCard
          id="ios-wda"
          title="WebDriverAgent bundle id"
          description="Leave empty and DarkRide finds the installed runner by name. Set it when yours has a name DarkRide does not recognise, including the .xctrunner suffix."
        >
          {textField(bundle, 'Bundle id', 'com.example.WebDriverAgentRunner.xctrunner')}
        </SectionCard>
      )}

      {host && (
        <SectionCard
          id="ios-capture-host"
          title="Capture host"
          description="The address an always-on capture profile sends the iPhone's traffic to. Leave empty for this machine's LAN address. After a change, send the profile again from each iPhone's Details tab."
        >
          {textField(host, 'Host or IPv4 address, no port', 'darkride.lan')}
        </SectionCard>
      )}
    </div>
  );
}
