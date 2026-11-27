import { Inject, Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '../../../common/redis/redis.module';
import { SessionExpiredException } from '../../../common/exceptions/session-expired.exception';
import type {
  ActiveJob,
  AdapterConnectionTestResult,
  DecryptedCredentials,
  TowingSoftwareAdapter,
} from '../adapter.interface';

const SESSION_TTL_SECONDS = 24 * 60 * 60;
const JOBS_CACHE_TTL_SECONDS = 5 * 60;
const CUSTOMER_CACHE_TTL_SECONDS = 15 * 60;
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Active statuses polled on every tick, plus recent terminal statuses so
 * previously tracked jobs transition cleanly to `completed` or `canceled`
 * without relying on `archiveMissingJobs`.
 */
const ACTIVE_USTD_STATUSES = [
  'new',
  'dispatched',
  'enroute',
  'on_scene',
  'in_progress',
  'destination_arrival',
] as const;

const TERMINAL_USTD_STATUSES = ['completed', 'cancelled', 'goa'] as const;

interface UstdSessionPayload {
  baseUrl: string;
  apiKey: string;
}

interface UstdPublicJob {
  id: string;
  jobNumber: string | null;
  status: string;
  serviceType: string | null;
  pickupAddress: string | null;
  dropoffAddress: string | null;
  customerId: string | null;
  vehicleId: string | null;
  assignedDriverId: string | null;
  assignedTruckId: string | null;
  createdAt: string;
  updatedAt: string;
}

interface UstdPublicDriver {
  id: string;
  firstName: string | null;
  lastName: string | null;
}

interface UstdPublicCustomer {
  id: string;
  name: string | null;
  phone: string | null;
  email: string | null;
}

interface UstdCursorPage<T> {
  data?: T[];
  nextCursor?: string | null;
  hasMore?: boolean;
}

export function normalizeUstdBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) throw new Error('US Tow Dispatch API base URL is required');
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('US Tow Dispatch API base URL is invalid');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('US Tow Dispatch API base URL must use http or https');
  }
  // Strip a trailing `/v1` if the operator pasted `https://api.ustowdispatch.com/v1`.
  const normalizedPath = parsed.pathname.replace(/\/+$/, '').replace(/\/v1$/i, '');
  return `${parsed.origin}${normalizedPath}`;
}

export function normalizeUstdPhone(phone: string | null | undefined): string {
  const raw = (phone ?? '').trim();
  if (!raw) return '';
  if (/^\+[1-9]\d{7,14}$/.test(raw)) return raw;
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return digits;
}

@Injectable()
export class UsTowDispatchAdapter implements TowingSoftwareAdapter {
  private readonly logger = new Logger(UsTowDispatchAdapter.name);

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async testConnection(creds: DecryptedCredentials): Promise<AdapterConnectionTestResult> {
    const startedAt = Date.now();
    try {
      const baseUrl = normalizeUstdBaseUrl(creds.username);
      const apiKey = creds.password.trim();
      if (!apiKey) {
        return {
          success: false,
          message: 'US Tow Dispatch API key is required',
          latencyMs: Date.now() - startedAt,
        };
      }

      const res = await this.fetchJson<UstdCursorPage<UstdPublicJob>>(
        `${baseUrl}/v1/jobs?limit=1`,
        apiKey,
      );
      if (!Array.isArray(res.data)) {
        return {
          success: false,
          message: 'Unexpected response from US Tow Dispatch /v1/jobs',
          latencyMs: Date.now() - startedAt,
        };
      }

      return {
        success: true,
        message: 'Connected to US Tow Dispatch Public API',
        latencyMs: Date.now() - startedAt,
      };
    } catch (err) {
      return {
        success: false,
        message: (err as Error).message,
        latencyMs: Date.now() - startedAt,
      };
    }
  }

  async login(tenantId: string, creds: DecryptedCredentials): Promise<void> {
    const baseUrl = normalizeUstdBaseUrl(creds.username);
    const apiKey = creds.password.trim();
    if (!apiKey) {
      throw new Error('US Tow Dispatch API key is required');
    }

    const result = await this.testConnection({ username: baseUrl, password: apiKey });
    if (!result.success) {
      throw new Error(result.message);
    }

    const session: UstdSessionPayload = { baseUrl, apiKey };
    await this.redis.set(
      this.sessionKey(tenantId),
      JSON.stringify(session),
      'EX',
      SESSION_TTL_SECONDS,
    );
    this.logger.log(`US Tow Dispatch API session stored for tenant ${tenantId} (${baseUrl})`);
  }

  async scrapeAllActiveJobs(tenantId: string): Promise<ActiveJob[]> {
    const rawSession = await this.redis.get(this.sessionKey(tenantId));
    if (!rawSession) {
      throw new SessionExpiredException(`US Tow Dispatch session missing for tenant ${tenantId}`);
    }

    let session: UstdSessionPayload;
    try {
      session = JSON.parse(rawSession) as UstdSessionPayload;
    } catch {
      throw new SessionExpiredException(`US Tow Dispatch session corrupted for tenant ${tenantId}`);
    }
    if (!session.baseUrl || !session.apiKey) {
      throw new SessionExpiredException(`US Tow Dispatch session incomplete for tenant ${tenantId}`);
    }

    const [activePages, terminalPages, driverMap] = await Promise.all([
      Promise.all(
        ACTIVE_USTD_STATUSES.map((status) =>
          this.listJobsByStatus(session.baseUrl, session.apiKey, status, 100),
        ),
      ),
      Promise.all(
        TERMINAL_USTD_STATUSES.map((status) =>
          this.listJobsByStatus(session.baseUrl, session.apiKey, status, 50),
        ),
      ),
      this.loadDriverMap(session.baseUrl, session.apiKey),
    ]);

    const seenIds = new Set<string>();
    const allRawJobs: UstdPublicJob[] = [];
    for (const group of [...activePages, ...terminalPages]) {
      for (const job of group) {
        if (!job?.id || seenIds.has(job.id)) continue;
        seenIds.add(job.id);
        allRawJobs.push(job);
      }
    }

    const customerIds = Array.from(
      new Set(allRawJobs.map((j) => j.customerId).filter((id): id is string => Boolean(id))),
    );
    const customerMap = await this.loadCustomerMap(
      tenantId,
      session.baseUrl,
      session.apiKey,
      customerIds,
    );

    const activeJobs: ActiveJob[] = allRawJobs.map((job) => {
      const customer = job.customerId ? customerMap.get(job.customerId) : undefined;
      const driverName = job.assignedDriverId ? (driverMap.get(job.assignedDriverId) ?? '') : '';
      return {
        jobId: (job.jobNumber ?? '').trim() || job.id,
        ustdJobId: job.id,
        customerName: (customer?.name ?? '').trim(),
        customerPhone: normalizeUstdPhone(customer?.phone),
        email: (customer?.email ?? '').trim() || undefined,
        vehicle: '',
        status: job.status,
        driverName,
        eta: '',
        pickup: (job.pickupAddress ?? '').trim(),
        destination: (job.dropoffAddress ?? '').trim(),
        serviceType: (job.serviceType ?? '').trim() || undefined,
        lastUpdated: job.updatedAt || job.createdAt || new Date().toISOString(),
      };
    });

    await this.redis.set(
      this.jobsCacheKey(tenantId),
      JSON.stringify(activeJobs),
      'EX',
      JOBS_CACHE_TTL_SECONDS,
    );

    return activeJobs;
  }

  private async listJobsByStatus(
    baseUrl: string,
    apiKey: string,
    status: string,
    limit: number,
  ): Promise<UstdPublicJob[]> {
    const page = await this.fetchJson<UstdCursorPage<UstdPublicJob>>(
      `${baseUrl}/v1/jobs?status=${encodeURIComponent(status)}&limit=${limit}`,
      apiKey,
    );
    return Array.isArray(page.data) ? page.data : [];
  }

  private async loadDriverMap(baseUrl: string, apiKey: string): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    try {
      const page = await this.fetchJson<UstdCursorPage<UstdPublicDriver>>(
        `${baseUrl}/v1/drivers?limit=100`,
        apiKey,
      );
      for (const d of page.data ?? []) {
        const fullName = [d.firstName, d.lastName].filter(Boolean).join(' ').trim();
        if (d.id && fullName) map.set(d.id, fullName);
      }
    } catch (err) {
      // Missing drivers:read scope should not stop job polling.
      this.logger.warn(`US Tow Dispatch driver lookup skipped: ${(err as Error).message}`);
    }
    return map;
  }

  private async loadCustomerMap(
    tenantId: string,
    baseUrl: string,
    apiKey: string,
    customerIds: string[],
  ): Promise<Map<string, UstdPublicCustomer>> {
    const map = new Map<string, UstdPublicCustomer>();
    if (customerIds.length === 0) return map;

    const toFetch: string[] = [];
    for (const id of customerIds) {
      const cached = await this.redis.get(this.customerCacheKey(tenantId, id)).catch(() => null);
      if (cached) {
        try {
          map.set(id, JSON.parse(cached) as UstdPublicCustomer);
          continue;
        } catch {
          // fall through to fetch
        }
      }
      toFetch.push(id);
    }

    const concurrency = 5;
    for (let i = 0; i < toFetch.length; i += concurrency) {
      const batch = toFetch.slice(i, i + concurrency);
      await Promise.all(
        batch.map(async (id) => {
          try {
            const customer = await this.fetchJson<UstdPublicCustomer>(
              `${baseUrl}/v1/customers/${encodeURIComponent(id)}`,
              apiKey,
            );
            if (customer?.id) {
              map.set(id, customer);
              await this.redis
                .set(
                  this.customerCacheKey(tenantId, id),
                  JSON.stringify(customer),
                  'EX',
                  CUSTOMER_CACHE_TTL_SECONDS,
                )
                .catch(() => undefined);
            }
          } catch (err) {
            // Missing customers:read scope or 404 should not fail the whole poll.
            this.logger.warn(
              `US Tow Dispatch customer ${id} lookup skipped: ${(err as Error).message}`,
            );
          }
        }),
      );
    }

    return map;
  }

  private async fetchJson<T>(url: string, apiKey: string): Promise<T> {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (res.status === 401) {
      throw new SessionExpiredException('US Tow Dispatch API key rejected (401 Unauthorized)');
    }
    if (res.status === 403) {
      throw new Error('US Tow Dispatch API key lacks required scope (403 Forbidden)');
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`US Tow Dispatch API error ${res.status}: ${detail.slice(0, 200)}`);
    }
    return (await res.json()) as T;
  }

  private sessionKey(tenantId: string): string {
    return `session:us_tow_dispatch:${tenantId}`;
  }

  private jobsCacheKey(tenantId: string): string {
    return `jobs:us_tow_dispatch:${tenantId}`;
  }

  private customerCacheKey(tenantId: string, customerId: string): string {
    return `ustd:customer:${tenantId}:${customerId}`;
  }
}
