import { ApolloServerPluginLandingPageLocalDefault } from '@apollo/server/plugin/landingPage/default';
import { ApolloDriver, ApolloDriverConfig } from '@nestjs/apollo';
import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { GraphQLModule } from '@nestjs/graphql';
import { AppResolver } from './app.resolver.js';
import { InstanceIdMiddleware } from './common/instance-id.middleware.js';
import { HealthModule } from './health/health.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { WalletModule } from './wallet/wallet.module.js';

/**
 * Introspection and the developer landing page are one decision, not two.
 *
 * The landing page is an embedded Apollo Sandbox: it fetches the schema with an
 * introspection query as soon as it loads. Serving the page while rejecting
 * introspection produces a UI that opens and immediately fails, and it was the
 * state this module was in before: Apollo disables introspection automatically
 * when NODE_ENV=production, and the container sets exactly that. Tying both to
 * `GRAPHQL_INTROSPECTION` means the two can no longer disagree.
 *
 * The default is OFF. This API has no authentication, and a schema dump is
 * free reconnaissance for anyone who can reach it. `docker-compose.yml` sets it
 * to `true` for the local assessment stack, which publishes on loopback; a real
 * deployment leaves it unset and gets the closed configuration.
 */
const introspectionEnabled = process.env.GRAPHQL_INTROSPECTION === 'true';

@Module({
  imports: [
    GraphQLModule.forRoot<ApolloDriverConfig>({
      driver: ApolloDriver,
      autoSchemaFile: true,
      // `playground` is the legacy GraphQL Playground and stays off either way.
      playground: false,
      introspection: introspectionEnabled,
      plugins: introspectionEnabled
        ? [ApolloServerPluginLandingPageLocalDefault()]
        : [],
    }),
    PrismaModule,
    HealthModule,
    WalletModule,
  ],
  providers: [AppResolver],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(InstanceIdMiddleware).forRoutes('*');
  }
}
