// BATCH3-C X-W3: performance surface controllers.
//
// GET /tenant/performance is the tenant administrator surface served
// by StatisticsService.performance (contract III: the one statistics
// service; the data is the X-W8 metering store plus durations).
//
// GET /platform/performance/host is the platform-operations surface:
// host CPU / memory of the API process machine. There is no platform
// administrator principal inside the product, so this endpoint is
// guarded by the operations token in the SUZUBASE_PLATFORM_OPS_TOKEN
// environment variable (timing-safe comparison). When the token is
// not configured the endpoint answers 404 -- fail closed, and
// indistinguishable from an unknown route. Samples live in a 60
// second in-process ring; history restarts with the process
// (docs/performance.md).
import { Controller, Get, NotFoundException, Query, Req, UseGuards } from '@nestjs/common';
import { readFile } from 'node:fs/promises';
import { loadavg, totalmem, freemem } from 'node:os';
import { timingSafeEqual } from 'node:crypto';
import type { TenantContext } from '@suzubase/db';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { performanceHttp, StatisticsService } from './statistics';
import { parseInput } from './validation';

@Controller()
@UseGuards(SessionGuard)
export class TenantPerformanceController {
  constructor(private readonly statistics: StatisticsService) {}

  @Get('tenant/performance')
  performance(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    return this.statistics.performance(context, parseInput(performanceHttp.query, query ?? {}));
  }
}

interface HostSample {
  at: string;
  cpuPercent: number | null;
  memoryUsedPercent: number;
  loadAverage: [number, number, number];
}

const SAMPLE_INTERVAL_MS = 60_000;
const SAMPLE_RING_SIZE = 24;
const samples: HostSample[] = [];
let samplerStarted = false;
let lastCpuTimes: { idle: number; total: number } | null = null;

async function readCpuTimes(): Promise<{ idle: number; total: number } | null> {
  try {
    const stat = await readFile('/proc/stat', 'utf8');
    const line = stat.split('\n').find((entry) => entry.startsWith('cpu '));
    if (!line) return null;
    const parts = line.split(/\s+/).slice(1).map(Number);
    const idle = (parts[3] ?? 0) + (parts[4] ?? 0);
    const total = parts.reduce((sum, value) => sum + value, 0);
    return { idle, total };
  } catch {
    return null;
  }
}

async function takeSample(): Promise<void> {
  const cpu = await readCpuTimes();
  let cpuPercent: number | null = null;
  if (cpu && lastCpuTimes && cpu.total > lastCpuTimes.total) {
    const idleDelta = cpu.idle - lastCpuTimes.idle;
    const totalDelta = cpu.total - lastCpuTimes.total;
    cpuPercent = Math.round((1 - idleDelta / totalDelta) * 1000) / 10;
  }
  if (cpu) lastCpuTimes = cpu;
  const total = totalmem();
  const usedPercent = total > 0 ? Math.round((1 - freemem() / total) * 1000) / 10 : 0;
  const [one, five, fifteen] = loadavg();
  samples.push({
    at: new Date().toISOString(),
    cpuPercent,
    memoryUsedPercent: usedPercent,
    loadAverage: [one, five, fifteen],
  });
  while (samples.length > SAMPLE_RING_SIZE) samples.shift();
}

function ensureSampler(): void {
  if (samplerStarted) return;
  samplerStarted = true;
  void takeSample();
  const timer = setInterval(() => { void takeSample(); }, SAMPLE_INTERVAL_MS);
  timer.unref();
}

function platformOpsAuthorized(headers: Record<string, unknown>): boolean {
  const expected = process.env.SUZUBASE_PLATFORM_OPS_TOKEN;
  if (!expected) return false;
  const provided = String(headers['x-platform-ops-token'] ?? '');
  const expectedBuffer = Buffer.from(expected);
  const providedBuffer = Buffer.from(provided);
  return providedBuffer.length === expectedBuffer.length
    && timingSafeEqual(providedBuffer, expectedBuffer);
}

@Controller()
export class PlatformPerformanceController {
  @Get('platform/performance/host')
  async host(@Req() request: { headers: Record<string, unknown> }) {
    if (!platformOpsAuthorized(request.headers ?? {})) throw new NotFoundException();
    ensureSampler();
    if (!samples.length) await takeSample();
    const latest = samples[samples.length - 1];
    return {
      sampledAt: latest?.at ?? new Date().toISOString(),
      cpuPercent: latest?.cpuPercent ?? null,
      memoryUsedPercent: latest?.memoryUsedPercent ?? null,
      loadAverage: latest?.loadAverage ?? null,
      samples,
    };
  }
}
