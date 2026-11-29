# MoroJS Jobs - Production-Grade Background Job Scheduling

## Overview

MoroJS now includes a built-in, zero-dependency job scheduling system for background tasks. Inspired by enterprise cron systems, it provides resilience, observability, and distributed system support out of the box.

## Quick Start

```typescript
import { createApp } from '@morojs/moro';

const app = await createApp({
  jobs: {
    enabled: true, // Enable job scheduler
  },
});

// Simple cron job - runs daily at 2 AM
app.job('cleanup-old-data', '0 2 * * *', async () => {
  await database.cleanupOldRecords();
});

// Interval-based job - runs every 5 minutes
app.job('health-check', '5m', async ctx => {
  console.log(`Health check ${ctx.executionId}`);
  await checkSystemHealth();
});

// Advanced configuration
app.job(
  'generate-report',
  '@daily',
  async ctx => {
    const report = await generateDailyReport();
    return report;
  },
  {
    timeout: 60000, // 1 minute timeout
    maxRetries: 3,
    retryBackoff: 'exponential',
    priority: 10, // Higher priority
    onError: (ctx, error) => {
      console.error(`Report generation failed`, error);
    },
  }
);

app.listen(3000);
```

## Features

### Production-Ready Resilience

- **Automatic Retries**: Configurable retry logic with exponential backoff + jitter
- **Circuit Breaker**: Per-job circuit breakers prevent cascading failures
- **Timeout Enforcement**: Jobs that hang are automatically cancelled
- **Memory Monitoring**: Detects and prevents memory leaks in long-running jobs
- **Graceful Shutdown**: Waits for running jobs to complete before shutdown

### Distributed Systems Support

- **Leader Election**: File-based or Redis-based leader election
- **K8s Awareness**: Automatically detects Kubernetes environments
- **Cluster Mode**: Only runs jobs on primary process/worker
- **Crash Recovery**: Restores job state and resumes after crashes

### Observability

- **Full Metrics**: Track executions, failures, duration, memory usage
- **Event Emission**: Subscribe to all job lifecycle events
- **Health Checks**: Built-in health status monitoring
- **Execution History**: Maintains history of past job executions
- **State Persistence**: Optional job state persistence to disk

### Flexible Scheduling

- **Cron Expressions**: Standard 5-field cron syntax + macros
- **Interval-Based**: Simple interval strings (`'5m'`, `'1h'`, `'30s'`)
- **One-Time Jobs**: Schedule for a specific date/time
- **Timezone Support**: Run a cron job on the wall clock of any time zone

## Schedule Formats

### Cron Expressions

```typescript
// Standard cron (minute hour day month weekday)
app.job('backup', '0 3 * * *', backupDatabase); // Daily at 3 AM
app.job('report', '0 9 * * 1', weeklyReport); // Mondays at 9 AM

// Cron macros
app.job('hourly-task', '@hourly', task);
app.job('daily-task', '@daily', task);
app.job('weekly-task', '@weekly', task);
app.job('monthly-task', '@monthly', task);
```

### Interval Strings

```typescript
app.job('health-check', '5m', healthCheck); // Every 5 minutes
app.job('cache-cleanup', '1h', cleanCache); // Every hour
app.job('quick-task', '30s', quickTask); // Every 30 seconds
app.job('nightly-job', '1d', nightlyJob); // Every day
```

### Programmatic Schedules

```typescript
import { everyInterval, cronSchedule, oneTimeAt } from '@morojs/moro';

// Interval-based
app.job('task1', everyInterval('10m'), handler);

// Cron-based with timezone
app.job('task2', cronSchedule('0 9 * * *', 'America/New_York'), handler);

// One-time execution
const futureDate = new Date('2025-12-25T00:00:00Z');
app.job('task3', oneTimeAt(futureDate), handler);
```

### Time zones

The five fields of a cron expression name wall-clock times. Which wall clock
is the job's `timezone`: an IANA time zone name such as `'America/Denver'`,
`'Asia/Tokyo'` or `'UTC'`.

```typescript
// 9:00 on Fridays in Denver: 16:00 UTC in winter, 15:00 UTC in summer,
// whatever the time zone of the server
app.job('weekly-email', '0 9 * * 5', sendWeeklyEmail, { timezone: 'America/Denver' });

// The same zone, given with the schedule
app.job('weekly-email', cronSchedule('0 9 * * 5', 'America/Denver'), sendWeeklyEmail);
```

- **No `timezone`:** the fields are read on the clock of the process, which
  is its `TZ` environment variable, or the host's zone without one. In a
  container that is usually UTC, and on a laptop it is not, so name the zone
  for any job whose hour matters.
- **Both given:** the job's `timezone` option wins over the zone given to
  `cronSchedule()`.
- **A name that is not a time zone** (`'America/Denvr'`) cannot be honoured:
  the job is registered, runs on the clock of the process, and a warning
  names the job and the value when it is registered.
- **Clock changes** are followed minute by minute, as they happen. A wall
  time that a change skips does not occur that day, and the job does not run
  for it: `'30 2 * * *'` in `America/Denver` does not run on the night
  clocks go forward. A wall time that occurs twice runs twice:
  `'30 1 * * *'` runs at both 01:30s on the night clocks go back. An hourly
  job runs 23 and 25 times on those two days. Schedule a daily job outside
  the hour that changes (in most zones, away from 01:00 to 03:00) when it
  must run exactly once a day.

Interval schedules (`'5m'`) and one-time schedules have no time zone: an
interval counts from when the job is scheduled, and a `Date` is an instant.

## Configuration

### Basic Configuration

```typescript
const app = await createApp({
  jobs: {
    enabled: true,
    maxConcurrentJobs: 10,
    gracefulShutdownTimeout: 30000,
  },
});
```

### Leader Election (for distributed systems)

```typescript
const app = await createApp({
  jobs: {
    enabled: true,
    leaderElection: {
      enabled: true,
      strategy: 'file', // 'file' | 'redis' | 'none'
      // Default: <os.tmpdir()>/moro-jobs-leader-<id>.lock, where <id> is derived from the
      // app's working directory (instances started from the same directory share one lock)
      lockPath: '/tmp/moro-jobs-leader.lock',
      lockTimeout: 30000,
      heartbeatInterval: 10000,
    },
  },
});
```

Leader election starts with the first job. An app that registers none takes
no lock: no lock file is created, nothing is written every heartbeat, and
`app.getSchedulerHealth()` reports `healthy` with the message
`No jobs registered` (`app.getJobStats().isLeader` is `false` there: there is
nothing to lead). A job registered after `listen()` starts the election
then.

The `'file'` strategy elects one leader among processes that share the lock
file: one host, or several hosts on a shared volume. The lock is created
exclusively, and a lock whose leader has gone (no heartbeat for
`lockTimeout`) is taken over by exactly one of the instances that find it,
so processes that start together after a crash do not both lead. Before each
scheduled run the leader reads the lock again and runs the job only if the
lock still names it; an instance that has lost the lock (after a stall longer
than `lockTimeout`, say) steps down there instead of running the job beside
the new leader. A leader that closes (`app.close()`, SIGINT/SIGTERM) removes
its lock; one that is killed leaves it, and it is taken over once it has
expired. For instances that share
nothing but a Redis server, use the `'redis'` strategy and hand it a connected
client, either ioredis or node-redis 4+:

```typescript
import { createApp } from '@morojs/moro';
import Redis from 'ioredis';

const app = await createApp({
  jobs: {
    leaderElection: {
      strategy: 'redis',
      redisClient: new Redis(process.env.REDIS_URL),
      lockTimeout: 30000,
      heartbeatInterval: 10000,
    },
  },
});
```

`redisClient` is required for the `'redis'` strategy and can only be passed to
`createApp()` (a config file should not open connections). The framework uses
the client as it is and never closes it. It has to be an ioredis client or a
connected node-redis 4+ client (`createClient()` from `redis`, after
`connect()`): the lock is taken with `SET ... NX PX` and refreshed and released
by scripts, and the two libraries take those calls in different forms. Any
other client object is refused when the scheduler starts: the error is logged
and no scheduled job runs. The lock expires after `lockTimeout` on its own, so
a leader that disappears is replaced without anyone clearing it. Without a client no instance can
become leader: the app starts, logs one warning, and **no scheduled job
runs**.

#### What a new leader runs

Every instance registers the same jobs; only the leader runs them. When a
standby becomes leader, a recurring job whose scheduled time passed while the
other instance led starts from its **next** slot: the standby does not run a
slot the previous leader had. For a cron job that is the next matching time;
for an interval job, one interval after the takeover. A slot that fell between
the old leader stopping and the new one being elected is not made up, so keep
`lockTimeout` shorter than the gap you can accept. A one-time job
(`oneTimeAt(date)`) whose time has passed still runs when its instance becomes
leader.

### Job Execution Options

```typescript
const app = await createApp({
  jobs: {
    enabled: true,
    executor: {
      maxRetries: 3,
      retryDelay: 1000,
      retryBackoff: 'exponential',
      timeout: 300000, // 5 minutes
      enableCircuitBreaker: true,
      enableMemoryMonitoring: true,
    },
  },
});
```

### State Management

```typescript
const app = await createApp({
  jobs: {
    enabled: true,
    stateManager: {
      // Default: <os.tmpdir()>/moro-jobs-state-<id>.json (same per-app <id> as the leader lock)
      persistPath: './data/jobs-state.json',
      historySize: 100,
      persistInterval: 30000,
      enableAutoPersist: true,
      enableRecovery: true,
    },
  },
});
```

## Job Management

### Register a Job

```typescript
const jobId = app.job('my-job', '*/5 * * * *', handler, {
  name: 'My Custom Job Name',
  enabled: true,
  priority: 5,
  maxConcurrent: 1,
  timeout: 60000,
  maxRetries: 3,
  metadata: { owner: 'team-a' },
});
```

### Enable/Disable Jobs

```typescript
app.setJobEnabled(jobId, false); // Disable job
app.setJobEnabled(jobId, true); // Enable job
```

### Manually Trigger a Job

```typescript
await app.triggerJob(jobId, { reason: 'manual-trigger' });
```

### Unregister a Job

```typescript
app.unregisterJob(jobId);
```

## Monitoring & Observability

### Get Job Metrics

```typescript
const metrics = app.getJobMetrics(jobId);
console.log(metrics);
// {
//   successRate: 98.5,
//   failureRate: 1.5,
//   averageDuration: 1234,
//   totalExecutions: 200,
//   recentFailures: 0
// }
```

### Check Job Health

```typescript
const health = app.getJobHealth(jobId);
console.log(health);
// {
//   jobId: 'job_...',
//   name: 'cleanup-old-data',
//   status: 'healthy',
//   enabled: true,
//   lastExecution: Date,
//   consecutiveFailures: 0,
//   nextRun: Date
// }
```

### Get Scheduler Statistics

```typescript
const stats = app.getJobStats();
console.log(stats);
// {
//   totalJobs: 5,
//   enabledJobs: 4,
//   runningJobs: 2,
//   queuedJobs: 0,
//   isLeader: true,
//   isStarted: true
// }
```

### Subscribe to Events

```typescript
app.on('job:start', ({ jobId, executionId }) => {
  console.log(`Job ${jobId} started: ${executionId}`);
});

app.on('job:complete', ({ jobId, result, duration }) => {
  console.log(`Job ${jobId} completed in ${duration}ms`);
});

app.on('job:error', ({ jobId, error }) => {
  console.error(`Job ${jobId} failed:`, error);
});

app.on('circuit-breaker:open', ({ jobId }) => {
  console.error(`Circuit breaker opened for job ${jobId}`);
});
```

## Job Lifecycle Hooks

```typescript
app.job(
  'my-job',
  '*/5 * * * *',
  async ctx => {
    // Main job logic
    const result = await processData();
    return result;
  },
  {
    onStart: async ctx => {
      console.log(`Job starting: ${ctx.executionId}`);
      // Initialize resources
    },
    onComplete: async (ctx, result) => {
      console.log(`Job completed successfully`);
      // Cleanup resources
    },
    onError: async (ctx, error) => {
      console.error(`Job failed`, error);
      // Send alerts, log errors, etc.
    },
  }
);
```

## Advanced Features

### Priority Queue

Jobs with higher priority execute first:

```typescript
app.job('critical-task', '*/1 * * * *', criticalTask, { priority: 10 });
app.job('normal-task', '*/1 * * * *', normalTask, { priority: 5 });
app.job('low-priority', '*/1 * * * *', lowPriorityTask, { priority: 1 });
```

### Concurrency Control

```typescript
// Global concurrency limit (in config)
const app = await createApp({
  jobs: { maxConcurrentJobs: 10 },
});

// Per-job concurrency limit
app.job('scraper', '*/5 * * * *', scrape, {
  maxConcurrent: 3, // Allow up to 3 concurrent executions
});
```

### Circuit Breaker

Automatically stops retrying failing jobs:

```typescript
app.job('flaky-api', '*/1 * * * *', callFlakyAPI, {
  enableCircuitBreaker: true,
  maxRetries: 5,
});

// Circuit breaker opens after 5 consecutive failures
// Jobs won't execute until circuit breaker resets (60s default)
```

### Memory Monitoring

Prevents memory leaks in long-running jobs:

```typescript
const app = await createApp({
  jobs: {
    executor: {
      enableMemoryMonitoring: true,
      // Optional. Defaults to 90% of the process's V8 heap limit — set this
      // only if you want a tighter ceiling than the heap the process actually
      // has. A fixed value below your normal working-set size will refuse to
      // run jobs indefinitely, since heap usage rarely falls back.
      memoryThreshold: 512, // MB
    },
  },
});

// Job execution stops if heap usage exceeds the threshold.
// Garbage collection is attempted first when running with --expose-gc;
// if usage is still over the line after GC, the job is refused.
```

> **Note:** the threshold is measured against **process-wide** heap usage, not
> the memory a single job allocates. It is a back-pressure guard for the whole
> process, so size it against your app's real working set — or leave it unset
> and let it track the heap limit.

## Best Practices

### 1. Use Idempotent Jobs

Jobs may retry on failure, so ensure they can run multiple times safely:

```typescript
app.job('process-orders', '*/5 * * * *', async () => {
  const unprocessedOrders = await getUnprocessedOrders();
  for (const order of unprocessedOrders) {
    // Process each order idempotently
    await processOrder(order);
  }
});
```

### 2. Set Appropriate Timeouts

```typescript
app.job('long-report', '@daily', generateReport, {
  timeout: 3600000, // 1 hour for long-running reports
});

app.job('quick-check', '*/1 * * * *', quickHealthCheck, {
  timeout: 5000, // 5 seconds for quick checks
});
```

### 3. Monitor Job Health

```typescript
// Expose health endpoint
app.get('/health/jobs', (req, res) => {
  const health = app.getSchedulerHealth();
  res.json(health);
});
```

### 4. Use Leader Election in Distributed Systems

```typescript
// Kubernetes deployment
const app = await createApp({
  jobs: {
    leaderElection: {
      enabled: true,
      strategy: 'file', // Works with shared volumes
      lockPath: '/shared/jobs-leader.lock',
    },
  },
});
```

### 5. Handle Errors Gracefully

```typescript
app.job(
  'important-task',
  '@hourly',
  async () => {
    try {
      await criticalOperation();
    } catch (error) {
      // Log error but don't throw - prevents infinite retries
      logger.error('Critical operation failed', 'Jobs', { error });
      await sendAlert(error);
    }
  },
  {
    onError: async (ctx, error) => {
      await notifyTeam(error);
    },
  }
);
```

## Troubleshooting

### Jobs Not Running

1. Check if scheduler is started: `app.getJobStats().isStarted`
2. Check if job is enabled: `app.getJobHealth(jobId).enabled`
3. Check leader election: `app.getJobStats().isLeader`
4. Check circuit breaker: `app.getJobHealth(jobId).circuitBreakerState`

### A Cron Job Runs at the Wrong Hour

`app.getJobHealth(jobId).nextRun` is the next run as an instant. Without a
`timezone` the expression is read on the clock of the process, which differs
between a UTC container and a developer's machine: give the job a `timezone`
(see [Time zones](#time-zones)).

### High Memory Usage

1. Enable memory monitoring in config
2. Check job execution history for memory leaks
3. Use `onComplete` hooks to clean up resources

### Jobs Failing Repeatedly

1. Check job metrics: `app.getJobMetrics(jobId)`
2. Review error logs in job history
3. Consider circuit breaker to prevent cascading failures

## Architecture

The job system is built with production-grade components:

- **CronParser**: Zero-dependency cron expression parser with macro support
- **JobScheduler**: Main scheduler with priority queue and concurrency control
- **JobExecutor**: Handles retries, timeouts, circuit breakers, memory monitoring
- **JobStateManager**: Manages job state, history, and crash recovery
- **LeaderElection**: Distributed leader election for clustered deployments. With built-in clustering (`performance.clustering`) the scheduler runs once, in the cluster primary; workers never schedule jobs (worker threads and worker processes alike). Worker processes that your own code forks with `node:cluster` (or that PM2 starts in cluster mode) each run the app whole, so each takes part in the election and one of them leads
- **JobHealthChecker**: Monitors job health and provides status information

All components emit events for full observability and can be independently configured.

## Zero Dependencies

The entire job system is built without external dependencies, maintaining MoroJS's zero-dependency philosophy for core functionality.

---

Built with production in mind. Battle-tested patterns. Enterprise-ready from day one.
