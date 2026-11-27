import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionExpiredException } from '../../../common/exceptions/session-expired.exception';
import {
  UsTowDispatchAdapter,
  normalizeUstdBaseUrl,
  normalizeUstdPhone,
} from './us-tow-dispatch.adapter';

describe('UsTowDispatchAdapter', () => {
  let store: Map<string, string>;
  let redis: { get: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> };
  let adapter: UsTowDispatchAdapter;

  beforeEach(() => {
    store = new Map();
    redis = {
      get: vi.fn(async (key: string) => store.get(key) ?? null),
      set: vi.fn(async (key: string, value: string) => {
        store.set(key, value);
        return 'OK';
      }),
    };
    adapter = new UsTowDispatchAdapter(redis as never);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('normalizes base URLs cleanly', () => {
    expect(normalizeUstdBaseUrl('https://api.ustowdispatch.com/')).toBe(
      'https://api.ustowdispatch.com',
    );
    expect(normalizeUstdBaseUrl('api.ustowdispatch.com/v1/')).toBe(
      'https://api.ustowdispatch.com',
    );
    expect(() => normalizeUstdBaseUrl('')).toThrow();
  });

  it('normalizes US phone numbers to E.164', () => {
    expect(normalizeUstdPhone('(614) 555-0199')).toBe('+16145550199');
    expect(normalizeUstdPhone('+16145550199')).toBe('+16145550199');
    expect(normalizeUstdPhone(null)).toBe('');
  });

  it('testConnection verifies /v1/jobs with Bearer auth', async () => {
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe('https://api.ustowdispatch.com/v1/jobs?limit=1');
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer ustd_live_abc');
      return Response.json({ data: [], hasMore: false, nextCursor: null });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await adapter.testConnection({
      username: 'https://api.ustowdispatch.com/v1',
      password: 'ustd_live_abc',
    });
    expect(result.success).toBe(true);
  });

  it('login stores session and scrapeAllActiveJobs enriches driver + customer data', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/v1/jobs?limit=1')) {
        return Response.json({ data: [] });
      }
      if (url.includes('/v1/jobs?status=in_progress')) {
        return Response.json({
          data: [
            {
              id: 'job-uuid-1',
              jobNumber: 'TD-2026-0042',
              status: 'in_progress',
              serviceType: 'tow',
              pickupAddress: '100 High St, Columbus, OH',
              dropoffAddress: '200 Broad St, Columbus, OH',
              customerId: 'cust-1',
              vehicleId: null,
              assignedDriverId: 'drv-1',
              assignedTruckId: null,
              createdAt: '2026-11-24T00:00:00Z',
              updatedAt: '2026-11-24T00:10:00Z',
            },
          ],
        });
      }
      if (url.includes('/v1/jobs?status=')) {
        return Response.json({ data: [] });
      }
      if (url.includes('/v1/drivers?limit=100')) {
        return Response.json({
          data: [{ id: 'drv-1', firstName: 'Jane', lastName: 'Doe' }],
        });
      }
      if (url.endsWith('/v1/customers/cust-1')) {
        return Response.json({
          id: 'cust-1',
          name: 'John Smith',
          phone: '614-555-0123',
          email: 'john@example.com',
        });
      }
      throw new Error(`Unexpected fetch ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await adapter.login('tenant-1', {
      username: 'https://api.ustowdispatch.com',
      password: 'ustd_live_key',
    });
    const jobs = await adapter.scrapeAllActiveJobs('tenant-1');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      jobId: 'TD-2026-0042',
      ustdJobId: 'job-uuid-1',
      customerName: 'John Smith',
      customerPhone: '+16145550123',
      email: 'john@example.com',
      driverName: 'Jane Doe',
      status: 'in_progress',
      pickup: '100 High St, Columbus, OH',
      destination: '200 Broad St, Columbus, OH',
      serviceType: 'tow',
    });
  });

  it('throws SessionExpiredException when session is absent or 401 is returned', async () => {
    await expect(adapter.scrapeAllActiveJobs('missing-tenant')).rejects.toBeInstanceOf(
      SessionExpiredException,
    );

    store.set(
      'session:us_tow_dispatch:tenant-401',
      JSON.stringify({ baseUrl: 'https://api.ustowdispatch.com', apiKey: 'bad' }),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Unauthorized', { status: 401 })),
    );
    await expect(adapter.scrapeAllActiveJobs('tenant-401')).rejects.toBeInstanceOf(
      SessionExpiredException,
    );
  });
});
