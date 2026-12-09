---
name: nestjs
description: NestJS structure and bootstrap conventions for this project. Use when creating modules, services or providers, editing main.ts or app.module.ts, or adding configuration and environment variables.
---

# NestJS

## Bootstrap

- The HTTP port comes from `PORT` and defaults to `3000`:
  `await app.listen(process.env.PORT ?? 3000, '0.0.0.0')`. Binding `0.0.0.0`
  matters: inside a container, listening only on loopback is unreachable from
  nginx and from the healthcheck.
- `3000` is the port nginx publishes on the host (`HTTP_PORT`). The
  application itself is never published; it is reachable only on the Compose
  network.
- Enable shutdown hooks with `app.enableShutdownHooks()` before `listen`, so
  `onModuleDestroy` runs on `SIGTERM`.
- Log the bound address once at startup. A container that starts silently is
  indistinguishable from one that failed to bind.

## Structure

- One module per area under `src/<area>/`, each with its own
  `<area>.module.ts`. `AppModule` imports them; it holds no business logic.
- Configuration is read from `process.env` at the point of use, with an
  explicit default only where a default is safe for local development. A
  value that must exist in production (the database URL) has no default:
  failing loudly at startup beats connecting to the wrong database.
- Middleware that applies to every route (the `X-Instance-Id` stamp) is
  registered in `AppModule.configure` with `forRoutes('*')`, not in
  `main.ts` with `app.use`, so it stays testable as a provider.
