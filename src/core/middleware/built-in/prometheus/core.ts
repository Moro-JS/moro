// Prometheus Core - metrics registry and text exposition rendering
import { getPoolManager } from '../../../pooling/object-pool-manager.js';
import { listeningEngineStats } from '../../../http/utils/engine-stats.js';
import { normalizeMethodLabel } from './method-label.js';

export interface PrometheusOptions {
  /** Path that serves the metrics exposition (default '/metrics') */
  endpoint?: string;
  /** Include process/heap/uptime gauges (default true) */
  includeProcessMetrics?: boolean;
  /** Include framework object-pool and route-cache metrics (default true) */
  includePoolMetrics?: boolean;
  /**
   * Include the native engine's figures when the app is served by it:
   * connections, the buffer budget and the connections closed to stay within
   * it (default true). Nothing is added on the Node.js servers.
   */
  includeEngineMetrics?: boolean;
  /** Histogram bucket upper bounds in seconds */
  buckets?: number[];
  /**
   * Decides who may read the exposition. Called for each request to the
   * endpoint; anything but `true` (a falsy result, a throw, a rejection)
   * answers 403 and the metrics are not rendered. Left out, the endpoint is
   * open to whoever can reach it, as before.
   */
  authorize?: (req: any) => boolean | Promise<boolean>;
}

const DEFAULT_BUCKETS = [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

interface HistogramSeries {
  // Per-bucket (non-cumulative) observation counts; cumulated at render time
  bucketCounts: number[];
  sum: number;
  count: number;
}

/**
 * Minimal dependency-free Prometheus metrics registry.
 * Tracks request counters and duration histograms labeled by
 * {method, status} — bounded label cardinality by design (no raw paths, and
 * methods outside the registered HTTP set are reported as OTHER).
 */
export class PrometheusCore {
  private readonly buckets: number[];
  private readonly includeProcessMetrics: boolean;
  private readonly includePoolMetrics: boolean;
  private readonly includeEngineMetrics: boolean;
  private requestCounts = new Map<string, number>();
  private durations = new Map<string, HistogramSeries>();

  constructor(options: PrometheusOptions = {}) {
    this.buckets = options.buckets ?? DEFAULT_BUCKETS;
    this.includeProcessMetrics = options.includeProcessMetrics !== false;
    this.includePoolMetrics = options.includePoolMetrics !== false;
    this.includeEngineMetrics = options.includeEngineMetrics !== false;
  }

  recordRequest(method: string, statusCode: number, durationMs: number): void {
    // The label comes from a fixed set (see method-label.ts): an arbitrary
    // method token must not become a series of its own.
    const key = `${normalizeMethodLabel(method)}\0${statusCode}`;
    this.requestCounts.set(key, (this.requestCounts.get(key) || 0) + 1);

    let series = this.durations.get(key);
    if (!series) {
      series = {
        bucketCounts: new Array<number>(this.buckets.length).fill(0),
        sum: 0,
        count: 0,
      };
      this.durations.set(key, series);
    }

    const seconds = durationMs / 1000;
    series.sum += seconds;
    series.count++;
    for (let i = 0; i < this.buckets.length; i++) {
      const bound = this.buckets[i];
      if (bound !== undefined && seconds <= bound) {
        series.bucketCounts[i] = (series.bucketCounts[i] || 0) + 1;
        break;
      }
    }
  }

  /** Render all metrics in the Prometheus text exposition format (0.0.4). */
  render(): string {
    const lines: string[] = [];

    lines.push('# HELP http_requests_total Total number of HTTP requests handled');
    lines.push('# TYPE http_requests_total counter');
    for (const [key, count] of this.requestCounts) {
      lines.push(`http_requests_total{${this.labelsFor(key)}} ${count}`);
    }

    lines.push('# HELP http_request_duration_seconds HTTP request duration in seconds');
    lines.push('# TYPE http_request_duration_seconds histogram');
    for (const [key, series] of this.durations) {
      const labels = this.labelsFor(key);
      let cumulative = 0;
      for (let i = 0; i < this.buckets.length; i++) {
        cumulative += series.bucketCounts[i] || 0;
        lines.push(
          `http_request_duration_seconds_bucket{${labels},le="${this.buckets[i]}"} ${cumulative}`
        );
      }
      lines.push(`http_request_duration_seconds_bucket{${labels},le="+Inf"} ${series.count}`);
      lines.push(`http_request_duration_seconds_sum{${labels}} ${series.sum}`);
      lines.push(`http_request_duration_seconds_count{${labels}} ${series.count}`);
    }

    if (this.includeProcessMetrics) {
      const memory = process.memoryUsage();
      lines.push('# HELP process_resident_memory_bytes Resident set size in bytes');
      lines.push('# TYPE process_resident_memory_bytes gauge');
      lines.push(`process_resident_memory_bytes ${memory.rss}`);
      lines.push('# HELP nodejs_heap_size_used_bytes V8 heap used in bytes');
      lines.push('# TYPE nodejs_heap_size_used_bytes gauge');
      lines.push(`nodejs_heap_size_used_bytes ${memory.heapUsed}`);
      lines.push('# HELP process_uptime_seconds Process uptime in seconds');
      lines.push('# TYPE process_uptime_seconds gauge');
      lines.push(`process_uptime_seconds ${process.uptime()}`);
    }

    if (this.includePoolMetrics) {
      const stats = getPoolManager().getStats();
      lines.push('# HELP moro_pool_size Current pooled object count per pool');
      lines.push('# TYPE moro_pool_size gauge');
      lines.push(`moro_pool_size{pool="params"} ${stats.paramPool.poolSize}`);
      lines.push(`moro_pool_size{pool="query"} ${stats.queryPool.poolSize}`);
      lines.push(`moro_pool_size{pool="headers"} ${stats.headerPool.poolSize}`);
      lines.push('# HELP moro_pool_max_size Capacity per pool');
      lines.push('# TYPE moro_pool_max_size gauge');
      lines.push(`moro_pool_max_size{pool="params"} ${stats.paramPool.maxSize}`);
      lines.push(`moro_pool_max_size{pool="query"} ${stats.queryPool.maxSize}`);
      lines.push(`moro_pool_max_size{pool="headers"} ${stats.headerPool.maxSize}`);
      lines.push('# HELP moro_route_cache_hits_total Route cache hits');
      lines.push('# TYPE moro_route_cache_hits_total counter');
      lines.push(`moro_route_cache_hits_total ${stats.routeCache.hits}`);
      lines.push('# HELP moro_route_cache_misses_total Route cache misses');
      lines.push('# TYPE moro_route_cache_misses_total counter');
      lines.push(`moro_route_cache_misses_total ${stats.routeCache.misses}`);
    }

    // The native engine's own figures, for the thread that renders this
    // (one worker of a clustered app). Absent on the Node.js servers.
    const engine = this.includeEngineMetrics ? listeningEngineStats() : null;
    if (engine) {
      const budget = engine.memoryBudget;
      // The exposition format writes an unbounded value as +Inf
      const bytes = (value: number) => (value === Infinity ? '+Inf' : String(value));
      lines.push('# HELP moro_engine_connections Connections the native engine holds open');
      lines.push('# TYPE moro_engine_connections gauge');
      lines.push(`moro_engine_connections ${engine.connections.open}`);
      lines.push(
        '# HELP moro_engine_connections_resting Open connections between requests, holding no buffers'
      );
      lines.push('# TYPE moro_engine_connections_resting gauge');
      lines.push(`moro_engine_connections_resting ${engine.connections.resting}`);
      lines.push(
        '# HELP moro_engine_buffer_bytes Bytes held in buffers for peers: requests arriving, responses not yet taken'
      );
      lines.push('# TYPE moro_engine_buffer_bytes gauge');
      lines.push(`moro_engine_buffer_bytes ${budget.held}`);
      lines.push(
        '# HELP moro_engine_buffer_limit_bytes Share of server.limits.memoryBudget for this thread'
      );
      lines.push('# TYPE moro_engine_buffer_limit_bytes gauge');
      lines.push(`moro_engine_buffer_limit_bytes ${bytes(budget.limit)}`);
      lines.push(
        '# HELP moro_engine_connections_closed_total Connections closed to stay within the memory budget'
      );
      lines.push('# TYPE moro_engine_connections_closed_total counter');
      lines.push(`moro_engine_connections_closed_total{reason="shed"} ${budget.shed}`);
      lines.push(`moro_engine_connections_closed_total{reason="evicted"} ${budget.evicted}`);
      lines.push(`moro_engine_connections_closed_total{reason="refused"} ${budget.refused}`);
      lines.push(
        '# HELP moro_engine_loop_turns_cut_total Loop turns that ran out of time with sockets still to serve'
      );
      lines.push('# TYPE moro_engine_loop_turns_cut_total counter');
      lines.push(`moro_engine_loop_turns_cut_total ${engine.loop.cut}`);
      lines.push('# HELP moro_engine_loop_sockets_waiting Sockets waiting for a later loop turn');
      lines.push('# TYPE moro_engine_loop_sockets_waiting gauge');
      lines.push(`moro_engine_loop_sockets_waiting ${engine.loop.waiting}`);
    }

    return lines.join('\n') + '\n';
  }

  private labelsFor(key: string): string {
    const separator = key.indexOf('\0');
    const method = key.slice(0, separator);
    const status = key.slice(separator + 1);
    return `method="${method}",status="${status}"`;
  }
}
