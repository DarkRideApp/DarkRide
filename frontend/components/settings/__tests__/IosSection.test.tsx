import { describe, it, expect, vi } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { WebSocketContext } from '@darkrideapp/plugin-sdk/react';
import { IosSection, type IosSettingInEffect } from '../IosSection';

function setup(initial: IosSettingInEffect[]) {
  let current = initial;
  const sendRestApi = vi.fn(async (method: string, path: string, body?: any) => {
    if (method === 'GET' && path === '/v1/ios/settings') return { status: 200, body: { success: true, data: current } };
    const key = path.split('/').pop()!;
    if (method === 'PUT') {
      if (key === 'ios_capture_host' && body.value.includes(':')) {
        return { status: 400, body: { success: false, error: 'ios_capture_host must be a hostname or IPv4 address, without a port' } };
      }
      current = current.map((s) => (s.key === key ? { ...s, value: body.value, source: 'setting' } : s));
    }
    if (method === 'DELETE') {
      current = current.map((s) => (s.key === key ? { ...s, value: key === 'ios_touch_backend' ? 'wda' : '', source: 'default' } : s));
    }
    return { status: 200, body: { success: true, data: {} } };
  });
  const ws: any = { connected: true, serverReady: true, sendMessage: vi.fn(), sendRestApi, subscribe: vi.fn(() => () => {}), subscribeBinary: vi.fn(() => () => {}) };
  render(<WebSocketContext.Provider value={ws}><IosSection /></WebSocketContext.Provider>);
  return { sendRestApi };
}

const DEFAULTS: IosSettingInEffect[] = [
  { key: 'ios_touch_backend', value: 'hid', source: 'env', env: 'IOS_TOUCH_BACKEND' },
  { key: 'ios_fast_stream', value: 'false', source: 'default', env: 'IOS_FAST_STREAM' },
  { key: 'ios_wda_bundle_id', value: '', source: 'default', env: 'IOS_WDA_BUNDLE_ID' },
  { key: 'ios_capture_host', value: '', source: 'default', env: null },
];

describe('IosSection', () => {
  // An env var sets the mode on a laptop with nothing saved: the page must show what is in force, not the default.
  it('shows the touch mode in force and where it comes from', async () => {
    setup(DEFAULTS);
    expect(await screen.findByTestId('ios_touch_backend-select')).toHaveValue('hid');
    expect(screen.getByTestId('ios_touch_backend-source')).toHaveTextContent('IOS_TOUCH_BACKEND');
    expect(screen.queryByTestId('ios_touch_backend-clear')).toBeNull();
  });

  it('saves a new touch mode at once, and can go back to the default', async () => {
    const { sendRestApi } = setup(DEFAULTS);
    fireEvent.change(await screen.findByTestId('ios_touch_backend-select'), { target: { value: 'auto' } });
    await waitFor(() => expect(sendRestApi).toHaveBeenCalledWith('PUT', '/v1/settings/ios_touch_backend', { value: 'auto' }));
    await waitFor(() => expect(screen.getByTestId('ios_touch_backend-source')).toHaveTextContent('Saved here'));
    fireEvent.click(screen.getByTestId('ios_touch_backend-clear'));
    await waitFor(() => expect(sendRestApi).toHaveBeenCalledWith('DELETE', '/v1/settings/ios_touch_backend'));
    await waitFor(() => expect(screen.getByTestId('ios_touch_backend-select')).toHaveValue('wda'));
  });

  it('shows why the server refused a value', async () => {
    setup(DEFAULTS);
    fireEvent.change(await screen.findByTestId('ios_capture_host-input'), { target: { value: '10.0.0.5:51821' } });
    fireEvent.click(screen.getByTestId('ios_capture_host-save'));
    expect(await screen.findByTestId('ios-settings-error')).toHaveTextContent('without a port');
  });

  it('turns the faster live view on with its warning in view', async () => {
    const { sendRestApi } = setup(DEFAULTS);
    expect(await screen.findByText(/no password/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('ios_fast_stream-toggle'));
    await waitFor(() => expect(sendRestApi).toHaveBeenCalledWith('PUT', '/v1/settings/ios_fast_stream', { value: 'true' }));
  });
});
