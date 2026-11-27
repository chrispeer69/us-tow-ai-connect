import { Injectable } from '@nestjs/common';
import type { ActiveJob } from '../../adapters/adapter.interface';
import type { AdapterNormalizer, UnifiedJobInput, UnifiedJobStatus } from './types';
import { parseVehicleString } from './vehicle-parse';

/**
 * Exact mapping from US Tow Dispatch (`@ustowdispatch/shared` jobStatusValues)
 * to US Tow AI-Connect `UnifiedJobStatus`.
 */
export function mapUstdStatus(raw: string | null | undefined): UnifiedJobStatus {
  switch ((raw ?? '').trim().toLowerCase()) {
    case 'quote':
    case 'new':
      return 'new';
    case 'dispatched':
      return 'assigned';
    case 'enroute':
    case 'en_route':
      return 'en_route';
    case 'on_scene':
      return 'on_scene';
    case 'in_progress':
    case 'destination_arrival':
      return 'in_tow';
    case 'completed':
      return 'completed';
    case 'cancelled':
    case 'canceled':
    case 'goa':
      return 'canceled';
    default:
      return 'new';
  }
}

@Injectable()
export class UstdNormalizer implements AdapterNormalizer {
  public readonly source = 'us_tow_dispatch' as const;

  normalize(tenantId: string, job: ActiveJob): UnifiedJobInput {
    const vehicle = parseVehicleString(job.vehicle);
    return {
      tenantId,
      source: 'us_tow_dispatch',
      sourceJobId: String(job.jobId || job.ustdJobId || `${job.customerPhone}|${job.customerName}`),
      sourcePayload: {
        ...(job as unknown as Record<string, unknown>),
        status_raw: job.status,
      },
      status: mapUstdStatus(job.status),
      callerPhone: job.customerPhone || null,
      callerName: job.customerName || null,
      vehicleYear: vehicle.year,
      vehicleMake: vehicle.make,
      vehicleModel: vehicle.model,
      vehicleColor: vehicle.color,
      pickupAddress: job.pickup || null,
      pickupLat: job.latitude || null,
      pickupLng: job.longitude || null,
      dropoffAddress: job.destination || null,
      serviceType: job.serviceType || null,
      priority: 'normal',
      etaMinutes: null,
    };
  }
}
