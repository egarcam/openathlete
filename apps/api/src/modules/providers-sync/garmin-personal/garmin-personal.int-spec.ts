import AdmZip from 'adm-zip';
import { Queue } from 'bullmq';

import {
  ExecutionContext,
  INestApplication,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';

import { ApiEnvSchemaType, SPORT_TYPE } from '@openathlete/shared';

import { CoachActivityNoticeEvent } from '../../../events/coach-activity-notice.event';
import {
  COACH_USER_ID,
  DELETED_USER_ID,
  accountFixtureSql,
} from '../../auth/services/account-deletion.fixture';
import { AccountDeletionService } from '../../auth/services/account-deletion.service';
import { AccountExportService } from '../../auth/services/account-export.service';
import { OidcService } from '../../auth/services/oidc.service';
import { InstanceController } from '../../instance/instance.controller';
import { PrismaService } from '../../prisma/services/prisma.service';
import { QueueService } from '../../queue/queue.service';
import { StorageService } from '../../stored-files/storage.service';
import {
  GarminPersonalClient,
  GarminPersonalError,
} from './garmin-personal-client';
import { GarminPersonalController } from './garmin-personal-controller';
import { GarminPersonalMetricsController } from './garmin-personal-metrics-controller';
import {
  GarminPersonalMetricsService,
  MAX_METRICS_RATE_LIMIT_RETRIES,
  PersonalMetricsJob,
  personalMetricsRange,
} from './garmin-personal-metrics-service';
import { GarminPersonalService, PersonalJob } from './garmin-personal-service';

jest.mock('@garmin/fitsdk', () => {
  const sdk = process.getBuiltinModule('module').createRequire(__filename)(
    '@garmin/fitsdk',
  );
  class Decoder extends sdk.Decoder {
    read(options: unknown) {
      const result = super.read(options);
      for (const messages of Object.values(result.messages ?? {})) {
        if (!Array.isArray(messages)) continue;
        for (const message of messages)
          for (const [key, value] of Object.entries(message)) {
            if (Object.prototype.toString.call(value) === '[object Date]')
              message[key] = new Date((value as Date).getTime());
          }
      }
      return result;
    }
  }
  return { ...sdk, Decoder };
});

function activityZip(
  sport = 'cycling',
  fileType = 'activity',
  startIso = '2020-01-02T09:00:00Z',
  timer = 2,
  elapsed = 2,
) {
  const sdk = process.getBuiltinModule('module').createRequire(__filename)(
    '@garmin/fitsdk',
  );
  const encoder = new sdk.Encoder();
  const start = (Date.parse(startIso) - Date.UTC(1989, 11, 31)) / 1000;
  encoder.onMesg(0, {
    type: fileType,
    manufacturer: 'development',
    product: 1,
    timeCreated: start,
  });
  for (let i = 0; i < 3; i++)
    encoder.onMesg(20, {
      timestamp: start + i,
      distance: i * 3,
      power: 200,
      heartRate: 120,
    });
  encoder.onMesg(18, {
    startTime: start,
    timestamp: start + 2,
    totalElapsedTime: elapsed,
    totalTimerTime: timer,
    totalDistance: 6,
    totalAscent: 0,
    sport,
  });
  const zip = new AdmZip();
  zip.addFile('synthetic-ride.fit', Buffer.from(encoder.close()));
  return zip.toBuffer();
}

const databaseUrl = process.env.INTEGRATION_DATABASE_URL;
if (!databaseUrl) throw new Error('Use a disposable integration database');
const dto = {
  apiKey: 'synthetic-personal-key',
  activities: true,
  automatic: false,
};
const range = { startDate: '2020-01-01', endDate: '2020-01-28' };

describe('Garmin Personal ownership and sync (PostgreSQL + HTTP)', () => {
  let prisma: PrismaService;
  let service: GarminPersonalService;
  let metrics: GarminPersonalMetricsService;
  const metricJobs: PersonalMetricsJob[] = [];
  let app: INestApplication;
  let origin: string;
  let enabled = true;
  const config = {
    get: (key: string) =>
      key === 'GARMIN_PERSONAL_API_ENABLED' ? enabled : undefined,
    getOrThrow: () => 'test-only-instance-pepper',
  };
  const jobs = new Map<
    string,
    { data: PersonalJob; getState: () => Promise<string> }
  >();
  const queue = {
    addBulk: jest.fn(async (tasks: { data: PersonalMetricsJob }[]) => {
      metricJobs.push(...tasks.map((v) => v.data));
      return [];
    }),
    getJob: jest.fn(async (id: string) => jobs.get(id)),
    add: jest.fn(async (_name, data, opts) => {
      const job = { data, getState: async () => 'waiting' };
      jobs.set(opts.jobId, job);
      return job;
    }),
  };
  const processing = {
    addActivityProcessingJob: jest.fn().mockResolvedValue({}),
    addTrainingLoadRecalcJob: jest.fn().mockResolvedValue({}),
    isTrainingLoadRecalculationPending: jest.fn().mockResolvedValue(false),
  };
  const emitter = { emit: jest.fn() };
  const client = {
    authorize: jest.fn(),
    get: jest.fn(),
    activities: jest.fn(),
    download: jest.fn(),
  };
  const send = (
    path: string,
    method = 'GET',
    body?: unknown,
    userId = DELETED_USER_ID,
  ) =>
    fetch(origin + '/provider/garmin-personal' + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(userId ? { 'x-test-user': String(userId) } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const connection = () =>
    prisma.garminPersonalConnection.findFirstOrThrow({
      where: { athlete: { userId: DELETED_USER_ID } },
    });
  const personalActivities = () =>
    prisma.eventActivity.count({
      where: { externalId: { startsWith: 'garmin-personal:' } },
    });
  const run = async (automatic?: boolean) => {
    const c = await connection();
    return service.run({
      connectionId: c.id,
      version: c.version,
      ...range,
      automatic,
    });
  };

  beforeAll(async () => {
    prisma = new PrismaService({ datasourceUrl: databaseUrl });
    await prisma.$connect();
    service = new GarminPersonalService(
      prisma,
      client as unknown as GarminPersonalClient,
      config as unknown as ConfigService<ApiEnvSchemaType, true>,
      queue as unknown as Queue<PersonalJob>,
      processing as unknown as QueueService,
      emitter as unknown as EventEmitter2,
    );
    metrics = new GarminPersonalMetricsService(
      prisma,
      client as unknown as GarminPersonalClient,
      config as unknown as ConfigService<ApiEnvSchemaType, true>,
      queue as unknown as Queue,
      processing as unknown as QueueService,
    );
    const module = await Test.createTestingModule({
      controllers: [
        GarminPersonalController,
        GarminPersonalMetricsController,
        InstanceController,
      ],
      providers: [
        { provide: GarminPersonalService, useValue: service },
        { provide: GarminPersonalMetricsService, useValue: metrics },
        { provide: ConfigService, useValue: config },
        { provide: PrismaService, useValue: prisma },
        { provide: OidcService, useValue: { info: () => null } },
        { provide: StorageService, useValue: { isEnabled: () => false } },
      ],
    })
      .overrideGuard(AuthGuard('jwt'))
      .useValue({
        canActivate: (context: ExecutionContext) => {
          const req = context.switchToHttp().getRequest();
          if (!req.headers['x-test-user']) throw new UnauthorizedException();
          req.user = { userId: Number(req.headers['x-test-user']) };
          return true;
        },
      })
      .compile();
    app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
  });
  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
  });
  beforeEach(async () => {
    enabled = true;
    const tables = await prisma.$queryRaw<
      { table_name: string }[]
    >`SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' AND table_name <> '_prisma_migrations'`;
    await prisma.$executeRawUnsafe(
      `TRUNCATE ${tables.map((v) => `"${v.table_name}"`).join(',')} RESTART IDENTITY CASCADE`,
    );
    // Seed atomically and avoid a separate disk commit for every fixture row.
    await prisma.$transaction(
      accountFixtureSql.map((sql) => prisma.$executeRawUnsafe(sql)),
    );
    // General account lifecycle tests seed both owners; import scenarios start disconnected.
    await prisma.garminPersonalConnection.deleteMany();
    jest.clearAllMocks();
    processing.isTrainingLoadRecalculationPending
      .mockReset()
      .mockResolvedValue(false);
    jobs.clear();
    metricJobs.length = 0;
    client.authorize.mockResolvedValue({
      apiKey: dto.apiKey,
      token: 'synthetic-bearer',
      expiresAt: Date.now() + 86400000,
    });
    client.get.mockResolvedValue({ timeZone: 'UTC' });
    client.activities.mockResolvedValue([
      { activityId: '987654', activityName: 'Synthetic ride' },
    ]);
    client.download.mockResolvedValue(activityZip());
    processing.addActivityProcessingJob.mockReset().mockResolvedValue({});
  }, 30000);

  const history = { startDate: '2020-01-01', endDate: '2020-01-02' };
  const healthResponses = () =>
    client.get.mockImplementation(
      async (
        _credentials,
        path: string,
        params?: { date?: string; startDate?: string },
      ) => {
        const calendarDate =
          params?.date ?? params?.startDate ?? path.split('/').at(-1);
        if (path.includes('dailySleep'))
          return {
            dailySleepDTO: {
              calendarDate,
              sleepTimeSeconds: 24600,
              deepSleepSeconds: 4680,
              lightSleepSeconds: 16200,
              remSleepSeconds: 3720,
            },
          };
        if (path.includes('dailyHeartRate'))
          return { calendarDate, restingHeartRate: 48 };
        if (path.includes('bodyBattery'))
          return [{ date: calendarDate, charged: 40, drained: 50 }];
        if (path.includes('dailysummaries'))
          return {
            data: [{ calendarDate, movement: { steps: { value: 100 } } }],
          };
        if (path.includes('maxmet'))
          return [
            {
              generic: { calendarDate, vo2MaxValue: 58 },
              cycling: { calendarDate, vo2MaxValue: 59 },
            },
          ];
        return { hrvSummary: { calendarDate, lastNightAvg: 51 } };
      },
    );
  const startHealth = async () => {
    await service.connect(DELETED_USER_ID, { ...dto, metrics: true });
    healthResponses();
    await metrics.enqueue(DELETED_USER_ID, history);
  };
  it('requires separate wellness consent, authentication and ownership', async () => {
    expect((await send('/metrics', 'GET', undefined, 0)).status).toBe(401);
    await service.connect(DELETED_USER_ID, dto);
    expect((await send('/metrics/sync', 'POST', history)).status).toBe(400);
    expect(
      (await send('/metrics/sync', 'POST', { ...history, athleteId: 2002 }))
        .status,
    ).toBe(400);
    expect(
      (await send('/metrics/sync', 'POST', history, COACH_USER_ID)).status,
    ).toBe(400);
    expect(metricJobs).toHaveLength(0);
  });
  it('imports inclusive historical dates once, preserves manual values and refreshes only Garmin values', async () => {
    await startHealth();
    await prisma.athleteMetric.createMany({
      data: [
        {
          athleteId: 2001,
          type: 'HR_REST',
          date: new Date('2020-01-01'),
          value: 55,
        },
        {
          athleteId: 2001,
          type: 'HRV_LAST_NIGHT_AVG',
          date: new Date('2020-01-01'),
          value: 40,
          source: 'GARMIN',
        },
      ],
    });
    expect(metricJobs.map((v) => v.date)).toEqual(['2020-01-01', '2020-01-02']);
    expect(JSON.stringify(metricJobs)).not.toContain(dto.apiKey);
    // Enqueuing activities changes the connection version, but must not cancel wellness.
    await service.enqueue(DELETED_USER_ID, history);
    for (const task of metricJobs) await metrics.run(task);
    const status = await metrics.status(DELETED_USER_ID);
    expect(status).toMatchObject({
      status: 'completed',
      days: 2,
      completed: 2,
      result: { imported: 20, updated: 1, preserved: 1 },
    });
    const metric = (
      type: 'HR_REST' | 'HRV_LAST_NIGHT_AVG' | 'SLEEP_DURATION',
    ) =>
      prisma.athleteMetric.findUniqueOrThrow({
        where: {
          athleteId_type_date: {
            athleteId: 2001,
            type,
            date: new Date('2020-01-01'),
          },
        },
      });
    expect((await metric('HR_REST')).value).toBe(55);
    expect((await metric('HRV_LAST_NIGHT_AVG')).value).toBe(51);
    expect((await metric('SLEEP_DURATION')).value).toBe(6.83);
    const stages = await prisma.athleteMetric.findMany({
      where: {
        athleteId: 2001,
        date: new Date(history.startDate),
        type: {
          in: [
            'SLEEP_DEEP_DURATION',
            'SLEEP_LIGHT_DURATION',
            'SLEEP_REM_DURATION',
          ],
        },
      },
    });
    expect(
      Object.fromEntries(stages.map((row) => [row.type, row.value])),
    ).toEqual({
      SLEEP_DEEP_DURATION: 1.3,
      SLEEP_LIGHT_DURATION: 4.5,
      SLEEP_REM_DURATION: 1.03,
    });
    expect((await metric('SLEEP_DURATION')).source).toBe('GARMIN');
    const count = await prisma.athleteMetric.count();
    for (const task of metricJobs) await metrics.run(task);
    expect(await prisma.athleteMetric.count()).toBe(count);
    await metrics.enqueue(DELETED_USER_ID, history);
    for (const task of metricJobs.slice(2)) await metrics.run(task);
    expect(await metrics.status(DELETED_USER_ID)).toMatchObject({
      result: { imported: 0, updated: 0, preserved: 22 },
    });
    expect(await prisma.athleteMetric.count()).toBe(count);
  });
  it('stores the flat Garmin sleep DTO and exposes pending derived recalculation', async () => {
    await startHealth();
    client.get.mockResolvedValueOnce({
      calendarDate: history.startDate,
      sleepTimeSeconds: 24600,
      deepSleepSeconds: 4680,
      lightSleepSeconds: 16200,
      remSleepSeconds: 3720,
      awakeSleepSeconds: 0,
      sleepScores: { overall: { value: 80 } },
    });
    await metrics.run(metricJobs[0]);
    expect(
      await prisma.athleteMetric.count({
        where: {
          athleteId: 2001,
          date: new Date(history.startDate),
          type: {
            in: [
              'SLEEP_DURATION',
              'SLEEP_DEEP_DURATION',
              'SLEEP_LIGHT_DURATION',
              'SLEEP_REM_DURATION',
              'SLEEP_AWAKE_DURATION',
              'SLEEP_SCORE',
            ],
          },
          source: 'GARMIN',
        },
      }),
    ).toBe(6);
    processing.isTrainingLoadRecalculationPending.mockResolvedValueOnce(true);
    expect(await metrics.status(DELETED_USER_ID)).toMatchObject({
      recalculating: true,
      batchId: metricJobs[0].batchId,
      result: { missing: 0 },
    });
    expect(await metrics.status(DELETED_USER_ID)).toMatchObject({
      recalculating: false,
    });
  });
  it('keeps the import running until derived recalculation has been queued', async () => {
    await startHealth();
    await prisma.athleteMetric.create({
      data: {
        athleteId: 2001,
        type: 'HR_MAX',
        date: new Date(history.startDate),
        value: 180,
      },
    });
    let release: () => void = () => {};
    let started: () => void = () => {};
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    processing.addTrainingLoadRecalcJob.mockImplementationOnce(() => {
      started();
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    const running = metrics.run(metricJobs[0]);
    await ready;
    try {
      expect(await metrics.status(DELETED_USER_ID)).toMatchObject({
        status: 'running',
        completed: 0,
      });
    } finally {
      release();
    }
    await running;
    expect(await metrics.status(DELETED_USER_ID)).toMatchObject({
      completed: 1,
    });
  });
  it('recalculates only when wellness first completes the heart-rate profile', async () => {
    await startHealth();
    await prisma.athleteMetric.create({
      data: {
        athleteId: 2001,
        type: 'HR_MAX',
        date: new Date(history.startDate),
        value: 180,
      },
    });
    await metrics.run(metricJobs[0]);
    expect(processing.addTrainingLoadRecalcJob).toHaveBeenCalledTimes(1);
    await metrics.run(metricJobs[1]);
    await metrics.enqueue(DELETED_USER_ID, history);
    const implementation = client.get.getMockImplementation()!;
    client.get.mockImplementation(async (credentials, path: string, params) =>
      path.includes('dailyHeartRate')
        ? { calendarDate: params.date, restingHeartRate: 49 }
        : implementation(credentials, path, params),
    );
    for (const task of metricJobs.slice(2)) await metrics.run(task);
    expect(processing.addTrainingLoadRecalcJob).toHaveBeenCalledTimes(1);
    expect(
      await prisma.athleteMetric.findFirst({
        where: {
          athleteId: 2001,
          type: 'HR_REST',
          date: new Date(history.startDate),
        },
      }),
    ).toMatchObject({ value: 49 });
  });

  it('does not recalculate without maximum heart rate or when a complete manual profile is preserved', async () => {
    await startHealth();
    await metrics.run(metricJobs[0]);
    expect(processing.addTrainingLoadRecalcJob).not.toHaveBeenCalled();
    await prisma.athleteMetric.createMany({
      data: [
        {
          athleteId: 2001,
          type: 'HR_MAX',
          date: new Date(history.endDate),
          value: 180,
        },
        {
          athleteId: 2001,
          type: 'HR_REST',
          date: new Date(history.endDate),
          value: 55,
        },
      ],
    });
    await metrics.run(metricJobs[1]);
    expect(processing.addTrainingLoadRecalcJob).not.toHaveBeenCalled();
  });

  it('marks a persistently rate-limited day failed when its cooldown budget is exhausted', async () => {
    await startHealth();
    client.get.mockRejectedValueOnce(
      new GarminPersonalError('rate_limited', 120000),
    );
    await expect(
      metrics.run({
        ...metricJobs[0],
        rateLimitRetries: MAX_METRICS_RATE_LIMIT_RETRIES,
      }),
    ).rejects.toMatchObject({ code: 'rate_limited' });
    expect(await metrics.status(DELETED_USER_ID)).toMatchObject({
      failed: 1,
      tasks: [
        expect.objectContaining({ status: 'failed', error: 'rate_limited' }),
        expect.anything(),
      ],
    });
  });

  it('deduplicates daily summary fallbacks against dedicated heart rate and Body Battery data', async () => {
    await startHealth();
    const implementation = client.get.getMockImplementation()!;
    client.get.mockImplementation(async (credentials, path: string, params) => {
      if (path.includes('dailysummaries'))
        return {
          data: [
            {
              calendarDate: params.startDate,
              heartRate: { restingValue: 60 },
              bodyBattery: { chargedValue: 99, drainedValue: 90 },
              movement: { steps: { value: 100 } },
            },
          ],
        };
      return implementation(credentials, path, params);
    });
    await metrics.run(metricJobs[0]);
    const records = await prisma.athleteMetric.findMany({
      where: {
        athleteId: 2001,
        date: new Date(history.startDate),
        type: {
          in: ['HR_REST', 'BODY_BATTERY_CHARGED', 'BODY_BATTERY_DRAINED'],
        },
      },
    });
    expect(records).toHaveLength(3);
    expect(
      Object.fromEntries(records.map((row) => [row.type, row.value])),
    ).toEqual({
      HR_REST: 48,
      BODY_BATTERY_CHARGED: 40,
      BODY_BATTERY_DRAINED: 50,
    });
  });
  it('validates wellness dates against the owner timezone, including dates ahead of UTC', async () => {
    await prisma.user.update({
      where: { userId: DELETED_USER_ID },
      data: { timeZone: 'Pacific/Kiritimati' },
    });
    await service.connect(DELETED_USER_ID, { ...dto, metrics: true });
    const today = personalMetricsRange('Pacific/Kiritimati').endDate;
    const future = new Date(Date.parse(today) + 86400000)
      .toISOString()
      .slice(0, 10);
    expect(
      (
        await send('/metrics/sync', 'POST', {
          startDate: future,
          endDate: future,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await send('/metrics/sync', 'POST', {
          startDate: today,
          endDate: today,
        })
      ).status,
    ).toBe(202);
    expect(metricJobs.map((task) => task.date)).toEqual([today]);
  });
  it('coalesces duplicate requests and reports unsupported and malformed daily datasets without inventing zeroes', async () => {
    await startHealth();
    await metrics.enqueue(DELETED_USER_ID, history);
    expect(metricJobs).toHaveLength(2);
    client.get
      .mockRejectedValueOnce(new GarminPersonalError('not_found'))
      .mockResolvedValueOnce({
        restingHeartRate: 48,
        calendarDate: '2019-12-31',
      })
      .mockResolvedValueOnce(null);
    await metrics.run(metricJobs[0]);
    await metrics.run(metricJobs[1]);
    expect(await metrics.status(DELETED_USER_ID)).toMatchObject({
      status: 'partial',
      completed: 2,
      result: { missing: 3, warnings: ['sleep', 'heartRate'] },
    });
    expect(
      await prisma.athleteMetric.count({
        where: { athleteId: 2001, date: new Date('2020-01-01') },
      }),
    ).toBe(5);
    expect(
      await prisma.athleteMetric.count({
        where: { athleteId: 2001, date: new Date('2020-01-02') },
      }),
    ).toBe(11);
  });
  it('keeps rate-limited days queued, resumes idempotently and marks exhausted failures', async () => {
    await startHealth();
    client.get.mockRejectedValueOnce(
      new GarminPersonalError('rate_limited', 120000),
    );
    await expect(metrics.run(metricJobs[0])).rejects.toMatchObject({
      code: 'rate_limited',
      retryAfterMs: 120000,
    });
    expect(await metrics.status(DELETED_USER_ID)).toMatchObject({
      status: 'queued',
      tasks: [
        expect.objectContaining({ status: 'queued', error: 'rate_limited' }),
        expect.anything(),
      ],
    });
    await metrics.run(metricJobs[0]);
    client.get.mockRejectedValueOnce(new GarminPersonalError('unavailable'));
    await expect(metrics.run(metricJobs[1], true)).rejects.toMatchObject({
      code: 'unavailable',
    });
    expect(await metrics.status(DELETED_USER_ID)).toMatchObject({
      status: 'partial',
      completed: 1,
      failed: 1,
    });
  });
  it('cancels in-flight wellness writes after disconnect without restoring credentials', async () => {
    await startHealth();
    let release: (value: unknown) => void = () => {};
    let started: () => void = () => {};
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    client.get.mockImplementationOnce(() => {
      started();
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    const running = metrics.run(metricJobs[0]);
    await ready;
    await service.disconnect(DELETED_USER_ID);
    release({ dailySleepDTO: { sleepTimeSeconds: 24600 } });
    await expect(running).rejects.toMatchObject({ code: 'cancelled' });
    expect((await connection()).encryptedCredentials).toBeNull();
    expect(
      await prisma.athleteMetric.count({
        where: {
          athleteId: 2001,
          date: { gte: new Date('2020-01-01'), lte: new Date('2020-01-02') },
        },
      }),
    ).toBe(0);
    expect(await metrics.status(DELETED_USER_ID)).toMatchObject({
      status: 'failed',
      failed: 2,
    });
  });

  it('hides the capability and rejects connection routes when disabled', async () => {
    enabled = false;
    const instance = await fetch(origin + '/instance').then((r) => r.json());
    expect(instance.garminPersonalApi).toBe(false);
    for (const [path, method] of [
      ['', 'GET'],
      ['', 'POST'],
      ['', 'PATCH'],
      ['/sync', 'POST'],
      ['/metrics', 'GET'],
      ['/metrics/sync', 'POST'],
    ]) {
      const response = await send(
        path,
        method,
        method === 'POST' || method === 'PATCH' ? {} : undefined,
      );
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        message: 'PROVIDER_NOT_CONFIGURED',
      });
    }
    expect(client.authorize).not.toHaveBeenCalled();
    expect(await prisma.garminPersonalConnection.count()).toBe(0);
  });
  it('deletes the stored key even after the feature is disabled', async () => {
    await service.connect(DELETED_USER_ID, dto);
    enabled = false;
    const response = await send('', 'DELETE');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'disconnected' });
    expect((await connection()).encryptedCredentials).toBeNull();
  });
  it('advertises the capability only when enabled', async () => {
    expect(
      (await fetch(origin + '/instance').then((r) => r.json()))
        .garminPersonalApi,
    ).toBe(true);
  });
  it('does not claim work when disabled, even for previously queued jobs', async () => {
    await service.connect(DELETED_USER_ID, dto);
    enabled = false;
    await expect(run()).resolves.toBeUndefined();
    expect(client.activities).not.toHaveBeenCalled();
    expect((await connection()).leaseId).toBeNull();
  });
  it('treats a held lease as a no-op without fetching Garmin or changing its owner', async () => {
    await service.connect(DELETED_USER_ID, dto);
    const c = await connection();
    await prisma.garminPersonalConnection.update({
      where: { id: c.id },
      data: {
        leaseId: 'other-worker',
        leaseUntil: new Date(Date.now() + 60000),
        status: 'running',
      },
    });
    await expect(run()).resolves.toBeUndefined();
    expect(client.activities).not.toHaveBeenCalled();
    expect((await connection()).leaseId).toBe('other-worker');
  });
  it('bounds queued work without a worker, unlocks it, and invalidates a lost Redis job', async () => {
    await service.connect(DELETED_USER_ID, dto);
    await service.enqueue(DELETED_USER_ID, range);
    const job = [...jobs.values()][0].data;
    const c = await connection();
    expect((await service.status(DELETED_USER_ID)).activeUntil).not.toBeNull();
    await expect(
      service.preferences(DELETED_USER_ID, {
        activities: false,
        automatic: false,
      }),
    ).rejects.toThrow('sync_in_progress');
    await prisma.garminPersonalConnection.update({
      where: { id: c.id },
      data: { queuedAt: new Date(Date.now() - 6 * 60000) },
    });
    processing.isTrainingLoadRecalculationPending
      .mockReset()
      .mockResolvedValue(false);
    jobs.clear();
    metricJobs.length = 0;
    expect(await service.status(DELETED_USER_ID)).toMatchObject({
      status: 'failed',
      error: 'unavailable',
      activeUntil: null,
    });
    await expect(service.run(job)).resolves.toBeUndefined();
    expect(client.activities).not.toHaveBeenCalled();
    await service.enqueue(DELETED_USER_ID, range);
    const replacement = [...jobs.values()][0].data;
    expect(replacement.version).toBeGreaterThan(job.version);
    await expect(service.run(replacement)).resolves.toMatchObject({
      imported: 1,
    });
  });
  it.each(['queued', 'running'] as const)(
    'recovers stale %s directly through PATCH without requiring a status visit',
    async (status) => {
      await service.connect(DELETED_USER_ID, dto);
      const c = await connection();
      await prisma.garminPersonalConnection.update({
        where: { id: c.id },
        data: {
          status,
          queuedAt: new Date(Date.now() - 6 * 60000),
          leaseId: status === 'running' ? 'crashed-worker' : null,
          leaseUntil: status === 'running' ? new Date(Date.now() - 1000) : null,
        },
      });
      const response = await send('', 'PATCH', {
        activities: false,
        automatic: false,
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        status: 'idle',
        activeUntil: null,
        preferences: { activities: false },
      });
      expect((await connection()).version).toBeGreaterThan(c.version);
      expect((await connection()).encryptedCredentials).toBe(
        c.encryptedCredentials,
      );
    },
  );
  it('preserves a live heartbeat when status and preferences are read', async () => {
    await service.connect(DELETED_USER_ID, dto);
    const c = await connection();
    const leaseUntil = new Date(Date.now() + 60000);
    await prisma.garminPersonalConnection.update({
      where: { id: c.id },
      data: { status: 'running', leaseId: 'live-worker', leaseUntil },
    });
    expect(await service.status(DELETED_USER_ID)).toMatchObject({
      status: 'running',
      activeUntil: leaseUntil.toISOString(),
    });
    await expect(
      service.preferences(DELETED_USER_ID, {
        activities: false,
        automatic: false,
      }),
    ).rejects.toThrow('sync_in_progress');
    expect((await connection()).version).toBe(c.version);
  });
  it('prevents an expired worker from writing after recovery and a preference change', async () => {
    await service.connect(DELETED_USER_ID, dto);
    let release: (value: Buffer) => void = () => {};
    let started: () => void = () => {};
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    client.download.mockImplementationOnce(() => {
      started();
      return new Promise<Buffer>((resolve) => {
        release = resolve;
      });
    });
    const running = run();
    await ready;
    const c = await connection();
    await prisma.garminPersonalConnection.update({
      where: { id: c.id },
      data: { leaseUntil: new Date(Date.now() - 1000) },
    });
    try {
      expect(await service.status(DELETED_USER_ID)).toMatchObject({
        status: 'failed',
        activeUntil: null,
      });
      await service.preferences(DELETED_USER_ID, {
        activities: false,
        automatic: false,
      });
    } finally {
      release(activityZip());
    }
    await expect(running).rejects.toMatchObject({ code: 'key_required' });
    expect(await prisma.garminPersonalItem.count()).toBe(0);
    expect(await service.status(DELETED_USER_ID)).toMatchObject({
      status: 'idle',
      error: null,
      preferences: { activities: false },
    });
  });
  it('requires a replacement key after decryption failure and refuses another queued pull', async () => {
    await service.connect(DELETED_USER_ID, dto);
    const c = await connection();
    await prisma.garminPersonalConnection.update({
      where: { id: c.id },
      data: { encryptedCredentials: 'v1:corrupt:credential:value' },
    });
    await expect(run()).rejects.toMatchObject({ code: 'key_required' });
    expect(client.activities).not.toHaveBeenCalled();
    expect(await service.status(DELETED_USER_ID)).toMatchObject({
      status: 'key_required',
      error: 'key_required',
    });
    expect((await connection()).leaseId).toBeNull();
    await expect(service.enqueue(DELETED_USER_ID, range)).rejects.toThrow(
      'key_required',
    );
    await service.connect(DELETED_USER_ID, dto);
    await expect(run()).resolves.toMatchObject({ imported: 1 });
  });
  it('requires authentication, rejects client-selected owners and stores credentials only encrypted', async () => {
    expect((await send('', 'GET', undefined, 0)).status).toBe(401);
    expect((await send('', 'POST', { ...dto, athleteId: 2002 })).status).toBe(
      400,
    );
    expect((await send('', 'POST', dto)).status).toBe(201);
    const stored = await connection();
    expect(stored.encryptedCredentials).not.toContain(dto.apiKey);
    const own = await (await send('')).text();
    expect(own).not.toContain(dto.apiKey);
    expect(own).not.toContain('synthetic-bearer');
    expect(
      await (await send('', 'GET', undefined, COACH_USER_ID)).json(),
    ).toMatchObject({ connected: false });
    expect((await send('/sync', 'POST', range, COACH_USER_ID)).status).toBe(
      400,
    );
    await send('', 'DELETE', undefined, COACH_USER_ID);
    expect((await connection()).encryptedCredentials).toBe(
      stored.encryptedCredentials,
    );
  });
  it('imports a real synthetic FIT once and retries processing after a lost enqueue acknowledgement', async () => {
    await service.connect(DELETED_USER_ID, dto);
    processing.addActivityProcessingJob.mockRejectedValueOnce(
      new Error('Queue unavailable'),
    );
    expect(await run()).toMatchObject({ imported: 1, pending: 1, failed: 0 });
    expect(await run()).toMatchObject({ imported: 0, matched: 1, pending: 0 });
    const records = await prisma.garminPersonalItem.findMany({
      include: { eventActivity: { include: { event: true } } },
    });
    expect(records).toHaveLength(1);
    expect(records[0].eventActivity?.event.athleteId).toBe(2001);
    expect(records[0].eventActivity?.provider).toBe('GARMIN');
    expect(records[0].processingPending).toBe(false);
    expect(client.download).toHaveBeenCalledTimes(1);
  });
  it('announces an activity of the hourly sync like a webhook import, once', async () => {
    await service.connect(DELETED_USER_ID, dto);
    processing.addActivityProcessingJob.mockRejectedValueOnce(
      new Error('Queue unavailable'),
    );
    expect(await run(true)).toMatchObject({ imported: 1, pending: 1 });
    const { eventActivity } = await prisma.garminPersonalItem.findFirstOrThrow({
      include: { eventActivity: true },
    });
    const { eventActivityId, eventId } = eventActivity!;
    expect(processing.addActivityProcessingJob).toHaveBeenLastCalledWith(
      eventActivityId,
      eventId,
      false,
    );
    expect(emitter.emit).toHaveBeenCalledTimes(1);
    expect(emitter.emit).toHaveBeenCalledWith(
      CoachActivityNoticeEvent.SLUG,
      expect.objectContaining({
        payload: {
          eventId,
          kind: 'ACTIVITY',
          deliveryKey: `import:${eventId}`,
        },
      }),
    );
    // The next sync retries the processing as history, without a new notice
    expect(await run(true)).toMatchObject({ matched: 1, pending: 0 });
    expect(processing.addActivityProcessingJob).toHaveBeenLastCalledWith(
      eventActivityId,
      eventId,
      true,
    );
    expect(emitter.emit).toHaveBeenCalledTimes(1);
  });
  it('imports a manual range as history, without notices', async () => {
    await service.connect(DELETED_USER_ID, dto);
    expect(await run()).toMatchObject({ imported: 1 });
    expect(processing.addActivityProcessingJob).toHaveBeenCalledWith(
      expect.any(Number),
      expect.any(Number),
      true,
    );
    expect(emitter.emit).not.toHaveBeenCalled();
  });
  it('isolates receipts and imported activities when two users supply the same Garmin activity ID', async () => {
    await service.connect(DELETED_USER_ID, dto);
    await service.connect(COACH_USER_ID, dto);
    const other = await prisma.garminPersonalConnection.findUniqueOrThrow({
      where: { athleteId: 2002 },
    });
    await run();
    await service.run({
      connectionId: other.id,
      version: other.version,
      ...range,
    });
    const receipts = await prisma.garminPersonalItem.findMany({
      include: { eventActivity: { include: { event: true } } },
    });
    expect(receipts).toHaveLength(2);
    expect(new Set(receipts.map((v) => v.eventActivity?.externalId)).size).toBe(
      2,
    );
    expect(
      receipts.map((v) => v.eventActivity?.event.athleteId).sort(),
    ).toEqual([2001, 2002]);
  });

  it('does not restore an activity deleted locally', async () => {
    await service.connect(DELETED_USER_ID, dto);
    await run();
    const item = await prisma.garminPersonalItem.findFirstOrThrow();
    await prisma.eventActivity.delete({
      where: { eventActivityId: item.eventActivityId! },
    });
    expect(await run()).toMatchObject({ imported: 0, matched: 1 });
    expect(
      (await prisma.garminPersonalItem.findFirstOrThrow()).eventActivityId,
    ).toBeNull();
  });
  it('keeps concurrent sync attempts from creating duplicate activities', async () => {
    await service.connect(DELETED_USER_ID, dto);
    const outcomes = await Promise.allSettled([run(), run()]);
    expect(outcomes.some((v) => v.status === 'fulfilled')).toBe(true);
    expect(await prisma.garminPersonalItem.count()).toBe(1);
  });
  it.each([
    ['multisport', 'activity', 'FIT_MULTISPORT_UNSUPPORTED'],
    ['cycling', 'course', 'FIT_NOT_ACTIVITY'],
  ])(
    'retains unsupported %s/%s files without re-downloading or counting them as matched',
    async (sport, fileType, reason) => {
      client.download.mockResolvedValue(activityZip(sport, fileType));
      await service.connect(DELETED_USER_ID, dto);
      expect(await run()).toMatchObject({
        imported: 0,
        matched: 0,
        failed: 0,
        skipped: 1,
      });
      expect(await run()).toMatchObject({
        imported: 0,
        matched: 0,
        failed: 0,
        skipped: 1,
      });
      expect(client.download).toHaveBeenCalledTimes(1);
      const item = await prisma.garminPersonalItem.findFirstOrThrow();
      expect(item).toMatchObject({
        skipReason: reason,
        eventActivityId: null,
        needsReview: false,
        processingPending: false,
      });
      expect((await connection()).status).toBe('completed');
    },
  );
  it('leaves out the sports of its filter until the filter changes, deleting nothing', async () => {
    await service.connect(DELETED_USER_ID, {
      ...dto,
      excludedSports: [SPORT_TYPE.CYCLING],
    });
    expect(await run()).toMatchObject({ imported: 0, filtered: 1, skipped: 0 });
    expect(await personalActivities()).toBe(0);
    // The receipt keeps the next sync from downloading it again
    expect(await run()).toMatchObject({ imported: 0, filtered: 1 });
    expect(client.download).toHaveBeenCalledTimes(1);

    // Changing another preference keeps the receipt
    const kept = await service.preferences(DELETED_USER_ID, {
      activities: true,
      automatic: true,
      excludedSports: [SPORT_TYPE.CYCLING],
    });
    expect(kept.preferences.excludedSports).toEqual([SPORT_TYPE.CYCLING]);
    expect(await run()).toMatchObject({ filtered: 1 });
    expect(client.download).toHaveBeenCalledTimes(1);

    // Taken off the filter, the ride comes in with the next sync
    await service.preferences(DELETED_USER_ID, {
      activities: true,
      automatic: true,
      excludedSports: [],
    });
    expect(await run()).toMatchObject({ imported: 1, filtered: 0 });
    expect(await personalActivities()).toBe(1);

    // Excluded again, what was imported stays
    await service.preferences(DELETED_USER_ID, {
      activities: true,
      automatic: true,
      excludedSports: [SPORT_TYPE.CYCLING],
    });
    expect(await run()).toMatchObject({ matched: 1, filtered: 0 });
    expect(await personalActivities()).toBe(1);
  });
  it('keeps malformed/truncated archives retryable without a permanent receipt', async () => {
    await service.connect(DELETED_USER_ID, dto);
    client.download
      .mockResolvedValueOnce(Buffer.from('truncated ZIP'))
      .mockResolvedValue(activityZip());
    expect(await run()).toMatchObject({ imported: 0, failed: 1, skipped: 0 });
    expect(await prisma.garminPersonalItem.count()).toBe(0);
    expect(await run()).toMatchObject({ imported: 1, failed: 0, skipped: 0 });
    expect(client.download).toHaveBeenCalledTimes(2);
  });
  it('keeps transient download failures retryable without a permanent receipt', async () => {
    await service.connect(DELETED_USER_ID, dto);
    client.download.mockRejectedValueOnce(
      new GarminPersonalError('unavailable'),
    );
    await expect(run()).rejects.toMatchObject({ code: 'unavailable' });
    expect(await prisma.garminPersonalItem.count()).toBe(0);
    expect(await run()).toMatchObject({ imported: 1 });
  });
  it('continues after a download access denial and permits a later successful retry without replacing the key', async () => {
    await service.connect(DELETED_USER_ID, dto);
    client.activities.mockResolvedValue([
      { activityId: 'denied' },
      { activityId: 'allowed' },
    ]);
    client.download.mockRejectedValueOnce(
      new GarminPersonalError('access_denied'),
    );
    expect(await run()).toMatchObject({ imported: 1, failed: 1, skipped: 0 });
    expect((await connection()).status).toBe('partial');
    expect((await connection()).error).toBeNull();
    expect(
      await prisma.garminPersonalItem.findFirst({
        where: { externalId: 'denied' },
      }),
    ).toBeNull();
    expect(await run()).toMatchObject({ matched: 2, failed: 0 });
    expect(client.authorize).toHaveBeenCalledTimes(1);
    expect(client.download).toHaveBeenCalledTimes(3);
  });
  it('allows an activity write to take longer than the default five-second transaction', async () => {
    await service.connect(DELETED_USER_ID, dto);
    await prisma.$executeRawUnsafe(
      `CREATE FUNCTION test_slow_personal_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(5.2); RETURN NEW; END $$`,
    );
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER test_slow_personal_insert BEFORE INSERT ON event_activity FOR EACH ROW EXECUTE FUNCTION test_slow_personal_insert()`,
    );
    try {
      expect(await run()).toMatchObject({ imported: 1, failed: 0 });
    } finally {
      await prisma.$executeRawUnsafe(
        'DROP TRIGGER test_slow_personal_insert ON event_activity',
      );
      await prisma.$executeRawUnsafe(
        'DROP FUNCTION test_slow_personal_insert()',
      );
    }
  }, 20000);
  it('rejects preference changes during an active import without aborting it', async () => {
    await service.connect(DELETED_USER_ID, dto);
    const original = await connection();
    let release: (value: Buffer) => void = () => {};
    let started: () => void = () => {};
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    client.download.mockImplementationOnce(() => {
      started();
      return new Promise<Buffer>((resolve) => {
        release = resolve;
      });
    });
    const running = run();
    await ready;
    try {
      const response = await send('', 'PATCH', {
        activities: false,
        automatic: false,
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        message: 'sync_in_progress',
      });
      expect((await connection()).version).toBe(original.version);
    } finally {
      release(activityZip());
    }
    await expect(running).resolves.toMatchObject({ imported: 1 });
    await expect(
      service.preferences(DELETED_USER_ID, {
        activities: false,
        automatic: false,
      }),
    ).resolves.toMatchObject({ preferences: { activities: false } });
  });
  it('matches an existing Strava recording without changing edits or training links', async () => {
    await service.connect(DELETED_USER_ID, dto);
    const activity = await prisma.eventActivity.findUniqueOrThrow({
      where: { eventActivityId: 3501 },
    });
    await prisma.event.update({
      where: { eventId: activity.eventId },
      data: {
        name: 'My edited ride',
        startDate: new Date('2020-01-02T09:00:00Z'),
        endDate: new Date('2020-01-02T09:00:02Z'),
      },
    });
    await prisma.eventActivity.update({
      where: { eventActivityId: 3501 },
      data: {
        provider: 'STRAVA',
        sport: 'CYCLING',
        distance: 6,
        movingTime: 2,
      },
    });
    expect(await run()).toMatchObject({ imported: 0, matched: 1 });
    expect(
      (
        await prisma.event.findUniqueOrThrow({
          where: { eventId: activity.eventId },
        })
      ).name,
    ).toBe('My edited ride');
    expect(
      (
        await prisma.eventTraining.findUniqueOrThrow({
          where: { eventTrainingId: 3101 },
        })
      ).relatedActivityId,
    ).toBe(3501);
    expect(
      (await prisma.garminPersonalItem.findFirstOrThrow()).eventActivityId,
    ).toBe(3501);
  });
  it('does not guess when an overlapping activity is incompatible', async () => {
    await service.connect(DELETED_USER_ID, dto);
    await prisma.event.update({
      where: { eventId: 3002 },
      data: {
        startDate: new Date('2020-01-02T09:00:00Z'),
        endDate: new Date('2020-01-02T10:00:00Z'),
      },
    });
    expect(await run()).toMatchObject({ imported: 0, needsReview: 1 });
    expect((await connection()).status).toBe('partial');
  });
  it('stops in-flight imports after disconnect and deletes the key', async () => {
    await service.connect(DELETED_USER_ID, dto);
    let release: (value: Buffer) => void = () => {};
    let started: () => void = () => {};
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    client.download.mockImplementationOnce(() => {
      started();
      return new Promise<Buffer>((resolve) => {
        release = resolve;
      });
    });
    const running = run();
    await ready;
    await service.disconnect(DELETED_USER_ID);
    release(activityZip());
    await expect(running).rejects.toMatchObject({ code: 'key_required' });
    expect(await prisma.garminPersonalItem.count()).toBe(0);
    expect(await service.status(DELETED_USER_ID)).toMatchObject({
      connected: false,
      status: 'disconnected',
    });
  });
  it('replaces an expired token and retries a revoked bearer only once', async () => {
    client.authorize
      .mockResolvedValueOnce({
        apiKey: dto.apiKey,
        token: 'expired-soon',
        expiresAt: 1,
      })
      .mockResolvedValue({
        apiKey: dto.apiKey,
        token: 'renewed',
        expiresAt: Date.now() + 86400000,
      });
    await service.connect(DELETED_USER_ID, dto);
    client.activities
      .mockRejectedValueOnce(new GarminPersonalError('key_required'))
      .mockResolvedValue([]);
    await run();
    expect(client.authorize).toHaveBeenCalledTimes(3);
    expect(client.activities).toHaveBeenCalledTimes(2);
  });
  it('keeps credentials out of exports and cascades personal connection state on account deletion', async () => {
    await service.connect(DELETED_USER_ID, dto);
    await service.enqueue(DELETED_USER_ID, range);
    await service.run([...jobs.values()].at(-1)!.data);
    const chunks: string[] = [];
    await new AccountExportService(prisma).export(
      DELETED_USER_ID,
      { write: (v) => chunks.push(v), end: () => {} },
      { includeStreams: false },
    );
    const exported = chunks.join('');
    expect(exported).not.toContain(dto.apiKey);
    expect(exported).not.toContain('synthetic-bearer');
    expect(exported).not.toContain('encryptedCredentials');
    expect(
      JSON.parse(exported).athlete.garminPersonalConnection.activities,
    ).toBe(true);
    await new AccountDeletionService(prisma, {
      cancelSubscriptionNow: jest.fn(),
    } as never).deleteAccount(DELETED_USER_ID);
    expect(await prisma.garminPersonalConnection.count()).toBe(0);
    expect(await prisma.garminPersonalItem.count()).toBe(0);
    expect(await prisma.garminPersonalMetricDay.count()).toBe(0);
    expect(await prisma.garminPersonalImportTask.count()).toBe(0);
    expect(await prisma.garminPersonalImportWindow.count()).toBe(0);
    expect(await prisma.garminPersonalImportEntry.count()).toBe(0);
    expect(
      await prisma.user.findUnique({ where: { userId: COACH_USER_ID } }),
    ).not.toBeNull();
  });
  it('validates date windows and coalesces repeated sync requests without key material in the queue', async () => {
    await service.connect(DELETED_USER_ID, dto);
    expect(
      (
        await send('/sync', 'POST', {
          startDate: '2018-01-01',
          endDate: '2020-02-28',
        })
      ).status,
    ).toBe(400);
    await service.enqueue(DELETED_USER_ID, range);
    await service.enqueue(DELETED_USER_ID, range);
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([...jobs.values()])).not.toContain(dto.apiKey);
    await expect(
      service.preferences(DELETED_USER_ID, {
        activities: false,
        automatic: false,
      }),
    ).rejects.toThrow('sync_in_progress');
    await run();
    await service.preferences(DELETED_USER_ID, {
      activities: false,
      automatic: false,
    });
    expect((await send('/sync', 'POST', range)).status).toBe(400);
  });
  it('accepts a full year of history and rejects one day more', async () => {
    await service.connect(DELETED_USER_ID, dto);
    expect(
      (
        await send('/sync', 'POST', {
          startDate: '2019-01-01',
          endDate: '2020-01-02',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await send('/sync', 'POST', {
          startDate: '2019-01-01',
          endDate: '2020-01-01',
        })
      ).status,
    ).toBe(202);
  });
  it('imports a range longer than one window as consecutive Garmin searches', async () => {
    await service.connect(DELETED_USER_ID, dto);
    client.activities.mockImplementation(
      async (
        _credentials: unknown,
        startDate: string,
        _endDate: string,
        start: number,
      ) => {
        if (start !== 0) return [];
        const activityId = {
          '2020-01-01': '111',
          '2020-01-29': '222',
          '2020-02-26': '333',
        }[startDate];
        return activityId
          ? [{ activityId, activityName: `Ride ${activityId}` }]
          : [];
      },
    );
    const starts: Record<string, string> = {
      '111': '2020-01-05T09:00:00Z',
      '222': '2020-02-01T09:00:00Z',
      '333': '2020-03-01T09:00:00Z',
    };
    client.download.mockImplementation(
      async (_credentials: unknown, activityId: string) =>
        activityZip('cycling', 'activity', starts[activityId]),
    );
    const c = await connection();
    const result = await service.run({
      connectionId: c.id,
      version: c.version,
      startDate: '2020-01-01',
      endDate: '2020-03-10',
      automatic: false,
    });
    expect(result).toMatchObject({ imported: 3, truncated: false });
    const calls = client.activities.mock.calls as Array<
      [unknown, string, string, number]
    >;
    expect(calls.map((call) => [call[1], call[2]])).toEqual([
      ['2020-01-01', '2020-01-28'],
      ['2020-01-29', '2020-02-25'],
      ['2020-02-26', '2020-03-10'],
    ]);
    expect((await connection()).status).toBe('completed');
  });
  it('keeps wellness at 28 days when activity history accepts 366 days with both consents enabled', async () => {
    await service.connect(DELETED_USER_ID, { ...dto, metrics: true });
    expect(
      (
        await send('/metrics/sync', 'POST', {
          startDate: '2020-01-01',
          endDate: '2020-01-29',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await send('/sync', 'POST', {
          startDate: '2020-01-01',
          endDate: '2020-12-31',
        })
      ).status,
    ).toBe(202);
    expect(metricJobs).toHaveLength(0);
  });
  it('resumes a multi-window interruption using receipts without duplicating completed activities', async () => {
    await service.connect(DELETED_USER_ID, dto);
    let interrupted = false;
    client.activities.mockImplementation(
      async (_credentials: unknown, startDate: string) => {
        if (startDate === '2020-01-29' && !interrupted) {
          interrupted = true;
          throw new GarminPersonalError('unavailable');
        }
        return [{ activityId: startDate === '2020-01-01' ? '111' : '222' }];
      },
    );
    client.download.mockImplementation(
      async (_credentials: unknown, id: string) =>
        activityZip(
          'cycling',
          'activity',
          id === '111' ? '2020-01-05T09:00:00Z' : '2020-02-01T09:00:00Z',
        ),
    );
    const c = await connection();
    const job = {
      connectionId: c.id,
      version: c.version,
      startDate: '2020-01-01',
      endDate: '2020-02-25',
    };
    await expect(service.run(job)).rejects.toMatchObject({
      code: 'unavailable',
    });
    expect(await prisma.garminPersonalItem.count()).toBe(1);
    expect(await service.run(job)).toMatchObject({
      imported: 1,
      matched: 1,
      failed: 0,
    });
    expect(await prisma.garminPersonalItem.count()).toBe(2);
    expect(client.download.mock.calls.map((call) => call[1])).toEqual([
      '111',
      '222',
    ]);
  });
  it('stops subsequent empty windows after disconnect without reusing the revoked credentials', async () => {
    await service.connect(DELETED_USER_ID, dto);
    const c = await connection();
    client.activities.mockImplementationOnce(async () => {
      await service.disconnect(DELETED_USER_ID);
      return [];
    });
    const job = {
      connectionId: c.id,
      version: c.version,
      startDate: '2020-01-01',
      endDate: '2020-03-10',
    };
    await service.run(job).catch(() => undefined);
    expect(client.activities).toHaveBeenCalledTimes(1);
    expect((await connection()).encryptedCredentials).toBeNull();
    expect(await prisma.garminPersonalItem.count()).toBe(0);
  });

  it('preserves provider cooldown and keeps a delayed activity job reserved for its retry', async () => {
    await service.connect(DELETED_USER_ID, dto);
    const c = await connection();
    const limited = new GarminPersonalError('rate_limited', 3600000);
    client.activities.mockRejectedValueOnce(limited);
    const job = { connectionId: c.id, version: c.version, ...range };
    await expect(service.run(job)).rejects.toBe(limited);
    const waiting = await service.status(DELETED_USER_ID);
    expect(waiting).toMatchObject({ status: 'queued', error: 'rate_limited' });
    expect(new Date(waiting.activeUntil!).getTime()).toBeGreaterThan(
      Date.now() + 3600000,
    );
    await service.enqueue(DELETED_USER_ID, range);
    expect(queue.add).not.toHaveBeenCalled();
    expect((await connection()).version).toBe(c.version);
    // A queue worker may reclaim the provider-wait reservation (no owner lease).
    client.activities.mockResolvedValue([]);
    expect(await service.run(job)).toMatchObject({ failed: 0 });
    expect((await connection()).status).toBe('completed');
  });
  const queuedJob = () => [...jobs.values()].at(-1)!.data;
  it('persists completed windows and outcomes across worker retries without querying completed windows again', async () => {
    await service.connect(DELETED_USER_ID, dto);
    await service.enqueue(DELETED_USER_ID, {
      startDate: '2020-01-01',
      endDate: '2020-03-01',
    });
    const job = queuedJob();
    client.activities
      .mockResolvedValueOnce([{ activityId: '111' }])
      .mockRejectedValueOnce(new GarminPersonalError('rate_limited', 3600000));
    await expect(service.run(job)).rejects.toMatchObject({
      code: 'rate_limited',
    });
    const first = (await service.importHistory(DELETED_USER_ID)).tasks[0];
    expect(first.status).toBe('waiting');
    expect(first.result).toMatchObject({ imported: 1, matched: 0 });
    expect(first.windows.map((w) => w.status)).toEqual([
      'completed',
      'running',
      'queued',
    ]);
    expect(first.nextRetryAt).not.toBeNull();
    client.activities.mockClear().mockResolvedValue([]);
    await service.run(job);
    expect(client.activities.mock.calls.map((c) => c[1])).toEqual([
      '2020-01-29',
      '2020-02-26',
    ]);
    expect(
      (await service.importHistory(DELETED_USER_ID)).tasks[0],
    ).toMatchObject({
      status: 'completed',
      result: { imported: 1, matched: 0 },
    });
    expect(await prisma.garminPersonalItem.count()).toBe(1);
  });

  it('keeps sport-filtered receipts out of the durable import incidents', async () => {
    await service.connect(DELETED_USER_ID, {
      ...dto,
      excludedSports: [SPORT_TYPE.CYCLING],
    });
    await service.enqueue(DELETED_USER_ID, range);
    expect(await service.run(queuedJob())).toMatchObject({
      imported: 0,
      filtered: 1,
      skipped: 0,
    });
    expect(
      (await service.importHistory(DELETED_USER_ID)).tasks[0],
    ).toMatchObject({
      status: 'completed',
      result: { filtered: 1, skipped: 0 },
      incidents: [],
    });
  });

  // Eight days exceeds the importer's seven-day limit. A timer longer than
  // elapsed alone is accepted by current FIT validation, so it is not an
  // invalid-recording fixture for quarantine tests.
  it('isolates a deterministic FIT failure and stops downloading it again with the same parser rule', async () => {
    await service.connect(DELETED_USER_ID, dto);
    client.activities.mockResolvedValue([
      { activityId: '111', activityName: 'Bad timing' },
      { activityId: '222', activityName: 'Good ride' },
    ]);
    client.download.mockImplementation(async (_credentials, id) =>
      activityZip(
        'cycling',
        'activity',
        id === '111' ? '2020-01-02T09:00:00Z' : '2020-01-03T09:00:00Z',
        id === '111' ? 8 * 86400 : 2,
        id === '111' ? 8 * 86400 : 2,
      ),
    );
    await service.enqueue(DELETED_USER_ID, range);
    await service.run(queuedJob());
    const task = (await service.importHistory(DELETED_USER_ID)).tasks[0];
    expect(task).toMatchObject({
      status: 'partial',
      result: { imported: 1, failed: 1 },
    });
    expect(task.incidents[0]).toMatchObject({
      reason: 'application_fix',
      stage: 'parse',
      retryable: false,
      fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    await expect(
      service.resumeImport(DELETED_USER_ID, task.id),
    ).rejects.toMatchObject({ message: 'import_not_retryable' });
    client.download.mockClear();
    await service.enqueue(DELETED_USER_ID, range);
    await service.run(queuedJob());
    expect(client.download).not.toHaveBeenCalled();
    expect(await prisma.garminPersonalItem.count()).toBe(1);
  });

  it('retries an individual transient download after all windows finish and retains its resolved audit', async () => {
    await service.connect(DELETED_USER_ID, dto);
    client.activities.mockResolvedValue([
      { activityId: '111' },
      { activityId: '222' },
    ]);
    client.download
      .mockRejectedValueOnce(new GarminPersonalError('unavailable'))
      .mockResolvedValue(activityZip());
    await service.enqueue(DELETED_USER_ID, range);
    const job = queuedJob();
    await expect(service.run(job)).rejects.toMatchObject({
      code: 'unavailable',
    });
    expect(
      (await service.importHistory(DELETED_USER_ID)).tasks[0].result,
    ).toMatchObject({ imported: 1, failed: 1 });
    client.activities.mockClear();
    client.download.mockResolvedValue(
      activityZip('cycling', 'activity', '2020-01-03T09:00:00Z'),
    );
    await service.run(job);
    expect(client.activities).not.toHaveBeenCalled();
    const task = (await service.importHistory(DELETED_USER_ID)).tasks[0];
    expect(task).toMatchObject({
      status: 'completed',
      result: { imported: 2, failed: 0 },
    });
    expect(task.incidents[0]).toMatchObject({
      reason: 'unavailable',
      retryable: false,
      resolvedAt: expect.any(String),
    });
  });

  it('cancels without deleting credentials, preserves completed windows and resumes with a new delivery version', async () => {
    await service.connect(DELETED_USER_ID, dto);
    await service.enqueue(DELETED_USER_ID, {
      startDate: '2020-01-01',
      endDate: '2020-03-01',
    });
    const old = queuedJob();
    client.activities
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new GarminPersonalError('rate_limited', 3600000));
    await expect(service.run(old)).rejects.toMatchObject({
      code: 'rate_limited',
    });
    expect((await send(`/imports/${old.taskId}/cancel`, 'POST')).status).toBe(
      200,
    );
    expect((await connection()).encryptedCredentials).not.toBeNull();
    expect((await service.importHistory(DELETED_USER_ID)).tasks[0].status).toBe(
      'cancelled',
    );
    expect((await send(`/imports/${old.taskId}/resume`, 'POST')).status).toBe(
      202,
    );
    const next = queuedJob();
    expect(next.version).not.toBe(old.version);
    client.activities.mockClear().mockResolvedValue([]);
    await service.run(old);
    expect(client.activities).not.toHaveBeenCalled();
    await service.run(next);
    expect(client.activities.mock.calls.map((c) => c[1])).toEqual([
      '2020-01-29',
      '2020-02-26',
    ]);
  });

  it('exposes import history and actions only to their owner, including after disconnect', async () => {
    await service.connect(DELETED_USER_ID, dto);
    await service.enqueue(DELETED_USER_ID, range);
    const job = queuedJob();
    expect((await send('/imports', 'GET', undefined, 0)).status).toBe(401);
    expect(
      (await (await send('/imports', 'GET', undefined, COACH_USER_ID)).json())
        .tasks,
    ).toEqual([]);
    expect(
      (
        await send(
          `/imports/${job.taskId}/cancel`,
          'POST',
          undefined,
          COACH_USER_ID,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await send(
          `/imports/${job.taskId}/resume`,
          'POST',
          undefined,
          COACH_USER_ID,
        )
      ).status,
    ).toBe(404);
    await service.disconnect(DELETED_USER_ID);
    const history = await (await send('/imports')).json();
    expect(history.tasks[0].status).toBe('cancelled');
    expect(JSON.stringify(history)).not.toContain(dto.apiKey);
    expect(JSON.stringify(history)).not.toContain('synthetic-bearer');
  });

  it('recovers a lost queue delivery from the durable task', async () => {
    await service.connect(DELETED_USER_ID, dto);
    queue.add.mockRejectedValueOnce(new Error('queue offline'));
    await expect(service.enqueue(DELETED_USER_ID, range)).rejects.toMatchObject(
      { message: 'unavailable' },
    );
    const task = await prisma.garminPersonalImportTask.findFirstOrThrow();
    await prisma.garminPersonalImportTask.update({
      where: { id: task.id },
      data: { nextRetryAt: new Date(Date.now() - 1000) },
    });
    await service.recoverImports();
    const job = queuedJob();
    expect(job.taskId).toBe(task.id);
    await service.run(job);
    expect((await service.importHistory(DELETED_USER_ID)).tasks[0].status).toBe(
      'completed',
    );
  });

  it('keeps abandoned tasks recoverable when the user opens history before the recovery scheduler', async () => {
    await service.connect(DELETED_USER_ID, dto);
    await service.enqueue(DELETED_USER_ID, range);
    const old = queuedJob();
    await prisma.garminPersonalConnection.update({
      where: { id: old.connectionId },
      data: {
        status: 'running',
        leaseId: 'dead-worker',
        leaseUntil: new Date(Date.now() - 1000),
      },
    });
    await prisma.garminPersonalImportTask.update({
      where: { id: old.taskId },
      data: { status: 'running' },
    });
    expect(
      (await service.importHistory(DELETED_USER_ID)).tasks[0],
    ).toMatchObject({ status: 'queued', error: 'unavailable' });
    await prisma.garminPersonalImportTask.update({
      where: { id: old.taskId },
      data: { nextRetryAt: new Date(Date.now() - 1000) },
    });
    await service.recoverImports();
    const next = queuedJob();
    expect(next.version).not.toBe(old.version);
    await service.run(next);
    expect((await service.importHistory(DELETED_USER_ID)).tasks[0].status).toBe(
      'completed',
    );
  });

  it('stops automatic recovery after the bounded dispatch budget without losing the failure reason', async () => {
    await service.connect(DELETED_USER_ID, dto);
    queue.add.mockRejectedValueOnce(new Error('queue offline'));
    await expect(service.enqueue(DELETED_USER_ID, range)).rejects.toMatchObject(
      { message: 'unavailable' },
    );
    const task = await prisma.garminPersonalImportTask.findFirstOrThrow();
    await prisma.garminPersonalImportTask.update({
      where: { id: task.id },
      data: { dispatches: 3, nextRetryAt: new Date(Date.now() - 1000) },
    });
    queue.add.mockClear();
    await service.recoverImports();
    expect(queue.add).not.toHaveBeenCalled();
    expect(
      (await service.importHistory(DELETED_USER_ID)).tasks[0],
    ).toMatchObject({
      status: 'failed',
      error: 'unavailable',
      nextRetryAt: null,
    });
  });

  it('marks exhausted individual retries as partial, permits an explicit new retry cycle and retains total attempts', async () => {
    await service.connect(DELETED_USER_ID, dto);
    client.activities.mockResolvedValue([{ activityId: '111' }]);
    client.download.mockRejectedValue(new GarminPersonalError('unavailable'));
    await service.enqueue(DELETED_USER_ID, range);
    const job = queuedJob();
    await expect(service.run(job, false)).rejects.toMatchObject({
      code: 'unavailable',
    });
    await expect(service.run(job, false)).rejects.toMatchObject({
      code: 'unavailable',
    });
    await service.run(job, true);
    let t = (await service.importHistory(DELETED_USER_ID)).tasks[0];
    expect(t).toMatchObject({ status: 'partial', result: { failed: 1 } });
    expect(t.incidents[0].attempts).toBe(3);
    await service.resumeImport(DELETED_USER_ID, t.id);
    client.download.mockResolvedValue(activityZip());
    client.activities.mockClear();
    await service.run(queuedJob(), true);
    expect(client.activities).not.toHaveBeenCalled();
    t = (await service.importHistory(DELETED_USER_ID)).tasks[0];
    expect(t).toMatchObject({
      status: 'completed',
      result: { failed: 0, imported: 1 },
    });
    expect(t.incidents[0].attempts).toBe(4);
  });

  it('does not replace a provider-delayed task during scheduled recovery or accept an early manual resume', async () => {
    await service.connect(DELETED_USER_ID, dto);
    await service.enqueue(DELETED_USER_ID, range);
    const job = queuedJob();
    client.activities.mockRejectedValueOnce(
      new GarminPersonalError('rate_limited', 3600000),
    );
    await expect(service.run(job)).rejects.toMatchObject({
      code: 'rate_limited',
    });
    await prisma.garminPersonalImportTask.update({
      where: { id: job.taskId },
      data: { updatedAt: new Date(Date.now() - 30 * 60000) },
    });
    queue.add.mockClear();
    await service.recoverImports();
    expect(queue.add).not.toHaveBeenCalled();
    await expect(
      service.resumeImport(DELETED_USER_ID, job.taskId!),
    ).rejects.toMatchObject({ message: 'sync_in_progress' });
    expect((await service.importHistory(DELETED_USER_ID)).tasks[0].status).toBe(
      'waiting',
    );
  });
  it('permits a quarantined source to be reconsidered after a compatible parser rule version changes', async () => {
    await service.connect(DELETED_USER_ID, dto);
    client.download.mockResolvedValue(
      activityZip('cycling', 'activity', '2020-01-02T09:00:00Z', 8 * 86400, 8 * 86400),
    );
    await service.enqueue(DELETED_USER_ID, range);
    await service.run(queuedJob());
    const taskId = queuedJob().taskId!;
    await prisma.garminPersonalImportEntry.updateMany({
      where: { taskId },
      data: { ruleVersion: 'fit-import-0' },
    });
    expect(
      (await service.importHistory(DELETED_USER_ID)).tasks[0].canResume,
    ).toBe(true);
    client.download.mockResolvedValue(activityZip());
    await service.resumeImport(DELETED_USER_ID, taskId);
    await service.run(queuedJob());
    expect(
      (await service.importHistory(DELETED_USER_ID)).tasks[0],
    ).toMatchObject({
      status: 'completed',
      result: { imported: 1, failed: 0 },
    });
  });

  it('reports resume eligibility from all incidents even when the UI diagnostic list is capped', async () => {
    await service.connect(DELETED_USER_ID, dto);
    await service.enqueue(DELETED_USER_ID, range);
    const taskId = queuedJob().taskId!;
    await service.cancelImport(DELETED_USER_ID, taskId);
    await prisma.garminPersonalImportTask.update({
      where: { id: taskId },
      data: { status: 'partial' },
    });
    await prisma.garminPersonalImportWindow.updateMany({
      where: { taskId },
      data: { status: 'completed' },
    });
    await prisma.garminPersonalImportEntry.createMany({
      data: Array.from({ length: 101 }, (_, i) => ({
        taskId,
        externalId: String(i + 1),
        name: 'Synthetic issue',
        outcome: 'failed',
        reason: i === 0 ? 'unavailable' : 'application_fix',
        stage: 'parse',
        retryable: i === 0,
        ruleVersion: 'fit-import-1',
      })),
    });
    const task = (await service.importHistory(DELETED_USER_ID)).tasks[0];
    expect(task.incidentCount).toBe(101);
    expect(task.incidents).toHaveLength(100);
    expect(task.incidents.some((i) => i.retryable)).toBe(false);
    expect(task.canResume).toBe(true);
  });

  it('uses the persisted date windows rather than a corrupted queue range when recovering a durable import', async () => {
    await service.connect(DELETED_USER_ID, dto);
    await service.enqueue(DELETED_USER_ID, range);
    const job = queuedJob();
    client.activities.mockResolvedValue([]);
    await service.run({
      ...job,
      startDate: '1999-01-01',
      endDate: '1999-01-02',
    });
    expect(client.activities.mock.calls.map((c) => [c[1], c[2]])).toEqual([
      [range.startDate, range.endDate],
    ]);
  });
  it('does not reset a completed import when the queue acknowledgement is lost', async () => {
    await service.connect(DELETED_USER_ID, dto);
    queue.add.mockImplementationOnce(async (_name, data) => {
      await service.run(data);
      throw new Error('lost queue acknowledgement');
    });
    await expect(service.enqueue(DELETED_USER_ID, range)).rejects.toMatchObject(
      { message: 'unavailable' },
    );
    expect(
      (await service.importHistory(DELETED_USER_ID)).tasks[0],
    ).toMatchObject({
      status: 'completed',
      error: null,
      result: { imported: 1 },
    });
    expect((await connection()).status).toBe('completed');
  });

  it('does not alter a newer import created while an older status snapshot is being reconciled', async () => {
    await service.connect(DELETED_USER_ID, dto);
    const update = prisma.garminPersonalImportTask.updateMany.bind(
      prisma.garminPersonalImportTask,
    );
    const spy = jest.spyOn(prisma.garminPersonalImportTask, 'updateMany');
    spy.mockImplementationOnce((async (args: Parameters<typeof update>[0]) => {
      await service.enqueue(DELETED_USER_ID, range);
      return update(args);
    }) as never);
    try {
      const task = (await service.importHistory(DELETED_USER_ID)).tasks[0];
      expect(task).toMatchObject({
        status: 'queued',
        error: null,
        nextRetryAt: null,
      });
    } finally {
      spy.mockRestore();
    }
  });
  it('reports provider truncation separately from failed activity files', async () => {
    await service.connect(DELETED_USER_ID, dto);
    await service.enqueue(DELETED_USER_ID, range);
    const taskId = queuedJob().taskId!;
    await prisma.garminPersonalImportEntry.create({
      data: {
        taskId,
        externalId: 'window-0',
        name: 'Synthetic date window',
        outcome: 'window',
        reason: 'truncated',
        stage: 'search',
        ruleVersion: 'fit-import-1',
      },
    });
    const task = (await service.importHistory(DELETED_USER_ID)).tasks[0];
    expect(task.result).toMatchObject({ failed: 0, truncated: true });
    expect(task.incidents[0]).toMatchObject({
      reason: 'truncated',
      stage: 'search',
      retryable: false,
    });
  });
});
