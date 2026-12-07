import { type Job, Queue, QueueEvents, Worker } from 'bullmq';
import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';

import { GarminPersonalError } from './garmin-personal-client';
import { PERSONAL_METRICS_JOB } from './garmin-personal-metrics-service';
import { GarminPersonalProcessor } from './garmin-personal-processor';

jest.mock('@garmin/fitsdk', () => ({}));
const redisUrl = process.env.INTEGRATION_REDIS_URL;
// CI and scripts/verify.sh supply disposable Redis. Ad-hoc PostgreSQL-only
// runs can omit it without contacting a developer's normal Redis instance.
const redisSuite = redisUrl ? describe : describe.skip;
redisSuite('Garmin Personal real BullMQ retry scheduling', () => {
  let redis: Redis,
    queue: Queue,
    events: QueueEvents,
    worker: Worker | undefined;
  beforeEach(async () => {
    redis = new Redis(redisUrl!, { maxRetriesPerRequest: null });
    const name = 'personal-integration-' + randomUUID();
    queue = new Queue(name, { connection: redis });
    events = new QueueEvents(name, { connection: redis });
    await events.waitUntilReady();
  });
  afterEach(async () => {
    await worker?.close();
    worker = undefined;
    await events.close();
    await queue.obliterate({ force: true });
    await queue.close();
    await redis.quit();
  });
  it.each(['pull', PERSONAL_METRICS_JOB])(
    'defers %s for Retry-After without exhausting its single attempt',
    async (name) => {
      const starts: number[] = [];
      const run = jest.fn().mockImplementation(async () => {
        starts.push(Date.now());
        if (starts.length === 1)
          throw new GarminPersonalError('rate_limited', 100);
        return { done: true };
      });
      const processor = new GarminPersonalProcessor(
        { run } as never,
        { run } as never,
      );
      worker = new Worker(
        queue.name,
        (job, token) => processor.process(job as Job, token),
        { connection: redis, concurrency: 1 },
      );
      const job = await queue.add(name, {}, { attempts: 1 });
      expect(await job.waitUntilFinished(events, 10000)).toEqual({
        done: true,
      });
      expect(run).toHaveBeenCalledTimes(2);
      expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(100);
      expect(await job.getState()).toBe('completed');
    },
  );
  it('stops rejected credentials despite a larger queue retry budget', async () => {
    const run = jest
      .fn()
      .mockRejectedValue(new GarminPersonalError('key_required'));
    const processor = new GarminPersonalProcessor(
      { run } as never,
      {} as never,
    );
    worker = new Worker(
      queue.name,
      (job, token) => processor.process(job as Job, token),
      { connection: redis, concurrency: 1 },
    );
    const job = await queue.add('pull', {}, { attempts: 3 });
    await expect(job.waitUntilFinished(events, 10000)).rejects.toThrow(
      'key_required',
    );
    expect(run).toHaveBeenCalledTimes(1);
  });
  it('uses the bounded queue retry budget for a transient service failure', async () => {
    const run = jest
      .fn()
      .mockRejectedValueOnce(new GarminPersonalError('unavailable'))
      .mockResolvedValueOnce({ done: true });
    const processor = new GarminPersonalProcessor(
      { run } as never,
      {} as never,
    );
    worker = new Worker(
      queue.name,
      (job, token) => processor.process(job as Job, token),
      { connection: redis, concurrency: 1 },
    );
    const job = await queue.add(
      'pull',
      { taskId: 42 },
      { attempts: 2, backoff: { type: 'fixed', delay: 10 } },
    );
    expect(await job.waitUntilFinished(events, 10000)).toEqual({ done: true });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0][1]).toBe(false);
    expect(run.mock.calls[1][1]).toBe(true);
  });
});
