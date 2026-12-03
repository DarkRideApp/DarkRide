import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { ClientCertModal } from './ClientCertModal';
import { WebSocketContext } from '@darkrideapp/plugin-sdk/react';
import type { WebSocketContextValue } from '@darkrideapp/plugin-sdk/react';

function renderModal(cert?: Record<string, unknown>) {
  const sendRestApi = vi.fn().mockResolvedValue({ type: 'restapi', id: '1', status: 200, body: { success: true } });
  const ws: WebSocketContextValue = {
    connected: true,
    sendMessage: vi.fn(),
    sendRestApi,
    subscribe: vi.fn().mockReturnValue(() => {}),
  };
  const onSaved = vi.fn();
  render(
    <WebSocketContext.Provider value={ws}>
      <ClientCertModal cert={cert} onClose={() => {}} onSaved={onSaved} />
    </WebSocketContext.Provider>,
  );
  return { sendRestApi, onSaved };
}

const CERT = '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----';
const saveButton = () => screen.getByText(/Save Changes|Add Certificate/);

describe('ClientCertModal', () => {
  it('edits a certificate without re-uploading the key, and leaves keyPem out so the stored key is kept', async () => {
    const { sendRestApi, onSaved } = renderModal({ id: 3, name: 'Cert', hostnames: ['a.example.com'], certPem: CERT, hasKey: true, enabled: true });

    const key = screen.getByTestId('cert-key-input') as HTMLTextAreaElement;
    expect(key.value).toBe('');
    expect(key.placeholder).toMatch(/leave blank to keep/i);

    fireEvent.change(screen.getByTestId('cert-name-input'), { target: { value: 'Renamed' } });
    fireEvent.click(saveButton());

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const [method, path, body] = sendRestApi.mock.calls[0];
    expect(method).toBe('PUT');
    expect(path).toBe('/v1/certs/3');
    expect(body).toEqual({ name: 'Renamed', hostnames: ['a.example.com'], certPem: CERT });
  });

  it('sends a new key when one is pasted during an edit', async () => {
    const { sendRestApi, onSaved } = renderModal({ id: 3, name: 'Cert', hostnames: [], certPem: CERT, hasKey: true });
    fireEvent.change(screen.getByTestId('cert-key-input'), { target: { value: 'NEW KEY' } });
    fireEvent.click(saveButton());

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(sendRestApi.mock.calls[0][2].keyPem).toBe('NEW KEY');
  });

  it('asks for a key when adding a certificate', async () => {
    const { sendRestApi } = renderModal();
    fireEvent.change(screen.getByTestId('cert-name-input'), { target: { value: 'New' } });
    fireEvent.change(screen.getByTestId('cert-pem-input'), { target: { value: CERT } });
    fireEvent.click(saveButton());

    await waitFor(() => expect(screen.getByText('Private key is required')).toBeInTheDocument());
    expect(sendRestApi).not.toHaveBeenCalled();
  });
});
