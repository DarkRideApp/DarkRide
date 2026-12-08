import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ProxiedRequests } from './ProxiedRequests';
import { WebSocketContext } from '@darkrideapp/plugin-sdk/react';
import type { WebSocketContextValue } from '@darkrideapp/plugin-sdk/react';

const mockHistory = [
  {
    id: 'req_1',
    url: 'https://api.example.com/data',
    method: 'GET',
    headers: { 'accept': 'application/json' },
    body: null,
    proxyType: 'proxyId',
    proxyLabel: 'Proxy #1',
    status: 'completed',
    responseStatus: 200,
    responseHeaders: { 'content-type': 'application/json' },
    responseBody: '{"ok":true}',
    responseBodyBase64: null,
    timingMs: 142,
    error: null,
    createdAt: '2024-01-01T00:00:00Z',
    completedAt: '2024-01-01T00:00:01Z',
  },
  {
    id: 'req_2',
    url: 'https://api.example.com/fail',
    method: 'POST',
    headers: null,
    body: '{"test":1}',
    proxyType: 'nordvpn',
    proxyLabel: 'NordVPN us',
    status: 'failed',
    responseStatus: null,
    responseHeaders: null,
    responseBody: null,
    responseBodyBase64: null,
    timingMs: null,
    error: 'Connection refused',
    createdAt: '2024-01-01T00:00:02Z',
    completedAt: '2024-01-01T00:00:03Z',
  },
  {
    id: 'req_3',
    url: 'https://api.example.com/image',
    method: 'GET',
    headers: null,
    body: null,
    proxyType: 'inline',
    proxyLabel: 'http://proxy:8080',
    status: 'completed',
    responseStatus: 200,
    responseHeaders: { 'content-type': 'image/png' },
    responseBody: null,
    responseBodyBase64: 'iVBORw0KGgo=',
    timingMs: 85,
    error: null,
    createdAt: '2024-01-01T00:00:04Z',
    completedAt: '2024-01-01T00:00:05Z',
  },
];

const mockStatus = { queueLength: 0, activeCount: 0, maxConcurrency: 5, historyBodyMaxBytes: 1024 * 1024 };

function createMockWs(historyData = mockHistory, statusData = mockStatus): WebSocketContextValue {
  return {
    connected: true,
    sendMessage: vi.fn(),
    sendRestApi: vi.fn().mockImplementation((method: string, path: string) => {
      if (path.startsWith('/v1/proxied-request/history')) {
        return Promise.resolve({ type: 'restapi', id: '1', status: 200, body: { data: historyData } });
      }
      if (path === '/v1/proxied-request/status') {
        return Promise.resolve({ type: 'restapi', id: '2', status: 200, body: { data: statusData } });
      }
      return Promise.resolve({ type: 'restapi', id: '0', status: 200, body: {} });
    }),
    subscribe: vi.fn().mockReturnValue(() => {}),
  };
}

function renderPage(ws?: WebSocketContextValue) {
  const mockWs = ws ?? createMockWs();
  render(
    <WebSocketContext.Provider value={mockWs}>
      <MemoryRouter>
        <ProxiedRequests />
      </MemoryRouter>
    </WebSocketContext.Provider>
  );
  return mockWs;
}

describe('ProxiedRequests', () => {
  it('renders page header', async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getByTestId('proxied-requests-page')).toBeInTheDocument();
      expect(screen.getByText('HTTP Requests')).toBeInTheDocument();
    });
  });

  it('shows stats cards', async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getByTestId('stats-grid')).toBeInTheDocument();
      expect(screen.getByText('Queue')).toBeInTheDocument();
      expect(screen.getByText('Active')).toBeInTheDocument();
      expect(screen.getByText('Completed')).toBeInTheDocument();
    });
  });

  it('renders empty state when no history', async () => {
    renderPage(createMockWs([]));
    await waitFor(() => {
      expect(screen.getByTestId('empty-history')).toBeInTheDocument();
      expect(screen.getByText('No requests yet')).toBeInTheDocument();
    });
  });

  it('renders history table with entries', async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getByTestId('history-table')).toBeInTheDocument();
      expect(screen.getByText('https://api.example.com/data')).toBeInTheDocument();
      expect(screen.getByText('https://api.example.com/fail')).toBeInTheDocument();
      expect(screen.getByText('142ms')).toBeInTheDocument();
      expect(screen.getByText('Proxy #1')).toBeInTheDocument();
      expect(screen.getByText('NordVPN us')).toBeInTheDocument();
    });
  });

  it('shows correct status badges', async () => {
    renderPage();
    await waitFor(() => {
      const successBadges = screen.getAllByTestId('badge-success');
      const failedBadges = screen.getAllByTestId('badge-failed');
      expect(successBadges.length).toBe(2);
      expect(failedBadges.length).toBe(1);
    });
  });

  it('expands row to show detail', async () => {
    renderPage();
    await waitFor(() => screen.getByTestId('row-req_1'));
    fireEvent.click(screen.getByTestId('row-req_1'));
    await waitFor(() => {
      const detail = screen.getByTestId('detail-req_1');
      expect(detail).toBeInTheDocument();
      expect(detail.textContent).toContain('accept: application/json');
      expect(detail.textContent).toContain('"ok": true');
    });
  });

  it('collapses expanded row on second click', async () => {
    renderPage();
    await waitFor(() => screen.getByTestId('row-req_1'));
    fireEvent.click(screen.getByTestId('row-req_1'));
    await waitFor(() => expect(screen.getByTestId('detail-req_1')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('row-req_1'));
    await waitFor(() => expect(screen.queryByTestId('detail-req_1')).not.toBeInTheDocument());
  });

  it('shows error in failed request detail', async () => {
    renderPage();
    await waitFor(() => screen.getByTestId('row-req_2'));
    fireEvent.click(screen.getByTestId('row-req_2'));
    await waitFor(() => {
      const detail = screen.getByTestId('detail-req_2');
      expect(detail.textContent).toContain('Connection refused');
    });
  });

  it('shows binary indicator for base64 response', async () => {
    renderPage();
    await waitFor(() => screen.getByTestId('row-req_3'));
    fireEvent.click(screen.getByTestId('row-req_3'));
    await waitFor(() => {
      const detail = screen.getByTestId('detail-req_3');
      expect(detail.textContent).toContain('binary');
      expect(detail.textContent).toContain('(binary, 8 bytes)');
    });
  });

  it('says when history kept only the first part of a body', async () => {
    const big = {
      ...mockHistory[0],
      id: 'req_big',
      body: 'q'.repeat(20),
      bodyTruncated: true,
      bodyBytes: 5_000_000,
      responseBody: '{"partial',
      responseBodyTruncated: true,
      responseBodyBytes: 40_000_000,
    };
    renderPage(createMockWs([big] as any));
    await waitFor(() => screen.getByTestId('row-req_big'));
    fireEvent.click(screen.getByTestId('row-req_big'));
    await waitFor(() => {
      expect(screen.getByTestId('body-truncated-req_big').textContent).toBe('First 1.0 MB of 4.8 MB kept in history.');
      expect(screen.getByTestId('response-truncated-req_big').textContent).toBe('First 1.0 MB of 38.1 MB kept in history.');
      expect(screen.getByTestId('detail-req_big').textContent).toContain('{"partial');
    });
  });

  it('shows the full size of a cut binary body', async () => {
    const bin = { ...mockHistory[2], id: 'req_bin', responseBodyTruncated: true, responseBodyBytes: 3_000_000 };
    renderPage(createMockWs([bin] as any));
    await waitFor(() => screen.getByTestId('row-req_bin'));
    fireEvent.click(screen.getByTestId('row-req_bin'));
    await waitFor(() => {
      const detail = screen.getByTestId('detail-req_bin');
      expect(detail.textContent).toContain('3000000 bytes');
      expect(detail.textContent).toContain('First 1.0 MB kept in history');
    });
  });

  it('falls back to plain words when the server sends no history limit', async () => {
    const big = { ...mockHistory[0], id: 'req_nolimit', responseBody: '{"p', responseBodyTruncated: true, responseBodyBytes: 2 * 1024 * 1024 };
    renderPage(createMockWs([big] as any, { queueLength: 0, activeCount: 0, maxConcurrency: 5 } as any));
    await waitFor(() => screen.getByTestId('row-req_nolimit'));
    fireEvent.click(screen.getByTestId('row-req_nolimit'));
    await waitFor(() => {
      expect(screen.getByTestId('response-truncated-req_nolimit').textContent).toBe('Only the first part of 2.0 MB kept in history.');
    });
  });

  it('says when a body was too large to keep at all', async () => {
    const clipped = {
      ...mockHistory[0], id: 'req_clip', headers: null, body: null, bodyTruncated: true, bodyBytes: 3 * 1024 * 1024,
      responseHeaders: null, responseBody: null, responseBodyBase64: null, responseBodyTruncated: true, responseBodyBytes: 60 * 1024 * 1024,
    };
    renderPage(createMockWs([clipped] as any));
    await waitFor(() => screen.getByTestId('row-req_clip'));
    fireEvent.click(screen.getByTestId('row-req_clip'));
    await waitFor(() => {
      expect(screen.getByTestId('body-dropped-req_clip').textContent).toBe('Body not kept (too large for history: 3.0 MB).');
      expect(screen.getByTestId('response-dropped-req_clip').textContent).toBe('Body not kept (too large for history: 60.0 MB).');
    });
  });

  it('subscribes to WebSocket events', async () => {
    const ws = renderPage();
    await waitFor(() => {
      expect(ws.subscribe).toHaveBeenCalledWith('proxied-request-queued', expect.any(Function));
      expect(ws.subscribe).toHaveBeenCalledWith('proxied-request-started', expect.any(Function));
      expect(ws.subscribe).toHaveBeenCalledWith('proxied-request-completed', expect.any(Function));
      expect(ws.subscribe).toHaveBeenCalledWith('proxied-request-failed', expect.any(Function));
    });
  });

  it('fetches history and status on mount', async () => {
    const ws = renderPage();
    await waitFor(() => {
      expect(ws.sendRestApi).toHaveBeenCalledWith('GET', '/v1/proxied-request/history?limit=50');
      expect(ws.sendRestApi).toHaveBeenCalledWith('GET', '/v1/proxied-request/status');
    });
  });
});
