// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GarminPersonalImportTask } from '@openathlete/shared';

import { GarminPersonalImports } from './garmin-personal-imports';
import { canResumeImport } from './garmin-personal-imports-utils';

const api = vi.hoisted(() => ({
  importHistory: vi.fn(),
  resumeImport: vi.fn(),
  cancelImport: vi.fn(),
}));
vi.mock('@/api/garmin-personal/garmin-personal.api', () => ({
  GarminPersonalAPI: api,
}));
vi.mock('@/api/user', () => ({
  useGetMeQuery: () => ({ data: { timeZone: 'America/Bogota' } }),
}));
vi.mock('@/paraglide/runtime', () => ({ getLocale: () => 'es' }));
vi.mock('@/paraglide/messages', () => ({
  m: new Proxy(
    {},
    {
      get: (_, key) => (args?: Record<string, string>) =>
        String(key) + (args ? JSON.stringify(args) : ''),
    },
  ),
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const task = (): GarminPersonalImportTask => ({
  id: 42,
  provider: 'GARMIN',
  startDate: '2020-01-01',
  endDate: '2020-01-28',
  status: 'queued',
  attempts: 1,
  nextRetryAt: null,
  error: null,
  createdAt: '2026-12-07T01:00:00Z',
  result: {
    imported: 1,
    matched: 0,
    skipped: 0,
    filtered: 0,
    failed: 0,
    pending: 0,
    needsReview: 0,
    truncated: false,
  },
  windows: [
    {
      startDate: '2020-01-01',
      endDate: '2020-01-28',
      status: 'queued',
      attempts: 0,
    },
  ],
  incidents: [],
  incidentCount: 0,
});

describe('durable Garmin import history', () => {
  let element: HTMLDivElement, root: Root, cache: QueryClient;
  beforeEach(() => {
    vi.clearAllMocks();
    api.importHistory.mockResolvedValue({ tasks: [task()], hasMore: false });
    api.resumeImport.mockResolvedValue({ queued: true });
    api.cancelImport.mockResolvedValue({ queued: false });
    element = document.createElement('div');
    document.body.append(element);
    root = createRoot(element);
    cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    cache.clear();
    element.remove();
  });
  const render = async (connected = true) => {
    await act(async () =>
      root.render(
        <QueryClientProvider client={cache}>
          <GarminPersonalImports userId={1} connected={connected} />
        </QueryClientProvider>,
      ),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
  };
  it('shows provider, range and window progress and cancels the selected import', async () => {
    await render();
    expect(element.textContent).toContain('Garmin · 2020-01-01');
    expect(element.textContent).toContain('garmin_import_progress');
    const button = element.querySelector('button')!;
    expect(button.textContent).toBe('garmin_import_cancel');
    await act(async () => button.click());
    expect(api.cancelImport.mock.calls[0][0]).toBe(42);
  });
  it('shows a provider wait in the user timezone and does not offer immediate resume', async () => {
    const t = task();
    t.status = 'waiting';
    t.nextRetryAt = '2026-12-07T01:00:00Z';
    t.error = 'rate_limited';
    api.importHistory.mockResolvedValue({ tasks: [t], hasMore: false });
    await render();
    expect(element.textContent).toContain('20:00');
    expect(element.textContent).toContain('garmin_personal_rate_limited');
    expect(element.textContent).not.toContain('garmin_import_resume');
  });
  it('explains quarantined files without offering a blind identical-version retry', async () => {
    const t = task();
    t.status = 'partial';
    t.windows[0].status = 'completed';
    t.incidentCount = 1;
    t.incidents = [
      {
        id: 1,
        externalId: '123',
        name: '<script>bad file</script>',
        reason: 'application_fix',
        stage: 'parse',
        retryable: false,
        attempts: 1,
        fingerprint: 'abc',
        ruleVersion: 'fit-import-1',
        resolvedAt: null,
      },
    ];
    api.importHistory.mockResolvedValue({ tasks: [t], hasMore: false });
    await render();
    expect(element.textContent).toContain('garmin_import_application_fix');
    expect(element.querySelector('script')).toBeNull();
    expect(element.textContent).not.toContain('garmin_import_resume');
  });
  it('resumes only unfinished work and disables resume when credentials are disconnected', async () => {
    const t = task();
    t.status = 'failed';
    api.importHistory.mockResolvedValue({ tasks: [t], hasMore: false });
    await render(false);
    expect(element.querySelector('button')!.disabled).toBe(true);
    await render(true);
    await act(async () => element.querySelector('button')!.click());
    expect(api.resumeImport.mock.calls[0][0]).toBe(42);
  });
  it('keeps completed work closed and only offers partial retries for eligible unresolved incidents', () => {
    const t = task();
    t.status = 'completed';
    expect(canResumeImport(t)).toBe(false);
    t.status = 'partial';
    t.windows[0].status = 'completed';
    expect(canResumeImport(t)).toBe(false);
    t.incidents = [
      {
        id: 1,
        externalId: '123',
        name: 'Ride',
        reason: 'unavailable',
        stage: 'download',
        retryable: true,
        attempts: 3,
        fingerprint: null,
        ruleVersion: 'fit-import-1',
        resolvedAt: null,
      },
    ];
    expect(canResumeImport(t)).toBe(true);
    t.incidents[0].resolvedAt = '2026-12-07T01:00:00Z';
    expect(canResumeImport(t)).toBe(false);
  });
  it('reports history loading failure without exposing raw network errors', async () => {
    api.importHistory.mockRejectedValue(new Error('private transport payload'));
    await render();
    expect(element.querySelector('[role=alert]')!.textContent).toBe(
      'garmin_import_history_failed',
    );
    expect(element.textContent).not.toContain('private transport payload');
  });
});
