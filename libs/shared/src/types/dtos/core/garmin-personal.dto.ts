import { z } from 'zod';

import { excludedSportsSchema } from './provider-preferences.dto';

const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return (
      Number.isFinite(parsed.getTime()) &&
      parsed.toISOString().slice(0, 10) === value
    );
  });
export const garminPersonalPreferencesSchema = z
  .object({
    activities: z.boolean(),
    metrics: z.boolean().optional(),
    automatic: z.boolean(),
    /** Sports left out of the activity import; omitted keeps the current */
    excludedSports: excludedSportsSchema.optional(),
  })
  .strict();
export const connectGarminPersonalSchema = garminPersonalPreferencesSchema
  .extend({
    apiKey: z
      .string()
      .trim()
      .min(8)
      .max(4096)
      .regex(/^[^\s\r\n]+$/),
  })
  .strict();
const personalDateRange = z.object({ startDate: date, endDate: date }).strict();
export const garminPersonalMetricsSyncSchema = personalDateRange.refine(
  ({ startDate, endDate }) => {
    const days = (Date.parse(endDate) - Date.parse(startDate)) / 86400000;
    return days >= 0 && days < 28;
  },
  { message: 'Choose up to 28 calendar days for wellness' },
);
// Wellness's last allowed date is checked in the owner's timezone by its service.
// Activity history has a separate cap and is tiled into 28-day provider searches.
export const garminPersonalSyncSchema = personalDateRange.refine(
  ({ startDate, endDate }) => {
    const days = (Date.parse(endDate) - Date.parse(startDate)) / 86400000;
    return (
      days >= 0 &&
      days <= 365 &&
      endDate <= new Date().toISOString().slice(0, 10)
    );
  },
  { message: 'Choose up to 366 calendar days ending today or earlier' },
);
export type GarminPersonalPreferences = z.infer<
  typeof garminPersonalPreferencesSchema
>;
export type ConnectGarminPersonal = z.infer<typeof connectGarminPersonalSchema>;
export type GarminPersonalSync = z.infer<typeof garminPersonalSyncSchema>;
/** Activity sync response: queued is false when an existing import prevents new work. */
export const garminPersonalSyncResponseSchema = z
  .object({ queued: z.boolean() })
  .strict();
export type GarminPersonalSyncResponse = z.infer<
  typeof garminPersonalSyncResponseSchema
>;
export const garminPersonalResultSchema = z
  .object({
    imported: z.number().int().nonnegative(),
    matched: z.number().int().nonnegative(),
    // Older persisted results predate terminal unsupported-file receipts.
    skipped: z.number().int().nonnegative().default(0),
    /** Left out by the sport filter; older results predate it */
    filtered: z.number().int().nonnegative().default(0),
    needsReview: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
    truncated: z.boolean(),
  })
  .strict();
export const garminPersonalStatusSchema = z
  .object({
    connected: z.boolean(),
    /** Server deadline; optional for clients talking to older releases. */
    activeUntil: z.string().datetime().nullable().optional(),
    preferences: garminPersonalPreferencesSchema,
    status: z.enum([
      'disconnected',
      'idle',
      'queued',
      'running',
      'completed',
      'partial',
      'failed',
      'key_required',
    ]),
    error: z.string().nullable(),
    lastSyncedAt: z.string().datetime().nullable(),
    result: garminPersonalResultSchema.nullable(),
  })
  .strict();
export type GarminPersonalResult = z.infer<typeof garminPersonalResultSchema>;
export type GarminPersonalStatus = z.infer<typeof garminPersonalStatusSchema>;

export const garminPersonalMetricsResultSchema = z.object({
  imported: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
  preserved: z.number().int().nonnegative(),
  missing: z.number().int().nonnegative(),
  warnings: z.array(
    z.enum([
      'sleep',
      'heartRate',
      'hrv',
      'bodyBattery',
      'daily',
      'maxmet',
      'weight',
    ]),
  ),
});
export type GarminPersonalMetricsResult = z.infer<
  typeof garminPersonalMetricsResultSchema
>;
export const garminPersonalMetricsStatusSchema = z.object({
  // Lets clients notice a repeated or automatic pull even when its counts match.
  batchId: z.string().nullable().optional(),
  recalculating: z.boolean().optional(),
  status: z.enum([
    'idle',
    'queued',
    'running',
    'completed',
    'partial',
    'failed',
  ]),
  startDate: date.nullable(),
  endDate: date.nullable(),
  days: z.number().int().nonnegative(),
  completed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  error: z.string().nullable(),
  result: garminPersonalMetricsResultSchema,
  tasks: z.array(
    z.object({
      date,
      status: z.enum(['queued', 'running', 'completed', 'partial', 'failed']),
      error: z.string().nullable(),
    }),
  ),
});
export type GarminPersonalMetricsStatus = z.infer<
  typeof garminPersonalMetricsStatusSchema
>;

export const garminPersonalImportStateSchema = z.enum([
  'queued',
  'running',
  'waiting',
  'completed',
  'partial',
  'failed',
  'cancelled',
]);
export const garminPersonalImportReasonSchema = z.enum([
  'unavailable',
  'rate_limited',
  'key_required',
  'access_denied',
  'not_found',
  'invalid_payload',
  'application_fix',
  'unsupported',
  'matching_review',
  'processing_pending',
  'truncated',
  'cancelled',
]);
export type GarminPersonalImportReason = z.infer<
  typeof garminPersonalImportReasonSchema
>;
export const garminPersonalImportTaskSchema = z.object({
  id: z.number().int().positive(),
  provider: z.literal('GARMIN'),
  canResume: z.boolean().optional(),
  startDate: date,
  endDate: date,
  status: garminPersonalImportStateSchema,
  attempts: z.number().int().nonnegative(),
  nextRetryAt: z.string().datetime().nullable(),
  error: garminPersonalImportReasonSchema.nullable(),
  createdAt: z.string().datetime(),
  result: garminPersonalResultSchema,
  windows: z.array(
    z.object({
      startDate: date,
      endDate: date,
      status: z.enum(['queued', 'running', 'completed']),
      attempts: z.number().int().nonnegative(),
    }),
  ),
  incidentCount: z.number().int().nonnegative(),
  incidents: z.array(
    z.object({
      id: z.number().int().positive(),
      externalId: z.string(),
      name: z.string(),
      reason: garminPersonalImportReasonSchema,
      stage: z.enum([
        'download',
        'parse',
        'store',
        'processing',
        'matching',
        'search',
      ]),
      retryable: z.boolean(),
      attempts: z.number().int().nonnegative(),
      fingerprint: z.string().nullable(),
      ruleVersion: z.string(),
      resolvedAt: z.string().datetime().nullable(),
    }),
  ),
});
export type GarminPersonalImportTask = z.infer<
  typeof garminPersonalImportTaskSchema
>;
export const garminPersonalImportHistorySchema = z.object({
  tasks: z.array(garminPersonalImportTaskSchema),
  hasMore: z.boolean(),
});
export type GarminPersonalImportHistory = z.infer<
  typeof garminPersonalImportHistorySchema
>;

export const garminPersonalIncidentStageSchema = z.enum([
  'download',
  'parse',
  'store',
  'matching',
  'processing',
]);
export const garminPersonalIncidentReasonSchema = z.enum([
  'access_denied',
  'not_found',
  'rate_limited',
  'unavailable',
  'invalid_response',
  'fit_invalid',
  'fit_not_activity',
  'fit_multisport_unsupported',
  'fit_limit',
  'download_failed',
  'parse_failed',
  'store_failed',
  'matching_review',
  'processing_pending',
]);
export type GarminPersonalIncidentStage = z.infer<
  typeof garminPersonalIncidentStageSchema
>;
export type GarminPersonalIncidentReason = z.infer<
  typeof garminPersonalIncidentReasonSchema
>;
export const garminPersonalIncidentSchema = z.object({
  id: z.number().int().positive(),
  externalId: z.string().max(64),
  name: z.string().max(500),
  windowStart: date,
  windowEnd: date,
  stage: garminPersonalIncidentStageSchema,
  reason: garminPersonalIncidentReasonSchema,
  occurrences: z.number().int().positive(),
  firstSeenAt: z.string().datetime(),
  lastSeenAt: z.string().datetime(),
  resolvedAt: z.string().datetime().nullable(),
});
export type GarminPersonalIncident = z.infer<
  typeof garminPersonalIncidentSchema
>;
export const garminPersonalIncidentsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10000).default(1),
});
export const garminPersonalIncidentsSchema = z.object({
  incidents: z.array(garminPersonalIncidentSchema),
  total: z.number().int().nonnegative(),
  pageSize: z.number().int().positive(),
});
export type GarminPersonalIncidents = z.infer<
  typeof garminPersonalIncidentsSchema
>;
