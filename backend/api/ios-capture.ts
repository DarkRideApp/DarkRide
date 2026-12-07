import { eq } from 'drizzle-orm';
import { registerEndpoint } from './api-service';
import { devices } from '../db/schema';
import type { AppDatabase } from '../db/index';
import { createLoggers } from '../logs';
import type { IosCaptureTunnel } from '../services/ios/ios-capture-tunnel';
import { WIREGUARD_APP_ID } from '../services/ios/ios-capture-tunnel';
import { captureProfileIdentifier } from '../services/ios/capture-profile';

const { error } = createLoggers('ios-capture-api');

/** Apps the setup page opens on the phone, so each step starts where it happens. */
export const SETUP_APPS: Record<string, string> = {
  settings: 'com.apple.Preferences',
  appstore: 'com.apple.AppStore',
  wireguard: WIREGUARD_APP_ID,
};

export interface IosCaptureApiDeps {
  db: AppDatabase;
  tunnel: Pick<IosCaptureTunnel, 'status' | 'enable' | 'disable' | 'profileFor'>;
  launchApp(udid: string, bundleId: string): Promise<void>;
}

/** Always-on HTTPS capture for iPhones: status, setup, profile download, removal. See ios-capture-tunnel.ts. */
/** A query flag: 1, true or yes (any case) turn it on; anything else leaves it off. */
export function isTruthyFlag(value: unknown): boolean {
  return typeof value === 'string' && ['1', 'true', 'yes'].includes(value.trim().toLowerCase());
}

export function registerIosCaptureEndpoints(deps: IosCaptureApiDeps): void {
  const isIos = (id: string): boolean => deps.db.select().from(devices).where(eq(devices.id, id)).all()[0]?.platform === 'ios';
  const guard = (id: string, res: { status(c: number): { json(b: unknown): void } }): boolean => {
    if (isIos(id)) return true;
    res.status(400).json({ success: false, error: 'iOS device required' });
    return false;
  };

  // GET /v1/device/ios-capture/:id — what is set up, step by step
  registerEndpoint('GET', '/v1/device/ios-capture/:id', async (req, res) => {
    if (!guard(req.params.id, res)) return;
    try {
      // ?refresh=1 (or true/yes) asks the phone now; otherwise its answer from the last minute is reused.
      res.json({ success: true, data: await deps.tunnel.status(req.params.id, { refresh: isTruthyFlag(req.query.refresh) }) });
    } catch (err: any) {
      error(`iOS capture status for ${req.params.id} failed: ${err.message}`);
      res.status(500).json({ success: false, error: err.message });
    }
  }, { requires: ['core.devices:read'] });

  // POST /v1/device/ios-capture/:id/enable — start the always-on tunnel and send the profile to the phone
  registerEndpoint('POST', '/v1/device/ios-capture/:id/enable', async (req, res) => {
    if (!guard(req.params.id, res)) return;
    try {
      res.json({ success: true, data: await deps.tunnel.enable(req.params.id) });
    } catch (err: any) {
      error(`iOS capture setup for ${req.params.id} failed: ${err.message}`);
      res.status(500).json({ success: false, error: err.message });
    }
  }, { requires: ['core.traffic:manage'] });

  // POST /v1/device/ios-capture/:id/disable — take the profile off the phone, then stop the tunnel ({ force: true } stops it even if the profile stays)
  registerEndpoint('POST', '/v1/device/ios-capture/:id/disable', async (req, res) => {
    if (!guard(req.params.id, res)) return;
    try {
      res.json({ success: true, data: await deps.tunnel.disable(req.params.id, { force: req.body?.force === true }) });
    } catch (err: any) {
      error(`iOS capture removal for ${req.params.id} failed: ${err.message}`);
      res.status(500).json({ success: false, error: err.message });
    }
  }, { requires: ['core.traffic:manage'] });

  // GET /v1/device/ios-capture/:id/profile — the profile as a file, for installing it another way.
  // It holds the tunnel's private key.
  registerEndpoint('GET', '/v1/device/ios-capture/:id/profile', async (req, res) => {
    if (!guard(req.params.id, res)) return;
    try {
      const xml = deps.tunnel.profileFor(req.params.id);
      res.setHeader('Content-Type', 'application/x-apple-aspen-config');
      res.setHeader('Content-Disposition', `attachment; filename="${captureProfileIdentifier(req.params.id)}.mobileconfig"`);
      res.setHeader('Cache-Control', 'no-store');
      res.send(xml);
    } catch (err: any) {
      res.status(404).json({ success: false, error: err.message });
    }
  }, { requires: ['core.traffic:manage'] });

  // POST /v1/device/ios-capture/:id/open — open Settings, the App Store or WireGuard on the phone
  registerEndpoint('POST', '/v1/device/ios-capture/:id/open', async (req, res) => {
    if (!guard(req.params.id, res)) return;
    const bundleId = SETUP_APPS[String(req.body?.app ?? '')];
    if (!bundleId) {
      res.status(400).json({ success: false, error: `app must be one of ${Object.keys(SETUP_APPS).join(', ')}` });
      return;
    }
    try {
      await deps.launchApp(req.params.id, bundleId);
      res.json({ success: true, data: { bundleId } });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }, { requires: ['core.devices:manage'] });
}
