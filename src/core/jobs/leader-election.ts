// Production-grade Leader Election for Distributed Job Scheduling
// Supports file-based and Redis-based locking for K8s and clustered environments

import { EventEmitter } from 'events';
import crypto from 'crypto';
import { Logger } from '../../types/logger.js';
import fs from 'fs';
import os from 'os';
import { requireBuiltin } from '../utilities/builtin.js';
import { defaultLeaderLockPath } from './default-paths.js';
import { redisClientFlavour, type RedisClientFlavour } from '../utilities/redis-client.js';

// worker_threads on first use (core/utilities/builtin.ts).
const wt = () => requireBuiltin<typeof import('worker_threads')>('worker_threads');

// The lock names the host, pid and (on Kubernetes) pod of the leader: owner-only
const LOCK_FILE_MODE = 0o600;

export interface LeaderElectionOptions {
  strategy: 'file' | 'redis' | 'none';
  lockPath?: string;
  lockTimeout?: number;
  heartbeatInterval?: number;
  redisClient?: any; // A connected node-redis (4+) or ioredis client, for strategy 'redis'
  forceLeader?: boolean; // Force this instance to be leader (dev/testing)
  instanceId?: string; // Custom instance ID
}

export interface LeaderInfo {
  instanceId: string;
  hostname: string;
  pid: number;
  electedAt: Date;
  lastHeartbeat: Date;
  metadata?: Record<string, any>;
}

/**
 * LeaderElection - Ensures only one job scheduler runs across distributed instances
 * Supports:
 * - File-based locking (for local/NFS environments)
 * - Redis-based locking (for distributed systems)
 * - Kubernetes pod detection
 * - Automatic failover with health checks
 */
export class LeaderElection extends EventEmitter {
  private isLeader = false;
  private strategy: 'file' | 'redis' | 'none';
  private lockPath?: string;
  private lockTimeout: number;
  private heartbeatInterval: number;
  private heartbeatTimer?: NodeJS.Timeout | undefined;
  private checkTimer?: NodeJS.Timeout | undefined;
  private logger: Logger;
  private loggerContext = 'LeaderElection';
  private instanceId: string;
  private leaderInfo?: LeaderInfo;
  private redisClient?: any;
  // node-redis and ioredis take SET options and EVAL arguments in different
  // shapes; every Redis command below is issued in the client's own form.
  private redisFlavour: RedisClientFlavour | undefined;
  private isShuttingDown = false;
  private lockAcquireAttempts = 0;
  // Leader by options.forceLeader: whatever the lock says
  private forced = false;

  private static readonly REDIS_LOCK_KEY = 'moro:jobs:leader:lock';

  // Compare-and-refresh: rewrite the value and extend the TTL only if the stored
  // lock still belongs to this instance (ownership is fenced by instanceId).
  private static readonly REDIS_REFRESH_SCRIPT = `
local cur = redis.call('GET', KEYS[1])
if not cur then return 0 end
local ok, decoded = pcall(cjson.decode, cur)
if ok and decoded['instanceId'] == ARGV[1] then
  redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
  return 1
end
return 0`;

  // Compare-and-delete: release the lock only if it still belongs to this instance.
  private static readonly REDIS_RELEASE_SCRIPT = `
local cur = redis.call('GET', KEYS[1])
if not cur then return 0 end
local ok, decoded = pcall(cjson.decode, cur)
if ok and decoded['instanceId'] == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`;

  constructor(logger: Logger, options: LeaderElectionOptions = { strategy: 'file' }) {
    super();
    this.logger = logger;
    this.strategy = options.strategy;
    this.lockTimeout = options.lockTimeout ?? 30000; // 30s default
    this.heartbeatInterval = options.heartbeatInterval ?? 10000; // 10s default
    this.redisClient = options.redisClient;
    this.redisFlavour = redisClientFlavour(options.redisClient);

    // Generate unique instance ID
    this.instanceId =
      options.instanceId ||
      `${os.hostname()}-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;

    // Setup lock path for file-based strategy
    if (this.strategy === 'file') {
      if (options.lockPath) {
        this.lockPath = options.lockPath;
      } else {
        // Application-scoped name in os.tmpdir() (see default-paths.ts)
        this.lockPath = defaultLeaderLockPath();
      }
    }

    // Force leader mode (for dev/testing)
    if (options.forceLeader) {
      this.isLeader = true;
      this.forced = true;
      this.logger.warn('Leader election forced - running as leader');
    }

    this.logger.debug('LeaderElection initialized', this.loggerContext, {
      strategy: this.strategy,
      instanceId: this.instanceId,
      lockPath: this.lockPath,
      forceLeader: options.forceLeader,
    });
  }

  /**
   * Start leader election process
   */
  public async start(): Promise<void> {
    if (this.strategy === 'none') {
      this.logger.debug('Leader election disabled, assuming leader role');
      this.becomeLeader();
      return;
    }

    // Check if we should participate in leader election
    if (!this.shouldParticipate()) {
      this.logger.info('Not participating in leader election (worker process/thread)');
      return;
    }

    // The lock is only exclusive, and only expires, when SET NX PX and the
    // ownership scripts reach the server as written. A client of another shape
    // could accept those calls and run something else, so it is refused here
    // instead of being found out by two instances both leading.
    if (this.strategy === 'redis' && this.redisClient && !this.redisFlavour) {
      throw new Error(
        "Leader election with strategy 'redis' needs a node-redis (4+) or ioredis client as " +
          'redisClient; the client it was given is neither. Pass the client returned by ' +
          "createClient() from 'redis' (connected) or an instance of Redis from 'ioredis'."
      );
    }

    this.logger.info('Starting leader election...', this.loggerContext, {
      strategy: this.strategy,
      instanceId: this.instanceId,
    });

    // Try to acquire leadership
    await this.tryAcquireLeadership();

    // Start periodic checks
    this.startPeriodicCheck();
  }

  /**
   * Check if this process should participate in leader election
   */
  private shouldParticipate(): boolean {
    // Only a main thread can be leader. Under performance.clustering the
    // scheduler is started in the primary alone (Moro.startPrimaryServices),
    // whichever kind its workers are, so there is one participant per
    // cluster. Worker processes an application forks itself with node:cluster
    // each run the app whole: each takes part, and the lock makes one of them
    // the leader.
    return wt().isMainThread;
  }

  /**
   * Try to acquire leadership
   */
  private async tryAcquireLeadership(): Promise<boolean> {
    if (this.isShuttingDown) {
      return false;
    }

    this.lockAcquireAttempts++;

    try {
      let acquired = false;

      if (this.strategy === 'file') {
        acquired = await this.tryAcquireFileLock();
      } else if (this.strategy === 'redis') {
        acquired = await this.tryAcquireRedisLock();
      }

      if (acquired) {
        this.becomeLeader();
        return true;
      } else {
        // Check if current leader is still alive
        await this.checkLeaderHealth();
        return false;
      }
    } catch (error) {
      this.logger.error('Error during leader election', this.loggerContext, {
        error,
        attempt: this.lockAcquireAttempts,
      });
      return false;
    }
  }

  /**
   * Try to acquire file-based lock
   *
   * Uses O_EXCL (open flag 'wx') for the common "no lock yet" case so exactly one
   * instance can win the create race. An expired lock is taken over by the one
   * instance that wins the claim on it (takeOver() below), so two instances that
   * find the same expired lock do not both become leader.
   */
  private async tryAcquireFileLock(): Promise<boolean> {
    if (!this.lockPath) {
      throw new Error('Lock path not configured');
    }

    const lockInfo: LeaderInfo = {
      instanceId: this.instanceId,
      hostname: os.hostname(),
      pid: process.pid,
      electedAt: new Date(),
      lastHeartbeat: new Date(),
      metadata: this.getInstanceMetadata(),
    };
    const serialized = JSON.stringify(lockInfo);

    // Fast path: atomically create the lock file (O_EXCL). Fails with EEXIST if
    // another instance already holds the lock.
    try {
      const handle = await fs.promises.open(this.lockPath, 'wx', LOCK_FILE_MODE);
      try {
        await handle.writeFile(serialized, 'utf-8');
      } finally {
        await handle.close();
      }
      this.leaderInfo = lockInfo;
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        this.logger.error('Failed to acquire file lock', this.loggerContext, {
          error,
          lockPath: this.lockPath,
        });
        return false;
      }
      // Lock file already exists — fall through to the expiry/takeover check.
    }

    try {
      // Read existing lock and decide whether we may take it over.
      const lockData = await fs.promises.readFile(this.lockPath, 'utf-8');

      let existingLeader: LeaderInfo;
      try {
        existingLeader = JSON.parse(lockData);
        if (existingLeader === null || typeof existingLeader !== 'object') {
          throw new Error('lock file does not contain an object');
        }
      } catch {
        // Unreadable content: an empty file is what an instance leaves between
        // creating the lock and writing it (or when it dies there), and
        // anything else is not a lock we wrote. It carries no heartbeat, so
        // its age is the file's own modification time.
        return await this.takeOverIfFileIsStale(lockData, serialized, lockInfo, 'unreadable');
      }

      const lockAge = Date.now() - new Date(existingLeader.lastHeartbeat).getTime();

      if (lockAge < 0) {
        // A heartbeat from the future (clock skew, or a planted lock) can never
        // expire by its own timestamp; judge it by the file's modification time.
        return await this.takeOverIfFileIsStale(lockData, serialized, lockInfo, 'future-dated');
      }

      if (lockAge < this.lockTimeout) {
        // Lock is still valid and held by another instance.
        this.leaderInfo = existingLeader;
        this.logger.debug('Leader lock held by another instance', this.loggerContext, {
          leader: existingLeader.instanceId,
          age: lockAge,
        });
        return false;
      }

      // Lock expired: one instance takes it over.
      if (!(await this.takeOver(lockData, serialized))) {
        return false;
      }
      this.logger.warn('Leader lock expired, taking over', this.loggerContext, {
        previousLeader: existingLeader.instanceId,
        lockAge,
      });
      this.leaderInfo = lockInfo;
      return true;
    } catch (error) {
      this.logger.error('Failed to acquire file lock', this.loggerContext, {
        error,
        lockPath: this.lockPath,
      });
      return false;
    }
  }

  /**
   * Decide on a lock file whose content gives no usable heartbeat (unreadable,
   * or dated in the future). Such a lock counts as held while the file itself
   * was modified within `lockTimeout` (a live leader rewrites it on every
   * heartbeat) and as stale after that, when it is taken over.
   */
  private async takeOverIfFileIsStale(
    seen: string,
    serialized: string,
    lockInfo: LeaderInfo,
    reason: 'unreadable' | 'future-dated'
  ): Promise<boolean> {
    if (!this.lockPath) {
      throw new Error('Lock path not configured');
    }

    const stats = await fs.promises.stat(this.lockPath);
    const fileAge = Date.now() - stats.mtimeMs;

    if (fileAge < this.lockTimeout) {
      this.logger.debug(`Leader lock is ${reason} but recently written`, this.loggerContext, {
        lockPath: this.lockPath,
        fileAge,
      });
      return false;
    }

    if (!(await this.takeOver(seen, serialized))) {
      return false;
    }
    this.logger.warn(`Leader lock is ${reason} and stale, taking over`, this.loggerContext, {
      lockPath: this.lockPath,
      fileAge,
    });
    this.leaderInfo = lockInfo;
    return true;
  }

  /**
   * Replace a lock that was judged expired, as the only instance to do so.
   *
   * Writing the new lock over the old one is not exclusive by itself: every
   * instance that read the expired lock would write, and each would lead
   * until its next heartbeat found the other's name. So the right to replace
   * one particular state of the lock is claimed first, with a file created
   * O_EXCL whose name carries a digest of the content that was judged (`seen`).
   * Exactly one instance can create it. That instance then checks that the
   * lock still holds what it judged - an instance that claims after another
   * has finished finds the new leader's lock there, and stops - and only then
   * writes its own. The claim is removed when it is done.
   *
   * Returns true when this instance's lock is in place.
   */
  private async takeOver(seen: string, serialized: string): Promise<boolean> {
    if (!this.lockPath) {
      throw new Error('Lock path not configured');
    }

    const digest = crypto.createHash('sha256').update(seen).digest('hex').slice(0, 16);
    const claimPath = `${this.lockPath}.${digest}.claim`;

    try {
      const handle = await fs.promises.open(claimPath, 'wx', LOCK_FILE_MODE);
      await handle.close();
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        throw error;
      }
      // Another instance is taking this lock over now - or died while it was.
      // A claim lives for milliseconds; one that has outlived the lock
      // timeout is removed, and the next round claims afresh.
      try {
        const stats = await fs.promises.stat(claimPath);
        if (Date.now() - stats.mtimeMs >= this.lockTimeout) {
          await fs.promises.unlink(claimPath);
        }
      } catch {
        // already gone
      }
      return false;
    }

    try {
      let current: string;
      try {
        current = await fs.promises.readFile(this.lockPath, 'utf-8');
      } catch {
        // Released in the meantime: the next round creates it
        return false;
      }
      if (current !== seen) {
        // Taken over already, by the instance that claimed before this one
        return false;
      }
      await this.atomicWriteLock(serialized);
      return true;
    } finally {
      await fs.promises.unlink(claimPath).catch(() => {});
    }
  }

  /**
   * Atomically (re)write the lock file: write to a unique temp file, then rename
   * over the target. rename() is atomic on POSIX so readers never see a partial
   * lock file.
   */
  private async atomicWriteLock(serialized: string): Promise<void> {
    if (!this.lockPath) {
      throw new Error('Lock path not configured');
    }

    const tempPath = `${this.lockPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fs.promises.writeFile(tempPath, serialized, {
      encoding: 'utf-8',
      mode: LOCK_FILE_MODE,
      flag: 'wx',
    });
    try {
      await fs.promises.rename(tempPath, this.lockPath);
    } catch (error) {
      await fs.promises.unlink(tempPath).catch(() => {});
      throw error;
    }
  }

  /**
   * Try to acquire Redis-based lock
   */
  private async tryAcquireRedisLock(): Promise<boolean> {
    if (!this.redisClient) {
      throw new Error('Redis client not configured');
    }

    try {
      const lockKey = LeaderElection.REDIS_LOCK_KEY;
      const lockInfo: LeaderInfo = {
        instanceId: this.instanceId,
        hostname: os.hostname(),
        pid: process.pid,
        electedAt: new Date(),
        lastHeartbeat: new Date(),
        metadata: this.getInstanceMetadata(),
      };

      // Try to set lock with NX (only if not exists) and PX (expiration in ms)
      const result =
        this.redisFlavour === 'node-redis'
          ? await this.redisClient.set(lockKey, JSON.stringify(lockInfo), {
              PX: this.lockTimeout,
              NX: true,
            })
          : await this.redisClient.set(
              lockKey,
              JSON.stringify(lockInfo),
              'PX',
              this.lockTimeout,
              'NX'
            );

      if (result === 'OK') {
        this.leaderInfo = lockInfo;
        return true;
      }

      // Lock exists, get current leader info
      const existingLock = await this.redisClient.get(lockKey);
      if (existingLock) {
        this.leaderInfo = JSON.parse(existingLock);
      }

      return false;
    } catch (error) {
      this.logger.error('Failed to acquire Redis lock', this.loggerContext, { error });
      return false;
    }
  }

  /**
   * Run a script with the lock key as KEYS[1], in the form the client takes:
   * node-redis wants `{ keys, arguments }` with string arguments, ioredis the
   * key count followed by keys and arguments.
   */
  private evalOnLock(script: string, args: Array<string | number>): Promise<unknown> {
    if (this.redisFlavour === 'node-redis') {
      return this.redisClient.eval(script, {
        keys: [LeaderElection.REDIS_LOCK_KEY],
        arguments: args.map(String),
      });
    }
    return this.redisClient.eval(script, 1, LeaderElection.REDIS_LOCK_KEY, ...args);
  }

  /**
   * Become leader
   */
  private becomeLeader(): void {
    if (this.isLeader) {
      return;
    }

    this.isLeader = true;
    this.logger.info('Became leader', this.loggerContext, {
      instanceId: this.instanceId,
      strategy: this.strategy,
      attempts: this.lockAcquireAttempts,
    });

    this.emit('leader:elected', {
      instanceId: this.instanceId,
      electedAt: this.leaderInfo?.electedAt,
    });

    // Start heartbeat
    this.startHeartbeat();
  }

  /**
   * Step down as leader
   */
  private async stepDown(): Promise<void> {
    if (!this.isLeader) {
      return;
    }

    this.logger.info('Stepping down as leader', this.loggerContext, {
      instanceId: this.instanceId,
    });

    this.isLeader = false;
    this.stopHeartbeat();

    // Release lock — only if we still own it, so we never delete a lock that
    // another instance has since acquired.
    try {
      if (this.strategy === 'file' && this.lockPath) {
        try {
          const lockData = await fs.promises.readFile(this.lockPath, 'utf-8');
          const currentLeader: LeaderInfo = JSON.parse(lockData);
          if (currentLeader.instanceId === this.instanceId) {
            await fs.promises.unlink(this.lockPath).catch(() => {});
          }
        } catch {
          // Lock file missing or unreadable — nothing to release.
        }
      } else if (this.strategy === 'redis' && this.redisClient) {
        // Compare-and-delete: only DEL if the stored lock still belongs to us.
        await this.evalOnLock(LeaderElection.REDIS_RELEASE_SCRIPT, [this.instanceId]);
      }
    } catch (error) {
      this.logger.error('Failed to release lock during step down', this.loggerContext, { error });
    }

    this.emit('leader:stepdown', { instanceId: this.instanceId });
  }

  /**
   * Start heartbeat to maintain leadership
   */
  private startHeartbeat(): void {
    if (this.heartbeatTimer) {
      return;
    }

    this.heartbeatTimer = setInterval(() => {
      void (async () => {
        if (this.isShuttingDown) {
          return;
        }

        try {
          await this.sendHeartbeat();
        } catch (error) {
          this.logger.error('Heartbeat failed', this.loggerContext, { error });
          // Lost leadership
          await this.stepDown();
          // Try to reacquire
          const retryTimer = setTimeout(() => {
            void this.tryAcquireLeadership();
          }, 1000);
          retryTimer.unref(); // Don't keep process alive
        }
      })();
    }, this.heartbeatInterval);

    // Don't keep process alive
    this.heartbeatTimer.unref();
  }

  /**
   * Stop heartbeat
   */
  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  /**
   * Send heartbeat to maintain lock
   */
  private async sendHeartbeat(): Promise<void> {
    if (!this.leaderInfo) {
      return;
    }

    this.leaderInfo.lastHeartbeat = new Date();

    if (this.strategy === 'file' && this.lockPath) {
      // Verify we still own the lock before refreshing it. If the file is gone or
      // now owned by another instance, we have lost leadership — throw so the
      // heartbeat handler steps us down and attempts a clean re-acquire.
      const lockData = await fs.promises.readFile(this.lockPath, 'utf-8');
      const currentLeader: LeaderInfo = JSON.parse(lockData);
      if (currentLeader.instanceId !== this.instanceId) {
        throw new Error('Lost leadership: file lock is owned by another instance');
      }
      await this.atomicWriteLock(JSON.stringify(this.leaderInfo));
    } else if (this.strategy === 'redis' && this.redisClient) {
      // Compare-and-refresh: only rewrite + extend the TTL if we still own the lock.
      const refreshed = await this.evalOnLock(LeaderElection.REDIS_REFRESH_SCRIPT, [
        this.instanceId,
        JSON.stringify(this.leaderInfo),
        this.lockTimeout,
      ]);
      if (Number(refreshed) !== 1) {
        throw new Error('Lost leadership: redis lock is no longer owned by this instance');
      }
    }

    this.logger.debug('Heartbeat sent', this.loggerContext, { instanceId: this.instanceId });
    this.emit('leader:heartbeat', {
      instanceId: this.instanceId,
      timestamp: this.leaderInfo.lastHeartbeat,
    });
  }

  /**
   * Start periodic check for leadership changes
   */
  private startPeriodicCheck(): void {
    if (this.checkTimer) {
      return;
    }

    const checkInterval = Math.floor(this.heartbeatInterval * 1.5);

    this.checkTimer = setInterval(() => {
      void (async () => {
        if (this.isShuttingDown) {
          return;
        }

        if (!this.isLeader) {
          // Try to acquire leadership
          await this.tryAcquireLeadership();
        } else {
          // Verify we still hold the lock
          await this.verifyLeadership();
        }
      })();
    }, checkInterval);

    // Don't keep process alive
    this.checkTimer.unref();
  }

  /**
   * Stop periodic check
   */
  private stopPeriodicCheck(): void {
    if (this.checkTimer) {
      clearInterval(this.checkTimer);
      this.checkTimer = undefined;
    }
  }

  /**
   * Verify we still hold leadership
   */
  private async verifyLeadership(): Promise<void> {
    if (!this.isLeader) {
      return;
    }

    try {
      let stillLeader = false;

      if (this.strategy === 'file' && this.lockPath) {
        const lockData = await fs.promises.readFile(this.lockPath, 'utf-8');
        const currentLeader: LeaderInfo = JSON.parse(lockData);
        stillLeader = currentLeader.instanceId === this.instanceId;
      } else if (this.strategy === 'redis' && this.redisClient) {
        const lockData = await this.redisClient.get(LeaderElection.REDIS_LOCK_KEY);
        if (lockData) {
          const currentLeader: LeaderInfo = JSON.parse(lockData);
          stillLeader = currentLeader.instanceId === this.instanceId;
        }
      }

      if (!stillLeader) {
        this.logger.warn('Lost leadership', this.loggerContext, { instanceId: this.instanceId });
        await this.stepDown();
      }
    } catch (error) {
      this.logger.error('Failed to verify leadership', this.loggerContext, { error });
      await this.stepDown();
    }
  }

  /**
   * Ask the lock itself, before work that only the leader may do: true when
   * this instance is the leader and the lock still names it.
   *
   * The heartbeat finds a lost lock within its interval; a job that is due
   * now cannot wait for that. With the file strategy the lock is read here,
   * and an instance the lock no longer names steps down at once instead of
   * running the job a second time beside the instance it does name. A Redis
   * lock is acquired with SET NX and expires on the server, so it cannot be
   * held by two instances and is not read again here.
   */
  public async confirmLeadership(): Promise<boolean> {
    if (!this.isCurrentLeader()) {
      return false;
    }
    if (this.forced || this.strategy !== 'file' || !this.lockPath) {
      return true;
    }

    let owner: unknown;
    try {
      const lockData = await fs.promises.readFile(this.lockPath, 'utf-8');
      try {
        owner = (JSON.parse(lockData) as LeaderInfo | null)?.instanceId;
      } catch {
        // Not a lock this instance wrote: its own is always whole
        owner = undefined;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        // The lock could not be read, which says nothing about whose it is:
        // the heartbeat decides
        return this.isCurrentLeader();
      }
      owner = undefined;
    }

    if (owner === this.instanceId) {
      return this.isCurrentLeader();
    }
    if (this.isLeader) {
      this.logger.warn('Lost leadership', this.loggerContext, {
        instanceId: this.instanceId,
        lockHeldBy: owner,
      });
      await this.stepDown();
    }
    return false;
  }

  /**
   * Check health of current leader
   */
  private async checkLeaderHealth(): Promise<void> {
    if (!this.leaderInfo || this.leaderInfo.instanceId === this.instanceId) {
      return;
    }

    const heartbeatAge = Date.now() - new Date(this.leaderInfo.lastHeartbeat).getTime();

    if (heartbeatAge > this.lockTimeout) {
      this.logger.warn('Current leader appears unhealthy', this.loggerContext, {
        leader: this.leaderInfo.instanceId,
        heartbeatAge,
      });

      this.emit('leader:unhealthy', {
        leader: this.leaderInfo.instanceId,
        heartbeatAge,
      });
    }
  }

  /**
   * Get instance metadata
   */
  private getInstanceMetadata(): Record<string, any> {
    const metadata: Record<string, any> = {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      uptime: process.uptime(),
    };

    // K8s detection
    if (process.env.KUBERNETES_SERVICE_HOST) {
      metadata.kubernetes = {
        podName: process.env.HOSTNAME || os.hostname(),
        namespace: process.env.POD_NAMESPACE,
        nodeName: process.env.NODE_NAME,
      };
    }

    // Container detection
    if (process.env.CONTAINER) {
      metadata.container = process.env.CONTAINER;
    }

    return metadata;
  }

  /**
   * Check if current instance is leader
   */
  public isCurrentLeader(): boolean {
    return this.isLeader;
  }

  /**
   * Get current leader info
   */
  public getLeaderInfo(): LeaderInfo | undefined {
    return this.leaderInfo ? { ...this.leaderInfo } : undefined;
  }

  /**
   * Get instance ID
   */
  public getInstanceId(): string {
    return this.instanceId;
  }

  /**
   * Force step down (for testing/admin)
   */
  public async forceStepDown(): Promise<void> {
    if (!this.isLeader) {
      return;
    }

    this.logger.warn('Forced step down requested', this.loggerContext, {
      instanceId: this.instanceId,
    });
    await this.stepDown();
  }

  /**
   * Shutdown and cleanup
   */
  public async shutdown(): Promise<void> {
    this.logger.info('LeaderElection shutting down...', this.loggerContext, {
      instanceId: this.instanceId,
      wasLeader: this.isLeader,
    });

    this.isShuttingDown = true;

    this.stopHeartbeat();
    this.stopPeriodicCheck();

    if (this.isLeader) {
      await this.stepDown();
    }

    this.removeAllListeners();
    this.logger.info('LeaderElection shutdown complete');
  }
}
