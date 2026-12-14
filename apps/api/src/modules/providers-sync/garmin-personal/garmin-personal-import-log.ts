import {
  GarminPersonalImportReason,
  GarminPersonalResult,
  garminPersonalImportHistorySchema,
} from '@openathlete/shared';

import { PrismaService } from '../../prisma/services/prisma.service';
import { GarminPersonalError } from './garmin-personal-client';

// Bump when a compatible parser/validation fix can reconsider quarantined files.
export const PERSONAL_IMPORT_RULE_VERSION = 'fit-import-1';
export type ImportOutcome =
  'imported' | 'matched' | 'skipped' | 'review' | 'failed' | 'window';
export class PersonalImportFailure extends Error {
  constructor(
    readonly reason: GarminPersonalImportReason,
    readonly stage: 'download' | 'parse' | 'store',
    readonly retryable: boolean,
    readonly fingerprint: string | null = null,
  ) {
    super(reason);
  }
}
export const importFailure = (error: unknown): PersonalImportFailure => {
  if (error instanceof PersonalImportFailure) return error;
  if (error instanceof GarminPersonalError) {
    if (error.code === 'access_denied' || error.code === 'not_found')
      return new PersonalImportFailure(error.code, 'download', false);
    if (error.code === 'invalid_response')
      return new PersonalImportFailure('invalid_payload', 'download', true);
  }
  return new PersonalImportFailure('unavailable', 'store', true);
};
const day = (date: Date) => date.toISOString().slice(0, 10);
const empty = (): GarminPersonalResult => ({
  imported: 0,
  matched: 0,
  skipped: 0,
  filtered: 0,
  needsReview: 0,
  failed: 0,
  pending: 0,
  truncated: false,
});

/** Durable outcomes are independent of BullMQ retention and activity receipts. */
export class GarminPersonalImportLog {
  constructor(private readonly prisma: PrismaService) {}

  async result(taskId: number) {
    const result = empty();
    const groups = await this.prisma.garminPersonalImportEntry.groupBy({
      by: ['outcome', 'reason', 'resolvedAt', 'stage'],
      where: { taskId },
      _count: true,
    });
    for (const group of groups) this.addResult(result, group);
    return result;
  }

  private addResult(
    result: GarminPersonalResult,
    group: {
      outcome: string;
      reason: string | null;
      stage: string | null;
      resolvedAt: Date | null;
      _count: number;
    },
  ) {
    const count = group._count;
    if (group.outcome === 'imported') result.imported += count;
    if (group.outcome === 'matched') result.matched += count;
    if (group.outcome === 'skipped') {
      if (group.stage === 'filter') result.filtered += count;
      else result.skipped += count;
    }
    if (group.outcome === 'review') result.needsReview += count;
    if (group.outcome === 'failed') result.failed += count;
    if (!group.resolvedAt && group.reason === 'processing_pending')
      result.pending += count;
    if (!group.resolvedAt && group.reason === 'truncated')
      result.truncated = true;
  }

  async record(
    taskId: number,
    version: number,
    input: {
      externalId: string;
      name: string;
      outcome: ImportOutcome;
      reason?: GarminPersonalImportReason;
      stage?: string;
      retryable?: boolean;
      fingerprint?: string | null;
    },
  ) {
    // Same advisory lock as disconnect/consent changes. A late response cannot
    // resurrect a cancelled import or overwrite its audit with a success.
    await this.prisma.$transaction(async (tx) => {
      const task = await tx.garminPersonalImportTask.findUnique({
        where: { id: taskId },
        include: { connection: { select: { athleteId: true } } },
      });
      if (!task) return;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(72468, ${task.connection.athleteId}::integer)`;
      const live = await tx.garminPersonalImportTask.findFirst({
        where: {
          id: taskId,
          version,
          status: 'running',
          connection: {
            version,
            encryptedCredentials: { not: null },
            activities: true,
          },
        },
      });
      if (!live) return;
      const where = {
        taskId_externalId: { taskId, externalId: input.externalId },
      };
      const previous = await tx.garminPersonalImportEntry.findUnique({ where });
      const reason = input.reason ?? previous?.reason ?? null;
      const data = {
        name: input.name.slice(0, 500),
        outcome:
          previous?.outcome === 'imported' && input.outcome === 'matched'
            ? 'imported'
            : input.outcome,
        reason,
        stage: input.stage ?? 'store',
        retryable: input.retryable ?? false,
        fingerprint: input.fingerprint ?? previous?.fingerprint ?? null,
        ruleVersion: PERSONAL_IMPORT_RULE_VERSION,
        resolvedAt: input.reason
          ? null
          : previous?.reason
            ? (previous.resolvedAt ?? new Date())
            : null,
      };
      await tx.garminPersonalImportEntry.upsert({
        where,
        create: { taskId, externalId: input.externalId, ...data },
        update: { ...data, attempts: { increment: 1 } },
      });
    });
  }

  blocked(connectionId: number, externalId: string) {
    return this.prisma.garminPersonalImportEntry.findFirst({
      where: {
        externalId,
        outcome: 'failed',
        reason: 'application_fix',
        retryable: false,
        resolvedAt: null,
        ruleVersion: PERSONAL_IMPORT_RULE_VERSION,
        task: { connectionId },
      },
      orderBy: { updatedAt: 'desc' },
    });
  }

  async history(athleteId: number) {
    const rows = await this.prisma.garminPersonalImportTask.findMany({
      where: { connection: { athleteId } },
      orderBy: { id: 'desc' },
      take: 26,
      include: {
        windows: { orderBy: { position: 'asc' } },
        entries: {
          where: { reason: { not: null } },
          orderBy: { id: 'desc' },
          take: 100,
        },
        _count: { select: { entries: { where: { reason: { not: null } } } } },
      },
    });
    const results = new Map(rows.map((task) => [task.id, empty()]));
    const groups = await this.prisma.garminPersonalImportEntry.groupBy({
      by: [
        'taskId',
        'outcome',
        'reason',
        'stage',
        'resolvedAt',
        'retryable',
        'ruleVersion',
      ],
      where: { taskId: { in: rows.map((task) => task.id) } },
      _count: true,
    });
    const eligible = new Set<number>();
    for (const group of groups) {
      this.addResult(results.get(group.taskId)!, group);
      if (
        !group.resolvedAt &&
        (group.retryable ||
          (group.reason === 'application_fix' &&
            group.ruleVersion !== PERSONAL_IMPORT_RULE_VERSION))
      )
        eligible.add(group.taskId);
    }
    return garminPersonalImportHistorySchema.parse({
      hasMore: rows.length > 25,
      tasks: rows.slice(0, 25).map((task) => ({
        id: task.id,
        provider: 'GARMIN',
        canResume:
          ['failed', 'partial', 'cancelled'].includes(task.status) &&
          (task.windows.some((w) => w.status !== 'completed') ||
            eligible.has(task.id)),
        startDate: day(task.startDate),
        endDate: day(task.endDate),
        status: task.status,
        attempts: task.attempts,
        nextRetryAt: task.nextRetryAt?.toISOString() ?? null,
        error: task.error,
        createdAt: task.createdAt.toISOString(),
        result: results.get(task.id),
        windows: task.windows.map((w) => ({
          startDate: day(w.startDate),
          endDate: day(w.endDate),
          status: w.status,
          attempts: w.attempts,
        })),
        incidentCount: task._count.entries,
        incidents: task.entries.map((e) => ({
          id: e.id,
          externalId: e.externalId,
          name: e.name,
          reason: e.reason,
          stage: e.stage,
          retryable: e.retryable,
          attempts: e.attempts,
          fingerprint: e.fingerprint,
          ruleVersion: e.ruleVersion,
          resolvedAt: e.resolvedAt?.toISOString() ?? null,
        })),
      })),
    });
  }
}
