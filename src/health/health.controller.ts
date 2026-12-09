import { Controller, Get, HttpStatus, Res } from '@nestjs/common';
import type { Response } from 'express';
import { INSTANCE_ID } from '../common/instance-id.js';
import { PrismaService } from '../prisma/prisma.service.js';

interface HealthReport {
  status: 'ok' | 'degraded';
  instance: string;
  uptimeSeconds: number;
  database: { reachable: boolean; latencyMs: number | null };
}

/**
 * Readiness probe for container and proxy health checks.
 *
 * The endpoint is only `ok` when PostgreSQL answers `SELECT 1`, so a replica
 * that lost its database connection reports `503` and is taken out of the
 * rotation instead of serving failing GraphQL requests. The check is a single
 * round trip and is deliberately unauthenticated.
 */
@Controller()
export class HealthController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('health')
  async health(
    @Res({ passthrough: true }) res: Response,
  ): Promise<HealthReport> {
    const startedAt = process.hrtime.bigint();
    let reachable = false;

    try {
      await this.prisma.$queryRaw`SELECT 1`;
      reachable = true;
    } catch {
      reachable = false;
    }

    const latencyMs =
      Number((process.hrtime.bigint() - startedAt) / 1_000n) / 1000;

    res.status(reachable ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE);

    return {
      status: reachable ? 'ok' : 'degraded',
      instance: INSTANCE_ID,
      uptimeSeconds: Math.round(process.uptime()),
      database: { reachable, latencyMs },
    };
  }
}
