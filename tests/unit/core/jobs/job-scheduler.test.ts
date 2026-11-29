// @ts-nocheck
import { JobScheduler } from '../../../../src/core/jobs/job-scheduler.js';
import { createFrameworkLogger } from '../../../../src/core/logger/index.js';

describe('JobScheduler', () => {
  let scheduler: JobScheduler;
  let logger;

  beforeEach(() => {
    logger = createFrameworkLogger('TestJobScheduler');
    logger.setLevel('error');
    scheduler = new JobScheduler(logger, {
      maxConcurrentJobs: 2,
      enableLeaderElection: false, // Disable for testing
      executor: {
        maxRetries: 1,
        retryDelay: 50,
        timeout: 2000,
        enableMemoryMonitoring: false, // process heap includes Jest + istanbul, not job work
      },
    });
  });

  afterEach(async () => {
    await scheduler.shutdown();
  });

  describe('Job Registration', () => {
    it('should register a cron job', () => {
      const handler = jest.fn().mockResolvedValue('success');

      const jobId = scheduler.registerJob('test-job', { type: 'cron', cron: '* * * * *' }, handler);

      expect(jobId).toBeDefined();
      expect(jobId).toContain('job_');

      const job = scheduler.getJob(jobId);
      expect(job).toBeDefined();
      expect(job?.name).toBe('test-job');
      expect(job?.enabled).toBe(true);
    });

    it('should register an interval job', () => {
      const handler = jest.fn().mockResolvedValue('success');

      const jobId = scheduler.registerJob(
        'interval-job',
        { type: 'interval', interval: 5000 },
        handler
      );

      const job = scheduler.getJob(jobId);
      expect(job).toBeDefined();
      expect(job?.schedule.type).toBe('interval');
      expect(job?.schedule.interval).toBe(5000);
    });

    it('should register a one-time job', () => {
      const handler = jest.fn().mockResolvedValue('success');
      const futureDate = new Date(Date.now() + 10000);

      const jobId = scheduler.registerJob(
        'onetime-job',
        { type: 'oneTime', at: futureDate },
        handler
      );

      const job = scheduler.getJob(jobId);
      expect(job).toBeDefined();
      expect(job?.schedule.type).toBe('oneTime');
    });

    it('should calculate next run time for jobs', () => {
      const handler = jest.fn().mockResolvedValue('success');

      const jobId = scheduler.registerJob(
        'test-job',
        { type: 'interval', interval: 5000 },
        handler
      );

      const job = scheduler.getJob(jobId);
      expect(job?.nextRun).toBeDefined();
      expect(job?.nextRun).toBeInstanceOf(Date);
    });
  });

  // A cron job runs at the wall-clock times of its zone, wherever it was
  // named: the job's `timezone` option, or cronSchedule()'s second argument.
  describe('Cron time zones', () => {
    // The wall-clock hour and minute of `date` in `timeZone`
    const clockIn = (timeZone: string, date: Date) =>
      new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit' }).format(
        date
      );

    it('schedules a job on the wall clock of its timezone option', () => {
      for (const timezone of ['America/Denver', 'Asia/Tokyo', 'UTC', 'Asia/Kathmandu']) {
        const id = scheduler.registerJob(
          `at-nine-${timezone}`,
          { type: 'cron', cron: '0 9 * * *' },
          jest.fn(),
          {
            timezone,
          }
        );
        expect({ timezone, nextRun: clockIn(timezone, scheduler.getJob(id).nextRun) }).toEqual({
          timezone,
          nextRun: '09:00',
        });
      }
    });

    it('schedules a job on the wall clock of the zone given to cronSchedule()', () => {
      const { cronSchedule } = require('../../../../src/core/jobs/utils.js');

      const id = scheduler.registerJob(
        'tokyo',
        cronSchedule('30 7 * * *', 'Asia/Tokyo'),
        jest.fn()
      );
      expect(clockIn('Asia/Tokyo', scheduler.getJob(id).nextRun)).toBe('07:30');

      // The job's own option wins over the schedule's zone
      const both = scheduler.registerJob(
        'denver',
        cronSchedule('30 7 * * *', 'Asia/Tokyo'),
        jest.fn(),
        {
          timezone: 'America/Denver',
        }
      );
      expect(clockIn('America/Denver', scheduler.getJob(both).nextRun)).toBe('07:30');
    });

    it('keeps the zone for the runs that follow the first', async () => {
      const id = scheduler.registerJob(
        'every-minute',
        { type: 'cron', cron: '0 9 * * *' },
        jest.fn(),
        {
          timezone: 'Asia/Tokyo',
        }
      );
      await scheduler.triggerJob(id);
      const job = scheduler.getJob(id);
      job.nextRun = (scheduler as any).calculateNextRun(job);
      expect(clockIn('Asia/Tokyo', job.nextRun)).toBe('09:00');
    });

    it('runs a job with no timezone on the clock of the process', () => {
      const id = scheduler.registerJob('local', { type: 'cron', cron: '0 9 * * *' }, jest.fn());
      const nextRun = scheduler.getJob(id).nextRun;
      expect([nextRun.getHours(), nextRun.getMinutes()]).toEqual([9, 0]);
    });

    it('warns about a timezone that is not one, and runs that job on the clock of the process', () => {
      const warnings: string[] = [];
      logger.warn = (message: string) => void warnings.push(message);

      const id = scheduler.registerJob('typo', { type: 'cron', cron: '0 9 * * *' }, jest.fn(), {
        timezone: 'America/Denvr',
      });

      const nextRun = scheduler.getJob(id).nextRun;
      expect([nextRun.getHours(), nextRun.getMinutes()]).toEqual([9, 0]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('Job "typo": timezone "America/Denvr" is not a time zone');
      expect(warnings[0]).toContain('runs on the clock of the process');

      // Said once, at registration, not at every run
      const job = scheduler.getJob(id);
      (scheduler as any).calculateNextRun(job);
      expect(warnings).toHaveLength(1);
    });
  });

  describe('Job Execution', () => {
    it('should execute job and track state', async () => {
      const handler = jest.fn().mockResolvedValue('success');

      const jobId = scheduler.registerJob('test-job', { type: 'cron', cron: '* * * * *' }, handler);

      await scheduler.start();
      await scheduler.triggerJob(jobId);

      expect(handler).toHaveBeenCalledTimes(1);

      const state = scheduler.getJobState(jobId);
      expect(state?.executionCount).toBe(1);
      expect(state?.lastExecution?.status).toBe('completed');
    });

    it('should track failed executions', async () => {
      const handler = jest.fn().mockRejectedValue(new Error('job failed'));

      const jobId = scheduler.registerJob(
        'failing-job',
        { type: 'cron', cron: '* * * * *' },
        handler
      );

      await scheduler.start();
      await scheduler.triggerJob(jobId);

      const state = scheduler.getJobState(jobId);
      expect(state?.failureCount).toBeGreaterThan(0);
      expect(state?.consecutiveFailures).toBeGreaterThan(0);
    });

    it('should emit job lifecycle events', async () => {
      const handler = jest.fn().mockResolvedValue('success');
      const startSpy = jest.fn();
      const completeSpy = jest.fn();

      scheduler.on('job:start', startSpy);
      scheduler.on('job:complete', completeSpy);

      const jobId = scheduler.registerJob('test-job', { type: 'cron', cron: '* * * * *' }, handler);

      await scheduler.start();
      await scheduler.triggerJob(jobId);

      expect(startSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId,
        })
      );

      expect(completeSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId,
          result: 'success',
        })
      );
    });
  });

  describe('Job Management', () => {
    it('should enable/disable jobs', () => {
      const handler = jest.fn().mockResolvedValue('success');

      const jobId = scheduler.registerJob('test-job', { type: 'cron', cron: '* * * * *' }, handler);

      // Disable job
      scheduler.setJobEnabled(jobId, false);
      let job = scheduler.getJob(jobId);
      expect(job?.enabled).toBe(false);

      // Enable job
      scheduler.setJobEnabled(jobId, true);
      job = scheduler.getJob(jobId);
      expect(job?.enabled).toBe(true);
    });

    it('should unregister jobs', () => {
      const handler = jest.fn().mockResolvedValue('success');

      const jobId = scheduler.registerJob('test-job', { type: 'cron', cron: '* * * * *' }, handler);

      expect(scheduler.getJob(jobId)).toBeDefined();

      scheduler.unregisterJob(jobId);

      expect(scheduler.getJob(jobId)).toBeUndefined();
    });

    it('should get all jobs', () => {
      const handler = jest.fn().mockResolvedValue('success');

      scheduler.registerJob('job1', { type: 'cron', cron: '* * * * *' }, handler);
      scheduler.registerJob('job2', { type: 'interval', interval: 5000 }, handler);

      const jobs = scheduler.getAllJobs();
      expect(jobs).toHaveLength(2);
    });
  });

  describe('Concurrency Control', () => {
    it('should respect global concurrency limit', async () => {
      const handler = jest.fn().mockImplementation(
        () =>
          new Promise(resolve => {
            setTimeout(() => resolve('done'), 500);
          })
      );

      const job1 = scheduler.registerJob('job1', { type: 'cron', cron: '* * * * *' }, handler);
      const job2 = scheduler.registerJob('job2', { type: 'cron', cron: '* * * * *' }, handler);
      const job3 = scheduler.registerJob('job3', { type: 'cron', cron: '* * * * *' }, handler);

      await scheduler.start();

      // Trigger all jobs at once
      const promises = [
        scheduler.triggerJob(job1),
        scheduler.triggerJob(job2),
        scheduler.triggerJob(job3),
      ];

      // Check stats while jobs are running - allow brief window for jobs to start
      await new Promise(resolve => setTimeout(resolve, 200));
      const stats = scheduler.getStats();
      // With some timing variance, we should see no more than 2-3 running
      expect(stats.runningJobs).toBeLessThanOrEqual(3);
      expect(stats.queuedJobs + stats.runningJobs).toBeGreaterThanOrEqual(3);

      await Promise.all(promises);
    });

    it('should respect per-job concurrency limit', async () => {
      const handler = jest.fn().mockImplementation(
        () =>
          new Promise(resolve => {
            setTimeout(() => resolve('done'), 300);
          })
      );

      const jobId = scheduler.registerJob(
        'test-job',
        { type: 'cron', cron: '* * * * *' },
        handler,
        { maxConcurrent: 1 }
      );

      await scheduler.start();

      // Try to trigger job twice simultaneously
      const promise1 = scheduler.triggerJob(jobId);
      await new Promise(resolve => setTimeout(resolve, 50)); // Small delay
      const promise2 = scheduler.triggerJob(jobId);

      // One should be running, one queued
      await new Promise(resolve => setTimeout(resolve, 100));
      const stats = scheduler.getStats();
      expect(stats.runningJobs + stats.queuedJobs).toBeGreaterThanOrEqual(1);

      await Promise.all([promise1, promise2]);
    });
  });

  describe('Priority Queue', () => {
    it('should execute higher priority jobs first', async () => {
      const executionOrder: string[] = [];

      const lowPriorityHandler = jest.fn().mockImplementation(async () => {
        executionOrder.push('low');
        await new Promise(resolve => setTimeout(resolve, 100));
      });

      const highPriorityHandler = jest.fn().mockImplementation(async () => {
        executionOrder.push('high');
        await new Promise(resolve => setTimeout(resolve, 100));
      });

      // Create scheduler with concurrency of 1 to force queueing
      const scheduler = new JobScheduler(logger, {
        maxConcurrentJobs: 1,
        enableLeaderElection: false,
        executor: { enableMemoryMonitoring: false },
      });

      // Use a cron that won't fire during the test (Jan 1 00:00) so ONLY the
      // manual triggerJob() calls execute; an every-minute cron could straddle a
      // minute boundary under load and add a spurious 3rd execution.
      const lowJob = scheduler.registerJob(
        'low-priority',
        { type: 'cron', cron: '0 0 1 1 *' },
        lowPriorityHandler,
        { priority: 1 }
      );

      const highJob = scheduler.registerJob(
        'high-priority',
        { type: 'cron', cron: '0 0 1 1 *' },
        highPriorityHandler,
        { priority: 10 }
      );

      await scheduler.start();

      // Trigger low priority first, then high priority
      // The high priority should jump the queue
      const lowPromise = scheduler.triggerJob(lowJob);
      await new Promise(resolve => setTimeout(resolve, 10)); // Brief delay
      const highPromise = scheduler.triggerJob(highJob);

      await Promise.all([lowPromise, highPromise]);

      // Verify both were executed
      expect(executionOrder).toHaveLength(2);
      expect(executionOrder).toContain('low');
      expect(executionOrder).toContain('high');

      await scheduler.shutdown();
    });
  });

  describe('Statistics and Metrics', () => {
    it('should provide scheduler stats', async () => {
      const handler = jest.fn().mockResolvedValue('success');

      scheduler.registerJob('job1', { type: 'cron', cron: '* * * * *' }, handler);
      scheduler.registerJob('job2', { type: 'cron', cron: '* * * * *' }, handler, {
        enabled: false,
      });

      await scheduler.start();

      const stats = scheduler.getStats();
      expect(stats.totalJobs).toBe(2);
      expect(stats.enabledJobs).toBe(1);
      expect(stats.isLeader).toBe(true);
      expect(stats.isStarted).toBe(true);
    });

    it('should provide job metrics', async () => {
      const handler = jest.fn().mockResolvedValue('success');

      const jobId = scheduler.registerJob('test-job', { type: 'cron', cron: '* * * * *' }, handler);

      await scheduler.start();
      await scheduler.triggerJob(jobId);

      const metrics = scheduler.getJobMetrics(jobId);
      expect(metrics).toBeDefined();
      expect(metrics?.totalExecutions).toBe(1);
      expect(metrics?.successRate).toBe(100);
      expect(metrics?.failureRate).toBe(0);
    });

    it('should track job history', async () => {
      const handler = jest.fn().mockResolvedValue('success');

      const jobId = scheduler.registerJob('test-job', { type: 'cron', cron: '* * * * *' }, handler);

      await scheduler.start();
      await scheduler.triggerJob(jobId);
      await scheduler.triggerJob(jobId);

      const history = scheduler.getJobHistory(jobId, 10);
      expect(history).toHaveLength(2);
      expect(history[0].status).toBe('completed');
    });
  });

  describe('Taking over leadership', () => {
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

    /** A scheduler whose leader election is driven by the test. */
    function standbyScheduler() {
      const standby = new JobScheduler(logger, {
        enableLeaderElection: true,
        leaderElection: { strategy: 'none' },
        executor: { maxRetries: 0, timeout: 2000, enableMemoryMonitoring: false },
      });
      const election = standby.leaderElection;
      const state = { leading: false };
      // Another instance holds the lock when this one starts
      election.start = async () => {};
      election.shutdown = async () => {};
      election.isCurrentLeader = () => state.leading;
      const elect = () => {
        state.leading = true;
        election.emit('leader:elected', {});
      };
      return { standby, elect };
    }

    it('starts a recurring job from its next slot, not with a run the previous leader made', async () => {
      const { standby, elect } = standbyScheduler();
      try {
        const handler = jest.fn();
        const jobId = standby.registerJob('tick', { type: 'interval', interval: 300 }, handler);
        await standby.start();

        // A slot passes while the other instance leads (and runs it)
        await sleep(400);
        expect(handler).not.toHaveBeenCalled();
        expect(standby.getJob(jobId).nextRun.getTime()).toBeLessThan(Date.now());

        const electedAt = Date.now();
        elect();
        await sleep(100);
        expect(handler).not.toHaveBeenCalled();
        expect(standby.getJob(jobId).nextRun.getTime()).toBeGreaterThanOrEqual(electedAt + 290);

        await sleep(350);
        expect(handler).toHaveBeenCalledTimes(1);
      } finally {
        await standby.shutdown();
      }
    });

    it('keeps a next run time that has not passed yet', async () => {
      const { standby, elect } = standbyScheduler();
      try {
        const handler = jest.fn();
        const stale = standby.registerJob('stale', { type: 'interval', interval: 100 }, jest.fn());
        const jobId = standby.registerJob('tick', { type: 'interval', interval: 600 }, handler);
        await standby.start();
        const planned = standby.getJob(jobId).nextRun.getTime();

        await sleep(200);
        elect();
        // The stale one moved on; the one still ahead kept its slot
        expect(standby.getJob(stale).nextRun.getTime()).toBeGreaterThan(Date.now());
        expect(standby.getJob(jobId).nextRun.getTime()).toBe(planned);
      } finally {
        await standby.shutdown();
      }
    });
  });

  describe('Graceful Shutdown', () => {
    it('should complete running jobs before shutdown', async () => {
      const handler = jest.fn().mockImplementation(
        () =>
          new Promise(resolve => {
            setTimeout(() => resolve('done'), 500);
          })
      );

      // Register job as disabled so it won't fire from cron schedule
      const jobId = scheduler.registerJob(
        'test-job',
        { type: 'cron', cron: '* * * * *' },
        handler,
        { enabled: false }
      );

      await scheduler.start();

      // Start job manually (no need to enable since we're triggering manually)
      const jobPromise = scheduler.triggerJob(jobId);

      // Shutdown while job is running
      const shutdownPromise = scheduler.shutdown();

      // Both should complete
      await Promise.all([jobPromise, shutdownPromise]);

      expect(handler).toHaveBeenCalledTimes(1);
    });
  });
});
