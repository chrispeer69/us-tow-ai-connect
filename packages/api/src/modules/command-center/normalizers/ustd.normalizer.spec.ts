import { describe, expect, it } from 'vitest';
import { UstdNormalizer, mapUstdStatus } from './ustd.normalizer';

describe('UstdNormalizer', () => {
  it('maps every USTD job status to UnifiedJobStatus', () => {
    expect(mapUstdStatus('quote')).toBe('new');
    expect(mapUstdStatus('new')).toBe('new');
    expect(mapUstdStatus('dispatched')).toBe('assigned');
    expect(mapUstdStatus('enroute')).toBe('en_route');
    expect(mapUstdStatus('on_scene')).toBe('on_scene');
    expect(mapUstdStatus('in_progress')).toBe('in_tow');
    expect(mapUstdStatus('destination_arrival')).toBe('in_tow');
    expect(mapUstdStatus('completed')).toBe('completed');
    expect(mapUstdStatus('cancelled')).toBe('canceled');
    expect(mapUstdStatus('goa')).toBe('canceled');
  });

  it('normalizes an ActiveJob with source us_tow_dispatch', () => {
    const normalizer = new UstdNormalizer();
    const out = normalizer.normalize('tenant-1', {
      jobId: 'TD-2026-0099',
      ustdJobId: 'uuid-99',
      customerName: 'Alex Rivera',
      customerPhone: '+16145550199',
      email: 'alex@example.com',
      vehicle: '2022 Honda Accord',
      status: 'in_progress',
      driverName: 'Mike Ross',
      eta: '',
      pickup: '10 Main St',
      destination: '50 Oak Ave',
      serviceType: 'tow',
      lastUpdated: '2026-11-24T00:00:00Z',
    });

    expect(out.source).toBe('us_tow_dispatch');
    expect(out.sourceJobId).toBe('TD-2026-0099');
    expect(out.status).toBe('in_tow');
    expect(out.callerPhone).toBe('+16145550199');
    expect(out.callerName).toBe('Alex Rivera');
    expect(out.sourcePayload).toMatchObject({
      driverName: 'Mike Ross',
      email: 'alex@example.com',
      ustdJobId: 'uuid-99',
      status_raw: 'in_progress',
    });
  });
});
