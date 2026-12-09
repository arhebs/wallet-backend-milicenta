---
name: docker
description: Docker conventions for this project. Use when writing or changing the Dockerfile, .dockerignore, docker-compose.yml, nginx.conf, healthchecks, or container start-up.
---

# Docker

- The Dockerfile is **multi-stage**: `deps` (full install from the lockfile)
  -> `build` (Prisma generate + `nest build`) -> `prod-deps` (production
  dependencies only, with the Prisma CLI and TypeScript **explicitly pruned**)
  -> `runtime` (compiled output, production `node_modules`, generated client).
  A `migrate` target reuses `deps` and keeps the Prisma CLI, so migrations run
  without dragging the build toolchain into the application image.

  `--omit=dev` is not sufficient by itself: `@prisma/client` declares `prisma`
  and `typescript` as *optional peer* dependencies and npm installs optional
  peers, so a naive production install ships 64 MB of build tooling. Prune them
  in `prod-deps` and keep `tests/health/image-contents.test.mjs` passing; it
  fails if either reappears.
- Use `npm ci`, never `npm install`, and pass `--ignore-scripts` where the
  schema is not present yet: `package.json` has a `postinstall` that runs
  `prisma generate`, and that hook cannot work before `prisma/` is copied.
  Generation is an explicit step in the build stage.
- The runtime image runs as the unprivileged `node` user and starts through
  `tini` with an exec-form `CMD`, so `SIGTERM` reaches Node and the Nest
  shutdown hooks close the Prisma pool on `docker compose stop`.
- Pin base images to a full version tag (`node:24.23.0-alpine3.24`,
  `postgres:18.7-alpine`, `nginx:1.30.8-alpine3.24`). Never `latest`.
- Migrations run in a **dedicated one-shot `migrate` service**
  (`npx prisma migrate deploy`), gated on the database healthcheck, and both
  application replicas wait for `service_completed_successfully`. Do not run
  migrations from the application entrypoint: with two replicas starting
  together that is two writers racing on the same schema for no benefit, and
  it makes a failed migration look like a crashing app.
- The `app` service has no `container_name` and publishes no host port; it
  scales with `deploy.replicas: 2`. nginx reaches the replicas by service
  name through Docker DNS.
- Healthchecks: application `GET /health` (which itself checks the database)
  and PostgreSQL `pg_isready`. Keep the intervals prime (`17s`) so probes do
  not line up across containers.
- `make up` never removes volumes. Only `make reset` does, behind an explicit
  typed confirmation.
