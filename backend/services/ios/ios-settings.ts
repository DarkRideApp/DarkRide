/**
 * The iOS settings the Settings → iOS page edits: what each accepts, and the
 * value in force, which is the stored setting, else its environment
 * variable, else the default. Each is read where it is used, on every use
 * (ios-device-manager.ts, ios-capture-tunnel.ts), so a change applies
 * without a restart; this module only describes them.
 */

import { parseTouchMode } from './touch-backend';

export type IosSettingKey = 'ios_touch_backend' | 'ios_fast_stream' | 'ios_wda_bundle_id' | 'ios_capture_host';

export interface IosSettingSpec {
  key: IosSettingKey;
  /** The environment variable read when the setting is not stored. */
  env: string | null;
  /** The value when neither is set. '' means DarkRide works it out. */
  fallback: string;
  /** The value as stored, or an error message. */
  check(value: string): { value: string } | { error: string };
  /** How the code that uses it reads a value it was given (an env var is not checked when set). */
  read?(value: string): string;
}

const TOUCH_MODES = ['wda', 'hid', 'auto'];
/** Reverse-DNS bundle id, as Xcode allows it. */
const BUNDLE_ID = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
/** A hostname or IPv4 address, with no port: the profile appends the device's own port. */
const HOST = /^[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?)*$/;

export const IOS_SETTINGS: Record<IosSettingKey, IosSettingSpec> = {
  ios_touch_backend: {
    key: 'ios_touch_backend',
    env: 'IOS_TOUCH_BACKEND',
    fallback: 'wda',
    check: (v) => {
      const mode = v.trim().toLowerCase();
      return TOUCH_MODES.includes(mode) ? { value: mode } : { error: 'ios_touch_backend must be wda, hid or auto' };
    },
    read: (v) => parseTouchMode(v),
  },
  ios_fast_stream: {
    key: 'ios_fast_stream',
    env: 'IOS_FAST_STREAM',
    fallback: 'false',
    check: (v) => {
      const b = v.trim().toLowerCase();
      return b === 'true' || b === 'false' ? { value: b } : { error: 'ios_fast_stream must be true or false' };
    },
    read: (v) => String(/^(1|true|yes|on)$/i.test(v.trim())),
  },
  ios_wda_bundle_id: {
    key: 'ios_wda_bundle_id',
    env: 'IOS_WDA_BUNDLE_ID',
    fallback: '',
    check: (v) => (BUNDLE_ID.test(v.trim()) ? { value: v.trim() } : { error: 'ios_wda_bundle_id must be a bundle id such as com.example.WebDriverAgentRunner.xctrunner' }),
  },
  ios_capture_host: {
    key: 'ios_capture_host',
    env: null,
    fallback: '',
    check: (v) => (HOST.test(v.trim()) ? { value: v.trim() } : { error: 'ios_capture_host must be a hostname or IPv4 address, without a port' }),
  },
};

export const IOS_SETTING_KEYS = Object.keys(IOS_SETTINGS) as IosSettingKey[];

export function isIosSettingKey(key: string): key is IosSettingKey {
  return Object.prototype.hasOwnProperty.call(IOS_SETTINGS, key);
}

export interface IosSettingInEffect {
  key: IosSettingKey;
  /** The value in force ('' when DarkRide works it out). */
  value: string;
  source: 'setting' | 'env' | 'default';
  /** The environment variable, when one applies. */
  env: string | null;
}

/**
 * The value in force for each iOS setting, the way the code that uses it
 * reads it: a stored blank counts as not set.
 */
export function iosSettingsInEffect(stored: Record<string, string | undefined>, env: NodeJS.ProcessEnv): IosSettingInEffect[] {
  return IOS_SETTING_KEYS.map((key) => {
    const spec = IOS_SETTINGS[key];
    const read = spec.read ?? ((v: string) => v);
    const row = stored[key]?.trim();
    if (row) return { key, value: read(row), source: 'setting', env: spec.env };
    const fromEnv = spec.env ? env[spec.env]?.trim() : undefined;
    if (fromEnv) return { key, value: read(fromEnv), source: 'env', env: spec.env };
    return { key, value: spec.fallback, source: 'default', env: spec.env };
  });
}
