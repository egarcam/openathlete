import { describe, expect, it } from 'vitest';

import {
  garminPersonalMetricsSyncSchema,
  garminPersonalSyncSchema,
} from './garmin-personal.dto';

describe('independent activity and wellness history bounds', () => {
  it('accepts a 366-day leap year for activities while keeping wellness bounded at 28 days', () => {
    const year = { startDate: '2020-01-01', endDate: '2020-12-31' };
    expect(garminPersonalSyncSchema.safeParse(year).success).toBe(true);
    expect(garminPersonalMetricsSyncSchema.safeParse(year).success).toBe(false);
    expect(
      garminPersonalMetricsSyncSchema.safeParse({
        startDate: '2020-01-01',
        endDate: '2020-01-28',
      }).success,
    ).toBe(true);
    expect(
      garminPersonalMetricsSyncSchema.safeParse({
        startDate: '2020-01-01',
        endDate: '2020-01-29',
      }).success,
    ).toBe(false);
    expect(
      garminPersonalSyncSchema.safeParse({
        startDate: '2020-01-01',
        endDate: '2021-01-01',
      }).success,
    ).toBe(false);
  });
  it('rejects malformed/inverted dates and keeps the UTC activity end bound separate from owner-local wellness', () => {
    for (const schema of [
      garminPersonalSyncSchema,
      garminPersonalMetricsSyncSchema,
    ]) {
      expect(
        schema.safeParse({ startDate: '2020-02-30', endDate: '2020-03-01' })
          .success,
      ).toBe(false);
      expect(
        schema.safeParse({ startDate: '2020-03-01', endDate: '2020-02-29' })
          .success,
      ).toBe(false);
    }
    const future = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    expect(
      garminPersonalSyncSchema.safeParse({ startDate: future, endDate: future })
        .success,
    ).toBe(false);
    // The wellness service validates this against the owner's actual time zone.
    expect(
      garminPersonalMetricsSyncSchema.safeParse({
        startDate: future,
        endDate: future,
      }).success,
    ).toBe(true);
  });
});
