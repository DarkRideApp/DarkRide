import type { DeviceProvider, DeviceProviderInstance, NetworkConfig, ProviderAvailability, RunningInstance } from '@darkrideapp/plugin-sdk';

export const IOS_DEVICE_PROVIDER_ID = 'ios-device';

/**
 * Minimal surface of IosDeviceManager used by this provider. The real
 * class (`backend/services/ios-device-manager.ts`) is much wider — we
 * only need what's here. Typed as an interface so tests can mock without
 * instantiating.
 */
export interface IosDeviceManagerLike {
  isAvailable(): boolean;
  /** Why iOS is unavailable (the last discovery error), when it is. */
  unavailableReason?(): string;
  /**
   * Snapshot of currently-known iOS devices. The `isOnline` field is
   * optional with intentional defaulting: `undefined` is treated as
   * "online" (state='running'); only an explicit `false` maps to
   * state='stopped'. Mock authors should set `isOnline: false` to
   * exercise the stopped path.
   */
  getDevices(): Promise<Array<{ udid: string; name?: string | null; isOnline?: boolean }>>;
}

/**
 * ios-device — wraps `IosDeviceManager` (the go-ios CLI + WebDriverAgent).
 * Physical iOS devices over USB. This provider exists so iOS is a
 * first-class `DeviceProvider` instead of a special case in DeviceManager.
 *
 * DeviceManager's Android poller deliberately skips this provider's
 * instances: they are UDIDs, not adb serials.
 */
export function createIosDeviceProvider(iosManager: IosDeviceManagerLike): DeviceProvider {
  return {
    id: IOS_DEVICE_PROVIDER_ID,
    displayName: 'iOS Device',

    async isAvailable(): Promise<ProviderAvailability> {
      const ok = iosManager.isAvailable();
      if (ok) return { available: true };
      return {
        available: false,
        reason: iosManager.unavailableReason?.() || 'Apple device support (usbmuxd) is not reachable',
        installHint: 'Windows: install the Apple Devices app or iTunes. Linux: `sudo apt install usbmuxd`. macOS: nothing to install. Then connect and unlock the device.',
      };
    },

    async listInstances(): Promise<DeviceProviderInstance[]> {
      const devs = await iosManager.getDevices();
      return devs.map((d) => ({
        id: d.udid,
        displayName: d.name ?? d.udid,
        serial: d.udid,
        state: d.isOnline === false ? 'stopped' : 'running',
        spawnedByDarkride: false,
      }));
    },

    async startInstance(id: string): Promise<RunningInstance> {
      // iOS devices are physical USB-tethered; no spawn. Confirm the serial.
      return { id, serial: id };
    },

    async stopInstance(_id: string): Promise<void> {
      // No-op. The capture-session layer handles markBusy/markIdle separately.
    },

    getNetworkConfig(_id: string): NetworkConfig {
      return { mode: 'ios-bridge' };
    },
  };
}
