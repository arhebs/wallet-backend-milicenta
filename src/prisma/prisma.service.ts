import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '../generated/prisma/client.js';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  constructor() {
    super({
      adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
      // Opt-in SQL logging, used to measure the number of statements a query
      // shape issues. Off unless PRISMA_LOG_QUERIES is set, so it costs nothing
      // in normal operation and never logs parameter values by default.
      ...(process.env.PRISMA_LOG_QUERIES
        ? { log: [{ emit: 'event' as const, level: 'query' as const }] }
        : {}),
    });

    if (process.env.PRISMA_LOG_QUERIES) {
      // `$on` is generated as `$on<V extends LogOpts>(...)`, and `LogOpts` is
      // `never` on a client constructed without log options — so the call is
      // well-typed at runtime but rejected by the compiler. Rather than casting
      // to `any` (which the lint rules refuse, correctly), this narrow view
      // states exactly the one overload needed.
      const withQueryEvents = this as unknown as {
        $on(event: 'query', cb: (event: Prisma.QueryEvent) => void): void;
      };
      withQueryEvents.$on('query', (event) => {
        this.logger.log(`[sql] ${event.query.replace(/\s+/g, ' ').trim()}`);
      });
    }
  }

  /**
   * This runs on `SIGTERM` because `main.ts` calls `app.enableShutdownHooks()`
   * and the container runs `node` under `tini`, so the signal reaches the
   * process and the pool is drained before exit rather than being dropped by
   * the kernel. The log line exists so that shutdown is observable in
   * `docker logs` — an exit code alone cannot distinguish a graceful shutdown
   * from a process killed by the signal.
   */
  async onModuleDestroy() {
    await this.$disconnect();
    this.logger.log('Prisma connection pool closed');
  }
}
