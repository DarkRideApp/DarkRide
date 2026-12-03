import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { Credentials } from './Credentials';
import { WebSocketContext, ToastProvider } from '@darkrideapp/plugin-sdk/react';
import type { WebSocketContextValue } from '@darkrideapp/plugin-sdk/react';

function renderWith(entries: unknown[]) {
  const sendRestApi = vi.fn().mockImplementation(async (method: string) => ({
    type: 'restapi', id: '1', status: 200, body: method === 'GET' ? { success: true, data: entries } : { success: true },
  }));
  const ws: WebSocketContextValue = {
    connected: true,
    sendMessage: vi.fn(),
    sendRestApi,
    subscribe: vi.fn().mockReturnValue(() => {}),
  };
  render(
    <WebSocketContext.Provider value={ws}>
      <ToastProvider>
        <MemoryRouter>
          <Credentials />
        </MemoryRouter>
      </ToastProvider>
    </WebSocketContext.Provider>,
  );
  return sendRestApi;
}

const entry = (password: string, customFields: Record<string, string> | null) => ({
  id: 4, appId: 'com.a', username: 'alice', password, customFields,
  createdAt: '2026-01-01', updatedAt: '2026-01-01', lastUsedAt: null,
});

const putBody = (sendRestApi: ReturnType<typeof vi.fn>) =>
  sendRestApi.mock.calls.find(([method]) => method === 'PUT')?.[2];

describe('Credentials edit form', () => {
  it('leaves a masked password blank and does not send it back, so the stored one is kept', async () => {
    const sendRestApi = renderWith([entry('********', { apiKey: '********' })]);
    await waitFor(() => screen.getByTestId('edit-credential-4'));
    fireEvent.click(screen.getByTestId('edit-credential-4'));

    const password = screen.getByTestId('password-input') as HTMLInputElement;
    expect(password.value).toBe('');
    expect(password.placeholder).toMatch(/blank to keep/i);
    expect(screen.getByTestId('customfields-masked-hint')).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('username-input'), { target: { value: 'bob' } });
    fireEvent.click(screen.getByTestId('save-credential-btn'));

    await waitFor(() => expect(putBody(sendRestApi)).toBeDefined());
    const body = putBody(sendRestApi);
    expect(body).not.toHaveProperty('password');
    expect(body.username).toBe('bob');
    expect(body.customFields).toEqual({ apiKey: '********' });
  });

  it('sends a password typed over a masked one', async () => {
    const sendRestApi = renderWith([entry('********', null)]);
    await waitFor(() => screen.getByTestId('edit-credential-4'));
    fireEvent.click(screen.getByTestId('edit-credential-4'));
    fireEvent.change(screen.getByTestId('password-input'), { target: { value: 'new-pass' } });
    fireEvent.click(screen.getByTestId('save-credential-btn'));

    await waitFor(() => expect(putBody(sendRestApi)).toBeDefined());
    expect(putBody(sendRestApi).password).toBe('new-pass');
  });

  it('fills a raw password for a user who may read it, with no masked hint', async () => {
    renderWith([entry('real-pass', { apiKey: 'k' })]);
    await waitFor(() => screen.getByTestId('edit-credential-4'));
    fireEvent.click(screen.getByTestId('edit-credential-4'));

    expect((screen.getByTestId('password-input') as HTMLInputElement).value).toBe('real-pass');
    expect(screen.queryByTestId('customfields-masked-hint')).not.toBeInTheDocument();
  });

  it('still needs a password to add an entry', async () => {
    const sendRestApi = renderWith([]);
    await waitFor(() => screen.getByTestId('add-credential-btn'));
    fireEvent.click(screen.getByTestId('add-credential-btn'));
    fireEvent.change(screen.getByTestId('appid-input'), { target: { value: 'com.b' } });
    fireEvent.change(screen.getByTestId('username-input'), { target: { value: 'carol' } });
    fireEvent.click(screen.getByTestId('save-credential-btn'));

    await new Promise((r) => setTimeout(r, 20));
    expect(sendRestApi.mock.calls.some(([method]) => method === 'POST')).toBe(false);
  });
});
