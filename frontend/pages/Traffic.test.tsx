import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { Traffic } from './Traffic';
import { WebSocketContext } from '@darkrideapp/plugin-sdk/react';
import type { WebSocketContextValue } from '@darkrideapp/plugin-sdk/react';

const baseEntry = {
  sessionId: null,
  deviceId: null,
  requestHeaders: null,
  requestBody: null,
  responseHeaders: null,
  responseBody: null,
  matchedRules: null,
  capturedAt: '2025-01-01T00:00:00Z',
};

const mockEntries = [
  { id: 1, requestMethod: 'GET', requestUrl: 'https://api.example.com/one', responseStatus: 200, ...baseEntry },
  { id: 2, requestMethod: 'POST', requestUrl: 'https://api.example.com/two', responseStatus: 404, ...baseEntry },
];

type MockWs = WebSocketContextValue & {
  sendRestApi: ReturnType<typeof vi.fn>;
  pushTrafficEntry: (entry: Record<string, unknown>) => void;
};

function createMockWs(entries = mockEntries, total = entries.length): MockWs {
  const subs: Record<string, (msg: any) => void> = {};
  const sendRestApi = vi.fn().mockImplementation((method: string, path: string) => {
    if (path.startsWith('/v1/traffic/list')) {
      return Promise.resolve({ type: 'restapi', id: '1', status: 200, body: { data: { items: entries, total } } });
    }
    return Promise.resolve({ type: 'restapi', id: '0', status: 200, body: {} });
  });
  return {
    connected: true,
    sendMessage: vi.fn(),
    sendRestApi,
    subscribe: vi.fn().mockImplementation((evt: string, cb: (msg: any) => void) => {
      subs[evt] = cb;
      return () => { delete subs[evt]; };
    }),
    pushTrafficEntry: (entry: Record<string, unknown>) => subs['traffic-entry']?.({ entry }),
  };
}

// A few rows on the page but 120 total, so pagination (Next) is active while
// page 0 stays under the table's virtualization threshold (keeps rows in the
// DOM for assertions; jsdom has no layout to drive the virtualizer).
function createPaginatedWs(): MockWs {
  const rows = Array.from({ length: 5 }, (_, i) => ({
    id: i + 1, requestMethod: 'GET', requestUrl: `https://api.example.com/${i}`, responseStatus: 200, ...baseEntry,
  }));
  return createMockWs(rows, 120);
}

function renderPage(ws?: ReturnType<typeof createMockWs>) {
  const mockWs = ws ?? createMockWs();
  render(
    <WebSocketContext.Provider value={mockWs}>
      <MemoryRouter>
        <Traffic />
      </MemoryRouter>
    </WebSocketContext.Provider>
  );
  return mockWs;
}

function lastListUrl(ws: ReturnType<typeof createMockWs>): URLSearchParams {
  const calls = ws.sendRestApi.mock.calls.filter(([, path]: [string, string]) => path.startsWith('/v1/traffic/list'));
  const [, path] = calls[calls.length - 1];
  return new URLSearchParams(path.split('?')[1] ?? '');
}

describe('Traffic page — server filter wiring', () => {
  it('fetches traffic on mount with the default params', async () => {
    const ws = renderPage();
    await waitFor(() => expect(ws.sendRestApi).toHaveBeenCalledWith('GET', expect.stringContaining('/v1/traffic/list')));
  });

  it('wires the "search all" filter to the server `search` query param', async () => {
    const ws = renderPage();
    await waitFor(() => screen.getByTestId('traffic-search-all-input'));

    fireEvent.change(screen.getByTestId('traffic-search-all-input'), { target: { value: 'auth-token' } });

    // Debounced (SEARCH_DEBOUNCE_MS=300ms in TrafficTable) — wait past it in real time.
    await act(async () => { await new Promise(r => setTimeout(r, 400)); });

    await waitFor(() => {
      const params = lastListUrl(ws);
      expect(params.get('search')).toBe('auth-token');
    }, { timeout: 2000 });
  });

  it('sends multi-group status pills to the server as statusGroups', async () => {
    const ws = renderPage();
    await waitFor(() => screen.getByRole('button', { name: /filters/i }));
    fireEvent.click(screen.getByRole('button', { name: /filters/i }));
    fireEvent.click(screen.getByText('4xx'));
    fireEvent.click(screen.getByText('5xx'));

    await waitFor(() => {
      expect(lastListUrl(ws).get('statusGroups')).toBe('4xx,5xx');
    });
  });

  it('sends method includes (including GQL) and the default excludes to the server', async () => {
    const ws = renderPage();
    await waitFor(() => screen.getByRole('button', { name: /filters/i }));
    // The very first fetch already carries the default excludes.
    expect(lastListUrl(ws).get('methodExclude')).toBe('DNS,CONNECT,TLS_FAIL');
    fireEvent.click(screen.getByRole('button', { name: /filters/i }));
    fireEvent.click(screen.getByTestId('filter-method-GQL').querySelector('.traffic-method-filter-btn') as HTMLElement);

    await waitFor(() => {
      expect(lastListUrl(ws).get('methodInclude')).toBe('GQL');
    });
  });

  it('sends content-type and size filters to the server', async () => {
    const ws = renderPage();
    await waitFor(() => screen.getByRole('button', { name: /filters/i }));
    fireEvent.click(screen.getByRole('button', { name: /filters/i }));
    fireEvent.click(screen.getByTestId('filter-contenttype-json'));
    fireEvent.click(screen.getByTestId('filter-size-gt100kb'));

    await waitFor(() => {
      const p = lastListUrl(ws);
      expect(p.get('contentTypes')).toBe('json');
      expect(p.get('size')).toBe('gt100kb');
    });
  });

  it('keeps the selected row selected across a filter change when it still matches', async () => {
    renderPage();
    await waitFor(() => screen.getByTestId('traffic-row-1'));

    fireEvent.click(screen.getByTestId('traffic-row-1'));
    expect(screen.getByTestId('traffic-row-1')).toHaveClass('selected');

    // Apply a status filter that entry 1 (200) still passes.
    fireEvent.click(screen.getByRole('button', { name: /filters/i }));
    fireEvent.click(screen.getByText('2xx'));

    await waitFor(() => {
      expect(screen.getByTestId('traffic-row-1')).toBeInTheDocument();
      expect(screen.getByTestId('traffic-row-1')).toHaveClass('selected');
    });
  });

  it('clears the selection once the selected row no longer matches the new filter', async () => {
    renderPage();
    await waitFor(() => screen.getByTestId('traffic-row-1'));

    fireEvent.click(screen.getByTestId('traffic-row-1'));
    expect(screen.getByTestId('traffic-row-1')).toHaveClass('selected');

    // Row 1 is status 200 — filtering to 4xx should drop it and clear selection.
    fireEvent.click(screen.getByRole('button', { name: /filters/i }));
    fireEvent.click(screen.getByText('4xx'));

    await waitFor(() => {
      expect(screen.queryByTestId('traffic-row-1')).not.toBeInTheDocument();
    });
  });
});

describe('Traffic page — jump-to-live banner', () => {
  it('buffers live entries into the banner when paged away (page > 0)', async () => {
    const ws = renderPage(createPaginatedWs());
    await waitFor(() => screen.getByRole('button', { name: /^next$/i }));
    fireEvent.click(screen.getByRole('button', { name: /^next$/i }));
    await waitFor(() => expect(screen.getByText(/page 2 of/i)).toBeInTheDocument());

    act(() => ws.pushTrafficEntry({ id: 9999, deviceId: 'd', requestMethod: 'GET', requestUrl: 'https://x/y', responseStatus: 200, capturedAt: '2025-01-01T00:00:00Z' }));

    const banner = await screen.findByTestId('traffic-live-banner');
    expect(banner).toHaveTextContent(/1 new request/i);
    // The buffered entry is NOT injected into the current page's rows.
    expect(screen.queryByTestId('traffic-row-9999')).not.toBeInTheDocument();
  });

  it('clicking Back to live returns to page 0 and clears the banner', async () => {
    const ws = renderPage(createPaginatedWs());
    await waitFor(() => screen.getByRole('button', { name: /^next$/i }));
    fireEvent.click(screen.getByRole('button', { name: /^next$/i }));
    await waitFor(() => expect(screen.getByText(/page 2 of/i)).toBeInTheDocument());
    act(() => ws.pushTrafficEntry({ id: 9999, deviceId: 'd', requestMethod: 'GET', requestUrl: 'https://x/y', responseStatus: 200, capturedAt: '2025-01-01T00:00:00Z' }));
    await screen.findByTestId('traffic-live-banner');

    fireEvent.click(screen.getByTestId('traffic-back-to-live'));

    await waitFor(() => expect(screen.queryByTestId('traffic-live-banner')).not.toBeInTheDocument());
    expect(screen.getByText(/page 1 of/i)).toBeInTheDocument();
  });

  it('still prepends live entries when on page 0 in default order', async () => {
    const ws = renderPage(createPaginatedWs());
    await waitFor(() => screen.getByTestId('traffic-table'));

    act(() => ws.pushTrafficEntry({ id: 8888, deviceId: 'd', requestMethod: 'GET', requestUrl: 'https://x/z', responseStatus: 200, capturedAt: '2025-01-01T00:00:00Z' }));

    expect(await screen.findByTestId('traffic-row-8888')).toBeInTheDocument();
    expect(screen.queryByTestId('traffic-live-banner')).not.toBeInTheDocument();
  });
});

describe('Traffic page — P3 polish', () => {
  it('labels the view-only clear button "Clear view"', async () => {
    renderPage();
    await waitFor(() => screen.getByTestId('traffic-table'));
    expect(screen.getByRole('button', { name: /clear view/i })).toBeInTheDocument();
  });

  it('describes the TLS pill as per-device, not a global setting', async () => {
    renderPage();
    await waitFor(() => screen.getByTestId('traffic-tls-pill'));
    expect(screen.getByTestId('traffic-tls-pill')).toHaveTextContent(/per device/i);
  });

  it('opens the blocklist panel from the Blocked button', async () => {
    renderPage();
    await waitFor(() => screen.getByTestId('traffic-blocked-btn'));
    fireEvent.click(screen.getByTestId('traffic-blocked-btn'));
    expect(await screen.findByTestId('blocklist-panel')).toBeInTheDocument();
  });
});

describe('Traffic page — scope props', () => {
  function renderScoped(props: { scopeSessionId?: number | null; scopeDeviceId?: string | null }) {
    const mockWs = createMockWs();
    render(
      <WebSocketContext.Provider value={mockWs}>
        <MemoryRouter>
          <Traffic {...props} />
        </MemoryRouter>
      </WebSocketContext.Provider>
    );
    return mockWs;
  }

  it('passes scopeSessionId to the /list call', async () => {
    const ws = renderScoped({ scopeSessionId: 7 });
    await waitFor(() => {
      const p = lastListUrl(ws);
      expect(p.get('sessionId')).toBe('7');
    });
  });

  it('passes scopeDeviceId to the /list call', async () => {
    const ws = renderScoped({ scopeDeviceId: 'dev-9' });
    await waitFor(() => {
      const p = lastListUrl(ws);
      expect(p.get('deviceId')).toBe('dev-9');
    });
  });

  it('omits scope params by default', async () => {
    const ws = renderPage();
    await waitFor(() => {
      const p = lastListUrl(ws);
      expect(p.get('sessionId')).toBeNull();
      expect(p.get('deviceId')).toBeNull();
    });
  });
});

describe('Traffic page — partial results', () => {
  it('says the results are partial when the server stopped a regex filter early', async () => {
    const ws = createMockWs();
    ws.sendRestApi.mockImplementation((_m: string, path: string) => Promise.resolve(path.startsWith('/v1/traffic/list')
      ? { status: 200, body: { data: { items: mockEntries, total: mockEntries.length, truncated: true, truncatedReason: 'x', totalIsLowerBound: true } } }
      : { status: 200, body: {} }));
    renderPage(ws);
    expect(await screen.findByTestId('traffic-partial-notice')).toHaveTextContent(/Partial results.*Narrow the filter/);
  });

  it('disables Next and shows no page count when the total is a lower bound', async () => {
    const ws = createMockWs();
    const items = Array.from({ length: 50 }, (_, i) => ({ ...mockEntries[0], id: 1000 + i }));
    ws.sendRestApi.mockImplementation((_m: string, path: string) => Promise.resolve(path.startsWith('/v1/traffic/list')
      ? { status: 200, body: { data: { items, total: 120, truncated: true, truncatedReason: 'x', totalIsLowerBound: true } } }
      : { status: 200, body: {} }));
    renderPage(ws);
    const next = await screen.findByRole('button', { name: 'Next' });
    expect(next).toBeDisabled();
    expect(screen.getByText(/Page 1, more may exist/)).toBeInTheDocument();
    expect(screen.queryByText(/Page 1 of/)).not.toBeInTheDocument();
  });

  it('keeps Next enabled for an exact total with more pages', async () => {
    const ws = createMockWs();
    const items = Array.from({ length: 50 }, (_, i) => ({ ...mockEntries[0], id: 1000 + i }));
    ws.sendRestApi.mockImplementation((_m: string, path: string) => Promise.resolve(path.startsWith('/v1/traffic/list')
      ? { status: 200, body: { data: { items, total: 120 } } }
      : { status: 200, body: {} }));
    renderPage(ws);
    const next = await screen.findByRole('button', { name: 'Next' });
    expect(next).not.toBeDisabled();
    expect(screen.getByText(/Page 1 of 3/)).toBeInTheDocument();
  });

  it('shows no notice for a complete result', async () => {
    renderPage();
    await waitFor(() => screen.getByTestId('traffic-table'));
    expect(screen.queryByTestId('traffic-partial-notice')).not.toBeInTheDocument();
  });
});

describe('Traffic page — host/path tree', () => {
  beforeEach(() => localStorage.clear());

  function treeWs(): MockWs {
    const base = createMockWs();
    const orig = base.sendRestApi;
    base.sendRestApi = vi.fn().mockImplementation((method: string, path: string) => {
      if (path.startsWith('/v1/traffic/tree')) {
        const u = new URL(path, 'http://x');
        if (u.searchParams.get('hostname')) {
          return Promise.resolve({ body: { data: { paths: [{ path: '/c++/one', count: 1, latestId: 1 }], truncated: false } } });
        }
        return Promise.resolve({ body: { data: { hosts: [{ hostname: 'api.example.com', count: 2 }] } } });
      }
      return orig(method, path);
    });
    return base;
  }

  it('toggles the tree panel and lists hosts', async () => {
    const ws = renderPage(treeWs());
    await waitFor(() => screen.getByTestId('traffic-table'));
    expect(screen.queryByTestId('traffic-tree-panel')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('traffic-tree-toggle'));
    const panel = await screen.findByTestId('traffic-tree-panel');
    expect(await within(panel).findByText('api.example.com')).toBeInTheDocument();
  });

  it('narrows the table to a host via an exact hostExact param when a host is clicked', async () => {
    const ws = renderPage(treeWs());
    await waitFor(() => screen.getByTestId('traffic-table'));
    fireEvent.click(screen.getByTestId('traffic-tree-toggle'));
    const panel = await screen.findByTestId('traffic-tree-panel');
    fireEvent.click(await within(panel).findByText('api.example.com'));
    await waitFor(() => {
      const listCalls = (ws.sendRestApi as any).mock.calls.filter(([, p]: [string, string]) => p.startsWith('/v1/traffic/list'));
      const last = listCalls[listCalls.length - 1][1] as string;
      // An exact host, which the server matches in SQL; never the hostname regex, which scans every row.
      const p = new URLSearchParams(last.split('?')[1]);
      expect(p.get('hostExact')).toBe('api.example.com');
      expect(p.get('hostname')).toBeNull();
    });
  });

  it('sends a clicked path as a literal pathExact param, not a path regex', async () => {
    const ws = renderPage(treeWs());
    await waitFor(() => screen.getByTestId('traffic-table'));
    fireEvent.click(screen.getByTestId('traffic-tree-toggle'));
    const panel = await screen.findByTestId('traffic-tree-panel');
    fireEvent.click(await within(panel).findByLabelText('Expand api.example.com'));
    fireEvent.click(await within(panel).findByText('/c++/one'));
    await waitFor(() => {
      const listCalls = (ws.sendRestApi as any).mock.calls.filter(([, p]: [string, string]) => p.startsWith('/v1/traffic/list'));
      const last = listCalls[listCalls.length - 1][1] as string;
      const p = new URLSearchParams(last.split('?')[1]);
      expect(p.get('pathExact')).toBe('/c++/one');
      expect(p.get('hostExact')).toBe('api.example.com');
      expect(p.get('path')).toBeNull();
    });
  });
});

// Inside the Network workspace, Traffic shares the URL with the workspace
// (?pane=traffic&scope=...). The Live/Saved toggle must only touch ?tab=.
describe('Traffic page — Live/Saved toggle inside the Network workspace', () => {
  function LocationProbe() {
    return <div data-testid="loc">{useLocation().search}</div>;
  }
  const params = () => new URLSearchParams(screen.getByTestId('loc').textContent!);

  it('switching tabs preserves pane and scope', async () => {
    render(
      <WebSocketContext.Provider value={createMockWs()}>
        <MemoryRouter initialEntries={['/ui/network?pane=traffic&scope=session:3']}>
          <Traffic scopeSessionId={3} />
          <LocationProbe />
        </MemoryRouter>
      </WebSocketContext.Provider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Saved' }));
    expect(params().get('tab')).toBe('saved');
    expect(params().get('scope')).toBe('session:3');
    expect(params().get('pane')).toBe('traffic');

    fireEvent.click(screen.getByRole('button', { name: 'Live' }));
    expect(params().has('tab')).toBe(false);
    expect(params().get('scope')).toBe('session:3');
    expect(params().get('pane')).toBe('traffic');
  });
});

// Finding 7: the ?filters= param must capture every non-default filter,
// including status-group pills and method excludes, and restore it on load.
describe('Traffic page — filters in the URL', () => {
  function LocationProbe() {
    return <div data-testid="loc">{useLocation().search}</div>;
  }
  const urlFilters = () => new URLSearchParams(screen.getByTestId('loc').textContent!).get('filters');

  function renderAt(path: string, ws = createMockWs()) {
    render(
      <WebSocketContext.Provider value={ws}>
        <MemoryRouter initialEntries={[path]}>
          <Traffic />
          <LocationProbe />
        </MemoryRouter>
      </WebSocketContext.Provider>,
    );
    return ws;
  }

  it('persists a status-group pill on its own', async () => {
    renderAt('/ui/network?pane=traffic');
    await waitFor(() => screen.getByRole('button', { name: /filters/i }));
    fireEvent.click(screen.getByRole('button', { name: /filters/i }));
    fireEvent.click(screen.getByText('4xx'));
    await waitFor(() => expect(urlFilters()).not.toBeNull());
    expect(JSON.parse(urlFilters()!).status).toEqual(['4xx']);
    // Other workspace params survive.
    expect(new URLSearchParams(screen.getByTestId('loc').textContent!).get('pane')).toBe('traffic');
  });

  it('persists a change to the method excludes', async () => {
    renderAt('/ui/network');
    await waitFor(() => screen.getByRole('button', { name: /filters/i }));
    fireEvent.click(screen.getByRole('button', { name: /filters/i }));
    // Cycle DNS off its default "exclude" state.
    fireEvent.click(screen.getByTestId('filter-method-DNS').querySelector('.traffic-method-filter-btn') as HTMLElement);
    await waitFor(() => expect(urlFilters()).not.toBeNull());
  });

  it('drops the param when filters return to the default', async () => {
    renderAt('/ui/network');
    await waitFor(() => screen.getByRole('button', { name: /filters/i }));
    fireEvent.click(screen.getByRole('button', { name: /filters/i }));
    fireEvent.click(screen.getByText('4xx'));
    await waitFor(() => expect(urlFilters()).not.toBeNull());
    fireEvent.click(screen.getByText('4xx'));
    await waitFor(() => expect(urlFilters()).toBeNull());
  });

  it('restores filters from the URL and sends them on the first fetch', async () => {
    const saved = JSON.stringify({ methodFilters: [['DNS', 'exclude']], status: ['5xx'], exactStatuses: [], text: '', search: '', contentTypes: ['image'], size: 'gt100kb' });
    const ws = renderAt(`/ui/network?filters=${encodeURIComponent(saved)}`);
    await waitFor(() => expect(ws.sendRestApi).toHaveBeenCalled());
    const first = ws.sendRestApi.mock.calls.find(([, p]: [string, string]) => p.startsWith('/v1/traffic/list'))!;
    const params = new URLSearchParams(first[1].split('?')[1]);
    expect(params.get('statusGroups')).toBe('5xx');
    expect(params.get('contentTypes')).toBe('image');
    expect(params.get('size')).toBe('gt100kb');
    expect(params.get('methodExclude')).toBe('DNS');
  });
});

// Live rows are prepended only when they match the active filters, so the
// page and its total stay consistent with what the server would return.
describe('Traffic page — live rows respect filters', () => {
  it('does not prepend or count a live entry the filters exclude', async () => {
    // 50 total = exactly one page, so any miscount flips "Page 1 of 2".
    const ws = createMockWs(mockEntries, 50);
    const saved = JSON.stringify({ methodFilters: [], status: ['4xx'], exactStatuses: [], text: '', search: '', contentTypes: [], size: '' });
    render(
      <WebSocketContext.Provider value={ws}>
        <MemoryRouter initialEntries={[`/ui/network?filters=${encodeURIComponent(saved)}`]}>
          <Traffic />
        </MemoryRouter>
      </WebSocketContext.Provider>,
    );
    await waitFor(() => screen.getByTestId('traffic-row-2'));
    expect(screen.getByText('Page 1 of 1')).toBeInTheDocument();
    act(() => ws.pushTrafficEntry({ id: 99, requestMethod: 'GET', requestUrl: 'https://api.example.com/ok', responseStatus: 200, ...baseEntry }));
    expect(screen.queryByTestId('traffic-row-99')).not.toBeInTheDocument();
    expect(screen.getByText('Page 1 of 1')).toBeInTheDocument();
    act(() => ws.pushTrafficEntry({ id: 100, requestMethod: 'GET', requestUrl: 'https://api.example.com/missing', responseStatus: 404, ...baseEntry }));
    expect(await screen.findByTestId('traffic-row-100')).toBeInTheDocument();
    expect(screen.getByText('Page 1 of 2')).toBeInTheDocument();
  });
});


// The saved-traffic route returns the newest page only; the tab must say when there are more.
describe('Traffic page — Saved tab total', () => {
  function savedWs(itemCount: number, total: number, extra: Record<string, unknown> = {}): MockWs {
    const ws = createMockWs();
    const saved = Array.from({ length: itemCount }, (_, i) => ({
      id: i + 1, url: `https://api.example.com/s/${i}`, method: 'GET', requestHeaders: null, requestBody: null,
      responseStatus: 200, responseHeaders: null, responseBody: null, deviceId: null, savedAt: '2025-01-01T00:00:00Z',
    }));
    const base = ws.sendRestApi.getMockImplementation()!;
    ws.sendRestApi.mockImplementation((method: string, path: string) =>
      method === 'GET' && path.startsWith('/v1/traffic/saved')
        ? Promise.resolve({ type: 'restapi', id: '2', status: 200, body: { success: true, data: saved, total, ...extra } })
        : base(method, path),
    );
    return ws;
  }

  function renderSaved(ws: MockWs) {
    render(
      <WebSocketContext.Provider value={ws}>
        <MemoryRouter initialEntries={['/?tab=saved']}>
          <Traffic />
        </MemoryRouter>
      </WebSocketContext.Provider>,
    );
  }

  it('says how many of the total it shows when the list is cut', async () => {
    renderSaved(savedWs(3, 250));
    expect(await screen.findByText('Showing the newest 3 of 250')).toBeTruthy();
  });

  it('shows the partial-results note when the server stopped the URL search early', async () => {
    renderSaved(savedWs(3, 3, { truncated: true, truncatedReason: 'x', totalIsLowerBound: true }));
    expect(await screen.findByTestId('saved-partial-notice')).toHaveTextContent(/Partial results.*more may exist/);
  });

  it('shows the note even when the early stop found nothing yet', async () => {
    renderSaved(savedWs(0, 0, { truncated: true, truncatedReason: 'x', totalIsLowerBound: true }));
    expect(await screen.findByTestId('saved-partial-notice')).toBeInTheDocument();
  });

  it('says "at least" when a cut list is also partial', async () => {
    renderSaved(savedWs(3, 250, { truncated: true, totalIsLowerBound: true }));
    expect(await screen.findByText('Showing the newest 3 of at least 250')).toBeTruthy();
  });

  it('says nothing extra when every entry is shown', async () => {
    const ws = savedWs(3, 3);
    renderSaved(ws);
    await waitFor(() => expect(ws.sendRestApi).toHaveBeenCalledWith('GET', '/v1/traffic/saved'));
    expect(screen.queryByText(/Showing the newest/)).toBeNull();
    expect(screen.queryByTestId('saved-partial-notice')).toBeNull();
  });
});
