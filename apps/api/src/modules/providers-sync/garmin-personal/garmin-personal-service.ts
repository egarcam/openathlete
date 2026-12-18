import AdmZip from 'adm-zip';
import { Queue } from 'bullmq';
import { createHash, randomUUID } from 'node:crypto';

import { InjectQueue } from '@nestjs/bullmq';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  forwardRef,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';

import { GarminPersonalConnection, Prisma } from '@openathlete/database';
import {
  ApiEnvSchemaType,
  ConnectGarminPersonal,
  GarminPersonalPreferences,
  GarminPersonalResult,
  GarminPersonalStatus,
  GarminPersonalSync,
  GarminPersonalSyncResponse,
  MAX_ACTIVITY_FILE_BYTES,
  garminPersonalStatusSchema,
  isSportExcluded,
} from '@openathlete/shared';

import { CoachActivityNoticeEvent } from '../../../events/coach-activity-notice.event';
import { prepareManualFit } from '../../core/helpers/manual-fit-import';
import { FitParserStrategy } from '../../core/helpers/strategies/fit-parser.strategy';
import { PrismaService } from '../../prisma/services/prisma.service';
import { QueueService } from '../../queue/queue.service';
import { GarminPersonalCipher } from './garmin-personal-cipher';
import {
  GarminPersonalClient,
  GarminPersonalError,
  PersonalCredentials,
} from './garmin-personal-client';
import {
  GarminPersonalImportLog,
  PERSONAL_IMPORT_RULE_VERSION,
  PersonalImportFailure,
  importFailure,
} from './garmin-personal-import-log';

export const PERSONAL_QUEUE = 'garmin-personal-sync';
export const PERSONAL_QUEUE_TTL_MS = 5 * 60000;
export interface PersonalJob extends GarminPersonalSync {
  connectionId: number;
  version: number;
  taskId?: number;
  /** The hourly sync: what it creates is new. Manual ranges are history */
  automatic?: boolean;
}
const emptyResult = (): GarminPersonalResult => ({
  imported: 0,
  matched: 0,
  skipped: 0,
  filtered: 0,
  needsReview: 0,
  failed: 0,
  pending: 0,
  truncated: false,
});
const defaults = {
  activities: false,
  metrics: false,
  automatic: false,
  excludedSports: [],
};
/** Receipt of an activity the sport filter left out, until it changes */
const SPORT_EXCLUDED = 'SPORT_EXCLUDED';
const json = (value: unknown) => value as Prisma.InputJsonValue;

export function extractPersonalFit(zipBytes: Buffer): Buffer {
  try {
    const entries = new AdmZip(zipBytes)
      .getEntries()
      .filter((v) => !v.isDirectory);
    const fits = entries.filter((v) => /\.fit$/i.test(v.entryName));
    if (
      entries.length > 16 ||
      fits.length !== 1 ||
      fits[0].header.size > MAX_ACTIVITY_FILE_BYTES
    )
      throw new Error();
    // No filesystem extraction, no trusting archive paths, bounded uncompressed FIT size.
    const fit = fits[0].getData();
    if (!fit.length || fit.length > MAX_ACTIVITY_FILE_BYTES) throw new Error();
    return fit;
  } catch {
    throw new GarminPersonalError('invalid_response');
  }
}

/** Garmin's activity search is proven for windows of at most 28 calendar
 * days; longer imports walk the whole range as consecutive windows, oldest
 * first, so a multi-year backfill reuses the same bounded request shape.
 * Windows are contiguous (no overlap), assuming Garmin's date filter is
 * inclusive of both bounds on the activity start date; the per-activity
 * (connectionId, externalId) dedup absorbs any boundary duplicate. On a long
 * backfill a transient Garmin 429 fails the run, but BullMQ retries it and
 * the dedup keeps the retry idempotent. */
export const PERSONAL_SYNC_WINDOW_DAYS = 28;
export function syncWindows(
  startDate: string,
  endDate: string,
  windowDays = PERSONAL_SYNC_WINDOW_DAYS,
): Array<{ startDate: string; endDate: string }> {
  const windows: Array<{ startDate: string; endDate: string }> = [];
  const end = Date.parse(`${endDate}T00:00:00Z`);
  const span = (windowDays - 1) * 86400000;
  let cursor = Date.parse(`${startDate}T00:00:00Z`);
  while (cursor <= end) {
    const windowEnd = Math.min(cursor + span, end);
    windows.push({
      startDate: new Date(cursor).toISOString().slice(0, 10),
      endDate: new Date(windowEnd).toISOString().slice(0, 10),
    });
    cursor = windowEnd + 86400000;
  }
  return windows;
}

@Injectable()
export class GarminPersonalService {
  private readonly cipher: GarminPersonalCipher;
  constructor(
    private readonly prisma: PrismaService,
    private readonly client: GarminPersonalClient,
    private readonly config: ConfigService<ApiEnvSchemaType, true>,
    @Optional()
    @InjectQueue(PERSONAL_QUEUE)
    private readonly jobs: Queue<PersonalJob> | undefined,
    @Inject(forwardRef(() => QueueService))
    private readonly processing: QueueService,
    @Optional() private readonly emitter?: EventEmitter2,
  ) {
    this.imports = new GarminPersonalImportLog(prisma);
    this.cipher = new GarminPersonalCipher(config.getOrThrow('HASH_PEPPER'));
  }

  private readonly imports: GarminPersonalImportLog;

  private async athlete(userId: number) {
    const athlete = await this.prisma.athlete.findUnique({
      where: { userId },
      select: { athleteId: true },
    });
    if (!athlete) throw new ForbiddenException();
    return athlete.athleteId;
  }
  private activeUntil(c: GarminPersonalConnection | null): Date | null {
    if (!c) return null;
    if (c.leaseUntil && c.leaseUntil.getTime() > Date.now())
      return c.leaseUntil;
    if (c.status === 'queued') {
      const deadline = new Date(
        (c.queuedAt ?? c.updatedAt).getTime() + PERSONAL_QUEUE_TTL_MS,
      );
      if (deadline.getTime() > Date.now()) return deadline;
    }
    return null;
  }
  private async recoverStale(
    tx: Prisma.TransactionClient,
    c: GarminPersonalConnection,
  ) {
    if (!['queued', 'running'].includes(c.status) || this.activeUntil(c))
      return c;
    // Match the whole lease snapshot: a heartbeat/claim racing this write wins
    // rather than being erased. Bumping version invalidates abandoned jobs.
    await tx.garminPersonalConnection.updateMany({
      where: {
        id: c.id,
        version: c.version,
        status: c.status,
        leaseId: c.leaseId,
        leaseUntil: c.leaseUntil,
        queuedAt: c.queuedAt,
        updatedAt: c.updatedAt,
      },
      data: {
        status: 'failed',
        error: 'unavailable',
        version: { increment: 1 },
        leaseId: null,
        leaseUntil: null,
        queuedAt: null,
      },
    });
    return tx.garminPersonalConnection.findUniqueOrThrow({
      where: { id: c.id },
    });
  }
  private async readConnection(athleteId: number) {
    const observed = await this.prisma.garminPersonalConnection.findUnique({
      where: { athleteId },
    });
    // Normal status polling must not wait on a large activity write's lock.
    if (
      !observed ||
      !['queued', 'running'].includes(observed.status) ||
      this.activeUntil(observed)
    )
      return observed;
    return this.prisma.$transaction(async (tx) => {
      await this.lock(tx, athleteId);
      const c = await tx.garminPersonalConnection.findUnique({
        where: { athleteId },
      });
      return c ? this.recoverStale(tx, c) : null;
    });
  }
  private statusOf(c: GarminPersonalConnection | null): GarminPersonalStatus {
    return garminPersonalStatusSchema.parse({
      connected: !!c?.encryptedCredentials,
      activeUntil: this.activeUntil(c)?.toISOString() ?? null,
      preferences: c
        ? {
            activities: c.activities,
            metrics: c.metrics,
            automatic: c.automatic,
            excludedSports: c.excludedSports,
          }
        : defaults,
      status: c?.status ?? 'disconnected',
      error: c?.error ?? null,
      lastSyncedAt: c?.lastSyncedAt?.toISOString() ?? null,
      result: c?.result ?? null,
    });
  }
  async status(userId: number) {
    return this.statusOf(await this.readConnection(await this.athlete(userId)));
  }
  async connect(userId: number, dto: ConnectGarminPersonal) {
    const athleteId = await this.athlete(userId);
    let credentials: PersonalCredentials;
    try {
      credentials = await this.client.authorize(dto.apiKey);
      // Validate data access as well as the token; never accept an arbitrary pasted bearer token.
      const profile = await this.client.get(
        credentials,
        '/userprofile-service/userprofile/settings',
      );
      if (!profile || typeof profile !== 'object' || Array.isArray(profile))
        throw new GarminPersonalError('invalid_response');
    } catch (error) {
      throw new BadRequestException(
        error instanceof GarminPersonalError ? error.code : 'unavailable',
      );
    }
    return this.prisma.$transaction(async (tx) => {
      await this.lock(tx, athleteId);
      const values = {
        encryptedCredentials: this.cipher.encrypt(
          athleteId,
          JSON.stringify(credentials),
        ),
        activities: dto.activities,
        ...(dto.metrics !== undefined ? { metrics: dto.metrics } : {}),
        automatic: dto.automatic,
        ...(dto.excludedSports !== undefined
          ? { excludedSports: dto.excludedSports }
          : {}),
        status: 'idle',
        error: null,
        result: Prisma.DbNull,
        leaseId: null,
        leaseUntil: null,
        queuedAt: null,
      };
      const c = await tx.garminPersonalConnection.upsert({
        where: { athleteId },
        create: { athleteId, ...values },
        update: { ...values, version: { increment: 1 } },
      });
      await tx.garminPersonalImportTask.updateMany({
        where: {
          connectionId: c.id,
          status: { in: ['queued', 'running', 'waiting'] },
        },
        data: { status: 'cancelled', error: 'cancelled', nextRetryAt: null },
      });
      await tx.garminPersonalMetricDay.updateMany({
        where: { connectionId: c.id, status: { in: ['queued', 'running'] } },
        data: {
          status: 'failed',
          error: 'cancelled',
          leaseId: null,
          leaseUntil: null,
        },
      });
      return this.statusOf(c);
    });
  }
  async preferences(userId: number, preferences: GarminPersonalPreferences) {
    const athleteId = await this.athlete(userId);
    if (this.activeUntil(await this.readConnection(athleteId)))
      throw new ConflictException('sync_in_progress');
    await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, athleteId);
      let c = await tx.garminPersonalConnection.findUnique({
        where: { athleteId },
      });
      if (!c?.encryptedCredentials || c.status === 'key_required')
        throw new BadRequestException('key_required');
      c = await this.recoverStale(tx, c);
      if (this.activeUntil(c)) throw new ConflictException('sync_in_progress');
      // The conditional write also covers a worker acquiring its lease after
      // this transaction read the connection. Do not invalidate an active job.
      const changed = await tx.garminPersonalConnection.updateMany({
        where: {
          id: c.id,
          version: c.version,
          status: c.status,
          queuedAt: c.queuedAt,
          updatedAt: c.updatedAt,
          OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }],
        },
        data: {
          ...preferences,
          version: { increment: 1 },
          leaseId: null,
          leaseUntil: null,
          queuedAt: null,
          status: 'idle',
          error: null,
        },
      });
      if (!changed.count) throw new ConflictException('sync_in_progress');
      // Activities the old filter left out are looked at again by the next
      // sync, which imports those the new filter lets through
      const excluded = preferences.excludedSports;
      if (
        excluded !== undefined &&
        (excluded.length !== c.excludedSports.length ||
          excluded.some((sport) => !c.excludedSports.includes(sport)))
      )
        await tx.garminPersonalItem.deleteMany({
          where: { connectionId: c.id, skipReason: SPORT_EXCLUDED },
        });
      if (preferences.metrics === false)
        await tx.garminPersonalMetricDay.updateMany({
          where: { connectionId: c.id, status: { in: ['queued', 'running'] } },
          data: {
            status: 'failed',
            error: 'cancelled',
            leaseId: null,
            leaseUntil: null,
          },
        });
    });
    return this.status(userId);
  }
  async disconnect(userId: number) {
    const athleteId = await this.athlete(userId);
    await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, athleteId);
      await tx.garminPersonalMetricDay.updateMany({
        where: {
          connection: { athleteId },
          status: { in: ['queued', 'running'] },
        },
        data: {
          status: 'failed',
          error: 'cancelled',
          leaseId: null,
          leaseUntil: null,
        },
      });
      await tx.garminPersonalImportTask.updateMany({
        where: {
          connection: { athleteId },
          status: { in: ['queued', 'running', 'waiting'] },
        },
        data: { status: 'cancelled', error: 'cancelled', nextRetryAt: null },
      });
      await tx.garminPersonalConnection.updateMany({
        where: { athleteId },
        data: {
          encryptedCredentials: null,
          ...defaults,
          status: 'disconnected',
          version: { increment: 1 },
          leaseId: null,
          leaseUntil: null,
          queuedAt: null,
          error: null,
        },
      });
    });
    return this.status(userId);
  }
  async enqueue(
    userId: number,
    range: GarminPersonalSync,
    automatic = false,
  ): Promise<GarminPersonalSyncResponse> {
    if (!this.jobs) throw new BadRequestException('PROVIDER_NOT_CONFIGURED');
    const athleteId = await this.athlete(userId);
    const c = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, athleteId);
      let c = await tx.garminPersonalConnection.findUnique({
        where: { athleteId },
      });
      if (!c?.encryptedCredentials || c.status === 'key_required')
        throw new BadRequestException('key_required');
      c = await this.recoverStale(tx, c);
      if (!c.activities) throw new BadRequestException('imports_disabled');
      if (this.activeUntil(c)) return null;
      const connection = await tx.garminPersonalConnection.update({
        where: { id: c.id },
        data: {
          version: { increment: 1 },
          status: 'queued',
          queuedAt: new Date(),
          leaseId: null,
          leaseUntil: null,
          error: null,
        },
      });
      const task = await tx.garminPersonalImportTask.create({
        data: {
          connectionId: connection.id,
          version: connection.version,
          startDate: new Date(range.startDate),
          endDate: new Date(range.endDate),
          automatic,
          windows: {
            create: syncWindows(range.startDate, range.endDate).map(
              (window, position) => ({
                position,
                startDate: new Date(window.startDate),
                endDate: new Date(window.endDate),
              }),
            ),
          },
        },
      });
      return { ...connection, importTaskId: task.id };
    });
    if (!c) return { queued: true };
    const jobId = `personal-${c.id}-${c.version}`;
    try {
      await this.jobs.add(
        'pull',
        {
          connectionId: c.id,
          version: c.version,
          taskId: c.importTaskId,
          ...range,
          automatic,
        },
        {
          jobId,
          attempts: 3,
          backoff: { type: 'exponential', delay: 60000 },
          removeOnComplete: { age: 86400, count: 1000 },
          removeOnFail: { age: 604800, count: 1000 },
        },
      );
    } catch {
      await this.prisma.garminPersonalImportTask.updateMany({
        where: { id: c.importTaskId, version: c.version, status: 'queued' },
        data: {
          status: 'queued',
          error: 'unavailable',
          nextRetryAt: new Date(Date.now() + 60000),
        },
      });
      await this.prisma.garminPersonalConnection.updateMany({
        where: { id: c.id, version: c.version, status: 'queued' },
        data: { status: 'failed', queuedAt: null, error: 'unavailable' },
      });
      throw new BadRequestException('unavailable');
    }
    return { queued: true };
  }
  async importHistory(userId: number) {
    const athleteId = await this.athlete(userId);
    const c = await this.readConnection(athleteId);
    if (c)
      await this.prisma.garminPersonalImportTask.updateMany({
        where: {
          connectionId: c.id,
          version: { lt: c.version },
          status: { in: ['queued', 'running', 'waiting'] },
        },
        data: {
          status: 'queued',
          error: 'unavailable',
          nextRetryAt: new Date(),
        },
      });
    return this.imports.history(athleteId);
  }

  async cancelImport(userId: number, taskId: number) {
    const athleteId = await this.athlete(userId);
    await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, athleteId);
      const task = await tx.garminPersonalImportTask.findFirst({
        where: { id: taskId, connection: { athleteId } },
      });
      if (!task) throw new NotFoundException();
      if (!['queued', 'running', 'waiting'].includes(task.status)) return;
      await tx.garminPersonalImportTask.update({
        where: { id: task.id },
        data: { status: 'cancelled', error: 'cancelled', nextRetryAt: null },
      });
      await tx.garminPersonalConnection.updateMany({
        where: { id: task.connectionId, version: task.version },
        data: {
          version: { increment: 1 },
          status: 'idle',
          leaseId: null,
          leaseUntil: null,
          queuedAt: null,
          error: null,
        },
      });
      await tx.garminPersonalImportWindow.updateMany({
        where: { taskId, status: 'running' },
        data: { status: 'queued' },
      });
    });
    return { queued: false };
  }

  async resumeImport(
    userId: number,
    taskId: number,
    automaticRecovery = false,
  ) {
    if (!this.jobs) throw new BadRequestException('PROVIDER_NOT_CONFIGURED');
    const athleteId = await this.athlete(userId);
    const reserved = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, athleteId);
      const task = await tx.garminPersonalImportTask.findFirst({
        where: { id: taskId, connection: { athleteId } },
        include: { windows: true },
      });
      if (!task) throw new NotFoundException();
      let c = await tx.garminPersonalConnection.findUniqueOrThrow({
        where: { id: task.connectionId },
      });
      c = await this.recoverStale(tx, c);
      if (!c.encryptedCredentials || c.status === 'key_required')
        throw new BadRequestException('key_required');
      if (!c.activities) throw new BadRequestException('imports_disabled');
      if (this.activeUntil(c)) throw new ConflictException('sync_in_progress');
      if (
        task.status === 'completed' ||
        (automaticRecovery &&
          !['queued', 'running', 'waiting'].includes(task.status))
      )
        throw new BadRequestException('import_not_retryable');
      if (automaticRecovery && task.dispatches >= 3) {
        await tx.garminPersonalImportTask.update({
          where: { id: task.id },
          data: { status: 'failed', error: 'unavailable', nextRetryAt: null },
        });
        return null;
      }
      const eligible = {
        taskId,
        resolvedAt: null,
        OR: [
          { retryable: true },
          {
            reason: 'application_fix',
            ruleVersion: { not: PERSONAL_IMPORT_RULE_VERSION },
          },
        ],
      };
      if (
        task.windows.every((w) => w.status === 'completed') &&
        !(await tx.garminPersonalImportEntry.count({ where: eligible }))
      )
        throw new BadRequestException('import_not_retryable');
      const connection = await tx.garminPersonalConnection.update({
        where: { id: c.id },
        data: {
          version: { increment: 1 },
          status: 'queued',
          queuedAt: new Date(),
          leaseId: null,
          leaseUntil: null,
          error: null,
        },
      });
      await tx.garminPersonalImportTask.update({
        where: { id: taskId },
        data: {
          version: connection.version,
          status: 'queued',
          error: null,
          nextRetryAt: null,
          dispatches: automaticRecovery ? { increment: 1 } : 1,
        },
      });
      if (!automaticRecovery)
        await tx.garminPersonalImportEntry.updateMany({
          where: eligible,
          data: { retryable: true },
        });
      return { task, connection };
    });
    if (!reserved) return { queued: false };
    const { task, connection } = reserved;
    try {
      await this.jobs.add(
        'pull',
        {
          connectionId: connection.id,
          version: connection.version,
          taskId,
          startDate: task.startDate.toISOString().slice(0, 10),
          endDate: task.endDate.toISOString().slice(0, 10),
          automatic: task.automatic,
        },
        {
          jobId: `personal-${connection.id}-${connection.version}`,
          attempts: 3,
          backoff: { type: 'exponential', delay: 60000 },
          removeOnComplete: { age: 86400, count: 1000 },
          removeOnFail: { age: 604800, count: 1000 },
        },
      );
    } catch {
      await this.prisma.garminPersonalImportTask.updateMany({
        where: { id: taskId, version: connection.version, status: 'queued' },
        data: {
          error: 'unavailable',
          nextRetryAt: new Date(Date.now() + 60000),
        },
      });
      await this.prisma.garminPersonalConnection.updateMany({
        where: {
          id: connection.id,
          version: connection.version,
          status: 'queued',
        },
        data: { status: 'failed', error: 'unavailable', queuedAt: null },
      });
      throw new BadRequestException('unavailable');
    }
    return { queued: true };
  }

  /** Recover only abandoned deliveries, with a separate bounded dispatch budget. */
  async recoverImports() {
    if (this.config.get('GARMIN_PERSONAL_API_ENABLED') !== true) return;
    const now = Date.now();
    const tasks = await this.prisma.garminPersonalImportTask.findMany({
      where: {
        status: { in: ['queued', 'running', 'waiting'] },
        OR: [
          { nextRetryAt: { lt: new Date(now) } },
          {
            status: 'queued',
            nextRetryAt: null,
            updatedAt: { lt: new Date(now - 5 * 60000) },
          },
          { status: 'running', updatedAt: { lt: new Date(now - 25 * 60000) } },
        ],
      },
      orderBy: { updatedAt: 'asc' },
      take: 10,
      include: {
        connection: { include: { athlete: { select: { userId: true } } } },
      },
    });
    for (const task of tasks) {
      try {
        await this.resumeImport(task.connection.athlete.userId, task.id, true);
      } catch {
        /* Sanitized durable state remains available; one account cannot block others. */
      }
    }
  }

  private lock(tx: Prisma.TransactionClient, athleteId: number) {
    return tx.$executeRaw`SELECT pg_advisory_xact_lock(72468, ${athleteId}::integer)`;
  }
  private async current(
    tx: Prisma.TransactionClient,
    c: GarminPersonalConnection,
    kind: 'activities',
  ) {
    await this.lock(tx, c.athleteId);
    const current = await tx.garminPersonalConnection.findUnique({
      where: { id: c.id },
    });
    if (
      !current?.encryptedCredentials ||
      current.version !== c.version ||
      !current[kind]
    )
      throw new GarminPersonalError('key_required');
  }
  private async storeActivity(
    c: GarminPersonalConnection,
    externalId: string,
    name: string,
    fit: ReturnType<typeof prepareManualFit>,
  ) {
    return this.prisma.$transaction(
      async (tx) => {
        await this.current(tx, c, 'activities');
        const identity = { connectionId: c.id, externalId };
        const existing = await tx.garminPersonalItem.findUnique({
          where: { connectionId_externalId: identity },
        });
        if (existing) return { item: existing, created: false };
        const original = await tx.eventActivity.findFirst({
          where: {
            provider: 'GARMIN',
            externalId,
            event: { athleteId: c.athleteId },
          },
        });
        const near = original
          ? []
          : await tx.event.findMany({
              where: {
                athleteId: c.athleteId,
                type: 'ACTIVITY',
                startDate: {
                  gte: new Date(fit.startDate.getTime() - 30000),
                  lte: new Date(fit.startDate.getTime() + 30000),
                },
              },
              include: { activity: true },
            });
        // Only a unique close recording with comparable sport, time and distance can match.
        // An edited or ambiguous candidate is left untouched and uncounted for review.
        const matches = near.filter(
          (v) =>
            v.activity?.sport === fit.activity.sport &&
            Math.abs(
              v.endDate.getTime() -
                v.startDate.getTime() -
                (fit.endDate.getTime() - fit.startDate.getTime()),
            ) <= 30000 &&
            fit.activity.distance > 0 &&
            Math.abs(v.activity.distance - fit.activity.distance) <=
              Math.max(50, fit.activity.distance * 0.01),
        );
        let activity =
          original ??
          (near.length === 1 && matches.length === 1
            ? matches[0].activity
            : null);
        const needsReview = !activity && near.length > 0;
        let created = false;
        if (!activity && !needsReview) {
          const event = await tx.event.create({
            data: {
              athleteId: c.athleteId,
              type: 'ACTIVITY',
              name,
              startDate: fit.startDate,
              endDate: fit.endDate,
              activity: {
                create: {
                  ...fit.activity,
                  provider: 'GARMIN',
                  externalId: `garmin-personal:${c.athleteId}:${externalId}`,
                  stream: json(fit.details.stream),
                  segments: { create: fit.details.segments },
                },
              },
            },
            include: { activity: true },
          });
          activity = event.activity;
          created = true;
        }
        const item = await tx.garminPersonalItem.create({
          data: {
            ...identity,
            eventActivityId: activity?.eventActivityId,
            processingPending: created,
            needsReview,
          },
        });
        return { item, created };
      },
      { timeout: 15000 },
    );
  }

  private async storeSkippedActivity(
    c: GarminPersonalConnection,
    externalId: string,
    reason: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      await this.current(tx, c, 'activities');
      // Preserve existing matches, local-deletion tombstones and review receipts.
      return tx.garminPersonalItem.upsert({
        where: { connectionId_externalId: { connectionId: c.id, externalId } },
        create: { connectionId: c.id, externalId, skipReason: reason },
        update: {},
      });
    });
  }

  private async importDownloadedActivity(
    c: GarminPersonalConnection,
    externalId: string,
    name: string,
    download: () => Promise<Buffer>,
  ) {
    const archive = await download();
    let fit: ReturnType<typeof prepareManualFit>;
    let fingerprint = createHash('sha256').update(archive).digest('hex');
    try {
      const bytes = extractPersonalFit(archive);
      fingerprint = createHash('sha256').update(bytes).digest('hex');
      const parsed = await new FitParserStrategy().parse(
        Uint8Array.from(bytes).buffer,
      );
      if (!parsed.fit || parsed.fit.decodeErrors)
        throw new PersonalImportFailure(
          'invalid_payload',
          'parse',
          true,
          fingerprint,
        );
      fit = prepareManualFit(parsed);
    } catch (error) {
      // Explicit unsupported formats retain receipts. Decode/transport damage
      // stays retryable; decoded files rejected by validation require a rule fix.
      if (
        error instanceof BadRequestException &&
        [
          'FIT_MULTISPORT_UNSUPPORTED',
          'FIT_NOT_ACTIVITY',
          'FIT_LIMIT',
        ].includes(error.message)
      ) {
        return {
          item: await this.storeSkippedActivity(c, externalId, error.message),
          created: false,
          fingerprint,
        };
      }
      if (
        error instanceof BadRequestException &&
        error.message === 'FIT_INVALID'
      )
        throw new PersonalImportFailure(
          'application_fix',
          'parse',
          false,
          fingerprint,
        );
      if (error instanceof PersonalImportFailure) throw error;
      throw new PersonalImportFailure(
        'invalid_payload',
        'parse',
        true,
        fingerprint,
      );
    }
    if (isSportExcluded(c.excludedSports, fit.activity.sport))
      return {
        item: await this.storeSkippedActivity(c, externalId, SPORT_EXCLUDED),
        created: false,
        fingerprint,
      };
    return {
      ...(await this.storeActivity(c, externalId, name, fit)),
      fingerprint,
    };
  }
  async run(job: PersonalJob, finalAttempt = false, transientDelayMs = 60000) {
    if (this.config.get('GARMIN_PERSONAL_API_ENABLED') !== true) return;
    const stored = await this.prisma.garminPersonalConnection.findUnique({
      where: { id: job.connectionId },
    });
    const c = stored ? await this.readConnection(stored.athleteId) : null;
    if (!c?.encryptedCredentials || c.version !== job.version || !c.activities)
      return;
    if (c.status === 'key_required')
      throw new GarminPersonalError('key_required');
    const task = job.taskId
      ? await this.prisma.garminPersonalImportTask.findFirst({
          where: {
            id: job.taskId,
            connectionId: c.id,
            version: job.version,
            status: { in: ['queued', 'running', 'waiting'] },
          },
          include: { windows: { orderBy: { position: 'asc' } } },
        })
      : null;
    if (job.taskId && !task) return;
    const leaseId = randomUUID();
    const claim = await this.prisma.garminPersonalConnection.updateMany({
      where: {
        id: c.id,
        version: c.version,
        OR: [
          { status: 'queued', leaseId: null },
          { leaseUntil: null },
          { leaseUntil: { lt: new Date() } },
        ],
      },
      data: {
        leaseId,
        leaseUntil: new Date(Date.now() + 1200000),
        status: 'running',
        queuedAt: null,
        error: null,
      },
    });
    if (!claim.count) return;
    if (task)
      await this.prisma.garminPersonalImportTask.updateMany({
        where: {
          id: task.id,
          version: job.version,
          status: { in: ['queued', 'running', 'waiting'] },
        },
        data: {
          status: 'running',
          error: null,
          nextRetryAt: null,
          attempts: { increment: 1 },
        },
      });
    const result = emptyResult();
    try {
      let credentials: PersonalCredentials;
      try {
        credentials = JSON.parse(
          this.cipher.decrypt(c.athleteId, c.encryptedCredentials),
        ) as PersonalCredentials;
        if (
          !credentials?.apiKey ||
          !credentials.token ||
          !Number.isFinite(credentials.expiresAt)
        )
          throw new Error();
      } catch {
        // A restored database with a different pepper or corrupt ciphertext
        // cannot recover without a new key. Never keep retrying it hourly.
        throw new GarminPersonalError('key_required');
      }
      const persist = async () => {
        const updated = await this.prisma.garminPersonalConnection.updateMany({
          where: { id: c.id, version: c.version, leaseId },
          data: {
            encryptedCredentials: this.cipher.encrypt(
              c.athleteId,
              JSON.stringify(credentials),
            ),
            leaseUntil: new Date(Date.now() + 1200000),
          },
        });
        if (!updated.count) throw new GarminPersonalError('key_required');
      };
      const request = async <T>(get: () => Promise<T>): Promise<T> => {
        if (credentials.expiresAt <= Date.now() + 3600000) {
          await persist();
          credentials = await this.client.authorize(credentials.apiKey);
          await persist();
        }
        try {
          return await get();
        } catch (error) {
          if (
            !(error instanceof GarminPersonalError) ||
            error.code !== 'key_required'
          )
            throw error;
          await persist();
          credentials = await this.client.authorize(credentials.apiKey);
          await persist();
          return get();
        }
      };
      const handled = new Set<string>();
      const handle = async (activity: {
        activityId: string;
        activityName?: string;
      }) => {
        if (task && handled.has(activity.activityId)) return;
        handled.add(activity.activityId);
        await persist();
        try {
          const blocked = task
            ? await this.imports.blocked(c.id, activity.activityId)
            : null;
          if (blocked && task) {
            await this.imports.record(task.id, job.version, {
              externalId: activity.activityId,
              name: activity.activityName ?? 'Garmin',
              outcome: 'failed',
              reason: 'application_fix',
              stage: 'parse',
              fingerprint: blocked.fingerprint,
            });
            return;
          }
          const identity = {
            connectionId: c.id,
            externalId: activity.activityId,
          };
          const old = await this.prisma.garminPersonalItem.findUnique({
            where: { connectionId_externalId: identity },
          });
          const saved = old
            ? { item: old, created: false }
            : await this.importDownloadedActivity(
                c,
                activity.activityId,
                activity.activityName ?? 'Garmin',
                () =>
                  request(() =>
                    this.client.download(credentials, activity.activityId),
                  ),
              );
          // Like a webhook import: coach notice, weather, push and AI
          // summary. A retry of an earlier run's processing stays quiet.
          const isNew =
            (task?.automatic ?? job.automatic) === true && saved.created;
          const filtered = saved.item.skipReason === SPORT_EXCLUDED;
          if (filtered) result.filtered++;
          else if (saved.item.skipReason) result.skipped++;
          else if (saved.item.needsReview) result.needsReview++;
          else if (saved.created) result.imported++;
          else result.matched++;
          let pending = false;
          if (saved.item.processingPending && saved.item.eventActivityId) {
            try {
              const a = await this.prisma.eventActivity.findUniqueOrThrow({
                where: { eventActivityId: saved.item.eventActivityId },
              });
              if (isNew)
                this.emitter?.emit(
                  CoachActivityNoticeEvent.SLUG,
                  new CoachActivityNoticeEvent({
                    eventId: a.eventId,
                    kind: 'ACTIVITY',
                    deliveryKey: `import:${a.eventId}`,
                  }),
                );
              await this.processing.addActivityProcessingJob(
                a.eventActivityId,
                a.eventId,
                !isNew,
              );
              await this.prisma.garminPersonalItem.update({
                where: { id: saved.item.id },
                data: { processingPending: false },
              });
            } catch {
              result.pending++;
              pending = true;
            }
            if (activities.length < 100) break;
            if (start === 900) result.truncated = true;
          }
          if (task)
            await this.imports.record(task.id, job.version, {
              externalId: activity.activityId,
              name: activity.activityName ?? 'Garmin',
              outcome: saved.item.skipReason
                ? 'skipped'
                : saved.item.needsReview
                  ? 'review'
                  : saved.created
                    ? 'imported'
                    : 'matched',
              reason:
                saved.item.skipReason && !filtered
                  ? 'unsupported'
                  : saved.item.needsReview
                    ? 'matching_review'
                    : pending
                      ? 'processing_pending'
                      : undefined,
              stage: filtered
                ? 'filter'
                : saved.item.needsReview
                  ? 'matching'
                  : pending
                    ? 'processing'
                    : 'store',
              retryable: pending,
              fingerprint: 'fingerprint' in saved ? saved.fingerprint : null,
            });
        } catch (error) {
          if (
            error instanceof GarminPersonalError &&
            (['key_required', 'rate_limited', 'cancelled'].includes(
              error.code,
            ) ||
              (!task &&
                error.code !== 'invalid_response' &&
                error.code !== 'access_denied'))
          )
            throw error;
          result.failed++;
          if (task) {
            const failure = importFailure(error);
            await this.imports.record(task.id, job.version, {
              externalId: activity.activityId,
              name: activity.activityName ?? 'Garmin',
              outcome: 'failed',
              reason: failure.reason,
              stage: failure.stage,
              retryable: failure.retryable,
              fingerprint: failure.fingerprint,
            });
          }
        }
      };
      if (task) {
        const retry = await this.prisma.garminPersonalImportEntry.findMany({
          where: {
            taskId: task.id,
            retryable: true,
            resolvedAt: null,
          },
        });
        for (const entry of retry)
          await handle({
            activityId: entry.externalId,
            activityName: entry.name,
          });
      }
      if (c.activities) {
        for (const [position, window] of (task
          ? task.windows.map((w) => ({
              startDate: w.startDate.toISOString().slice(0, 10),
              endDate: w.endDate.toISOString().slice(0, 10),
            }))
          : syncWindows(job.startDate, job.endDate)
        ).entries()) {
          const checkpoint = task?.windows.find((w) => w.position === position);
          if (checkpoint?.status === 'completed') continue;
          if (checkpoint)
            await this.prisma.garminPersonalImportWindow.updateMany({
              where: {
                id: checkpoint.id,
                task: { version: job.version, status: 'running' },
              },
              data: { status: 'running', attempts: { increment: 1 } },
            });
          for (let start = 0; start < 1000; start += 100) {
            // Renew ownership before every search, including empty windows.
            // Disconnecting must stop later requests with the old credentials.
            await persist();
            const activities = await request(() =>
              this.client.activities(
                credentials,
                window.startDate,
                window.endDate,
                start,
              ),
            );
            for (const activity of activities) await handle(activity);
            if (activities.length < 100) break;
            if (start === 900) {
              result.truncated = true;
              if (task)
                await this.imports.record(task.id, job.version, {
                  externalId: `window-${position}`,
                  name: `${window.startDate} / ${window.endDate}`,
                  outcome: 'window',
                  reason: 'truncated',
                  stage: 'search',
                });
            }
          }
          await persist();
          if (checkpoint)
            await this.prisma.garminPersonalImportWindow.updateMany({
              where: {
                id: checkpoint.id,
                task: { version: job.version, status: 'running' },
              },
              data: { status: 'completed' },
            });
        }
      }
      if (task) {
        Object.assign(result, await this.imports.result(task.id));
        const retryable = await this.prisma.garminPersonalImportEntry.count({
          where: { taskId: task.id, retryable: true, resolvedAt: null },
        });
        if (retryable && !finalAttempt)
          throw new GarminPersonalError('unavailable');
      }
      const partial =
        result.failed > 0 ||
        result.needsReview > 0 ||
        result.pending > 0 ||
        result.truncated;
      await this.prisma.garminPersonalConnection.updateMany({
        where: { id: c.id, version: c.version, leaseId },
        data: {
          status: partial ? 'partial' : 'completed',
          result: json(result),
          lastSyncedAt: new Date(),
          leaseId: null,
          leaseUntil: null,
        },
      });
      if (task)
        await this.prisma.garminPersonalImportTask.updateMany({
          where: { id: task.id, version: job.version, status: 'running' },
          data: {
            status: partial ? 'partial' : 'completed',
            error: null,
            nextRetryAt: null,
          },
        });
      return result;
    } catch (error) {
      const code =
        error instanceof GarminPersonalError ? error.code : 'unavailable';
      const rateLimited = code === 'rate_limited';
      const retrying =
        rateLimited ||
        (!!task &&
          ['unavailable', 'invalid_response'].includes(code) &&
          !finalAttempt);
      if (task) Object.assign(result, await this.imports.result(task.id));
      const retryDelay =
        error instanceof GarminPersonalError
          ? (error.retryAfterMs ?? transientDelayMs)
          : transientDelayMs;
      await this.prisma.garminPersonalConnection.updateMany({
        where: { id: c.id, version: c.version, leaseId },
        data: {
          status: retrying
            ? 'queued'
            : code === 'key_required'
              ? 'key_required'
              : 'failed',
          queuedAt: retrying ? new Date() : null,
          error: code,
          result: json(result),
          leaseId: null,
          // Keep polling and hourly scheduling from superseding a delayed job.
          // BullMQ controls when the ownerless reservation can be claimed again.
          leaseUntil: retrying
            ? new Date(Date.now() + retryDelay + PERSONAL_QUEUE_TTL_MS)
            : null,
        },
      });
      if (task)
        await this.prisma.garminPersonalImportTask.updateMany({
          where: { id: task.id, version: job.version, status: 'running' },
          data: {
            status:
              code === 'cancelled'
                ? 'cancelled'
                : retrying
                  ? 'waiting'
                  : 'failed',
            error: code === 'invalid_response' ? 'invalid_payload' : code,
            nextRetryAt: retrying ? new Date(Date.now() + retryDelay) : null,
          },
        });
      throw error instanceof GarminPersonalError
        ? error
        : new GarminPersonalError(code);
    }
  }
}
