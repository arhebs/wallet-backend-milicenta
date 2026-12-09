# syntax=docker/dockerfile:1

# --------------------------------------------------------------------------
# Base: pinned Node.js LTS (24.x "Krypton") on a pinned Alpine release.
# The full version tag is pinned so a rebuild never silently changes the
# runtime underneath the application.
# --------------------------------------------------------------------------
FROM node:24.23.0-alpine3.24 AS base
WORKDIR /app
RUN mkdir -p /app && chown node:node /app
ENV NODE_ENV=production \
    npm_config_update_notifier=false \
    npm_config_fund=false

# --------------------------------------------------------------------------
# deps: every dependency, dev included, installed from the lockfile only.
# `npm ci` refuses to run when package.json and package-lock.json disagree,
# which is what makes the build reproducible.
# --------------------------------------------------------------------------
FROM base AS deps
ENV NODE_ENV=development
COPY --chown=node:node package.json package-lock.json ./
# `--ignore-scripts` skips the package.json `postinstall` hook (which runs
# `prisma generate`). The schema is not in this layer yet, and generation is
# done as an explicit, cached step in the build stage below.
RUN npm ci --ignore-scripts

# --------------------------------------------------------------------------
# build: generate the Prisma client, then compile NestJS.
#
# `prisma generate` only reads prisma/schema.prisma. It needs no database
# connection, so the image build never depends on a running PostgreSQL.
# Generated code lands in src/generated/prisma (per the generator output in
# prisma/schema.prisma) and is compiled into dist alongside the application.
# --------------------------------------------------------------------------
FROM deps AS build
COPY prisma ./prisma
COPY prisma.config.ts tsconfig.json tsconfig.build.json nest-cli.json ./
RUN npx prisma generate

COPY src ./src
RUN npm run build

# --------------------------------------------------------------------------
# prod-deps: production dependencies only, from the same lockfile.
#
# `npm ci --omit=dev` is not enough on its own. @prisma/client declares `prisma`
# and `typescript` as OPTIONAL PEER dependencies, and npm installs optional
# peers, so a naive --omit=dev install puts the whole Prisma CLI (40 MB) plus
# the TypeScript compiler (24 MB) into what is supposed to be the production
# tree. Neither is used at runtime: the client is generated at build time and
# compiled into dist, and the only runtime Prisma package needed is
# @prisma/client plus its runtime. They are pruned explicitly below, which is
# the difference between a 762 MB image and a genuinely minimal one.
# --------------------------------------------------------------------------
FROM base AS prod-deps
COPY package.json package-lock.json ./
# The `postinstall` hook needs the Prisma CLI, which is a dev dependency and
# therefore absent here. The generated client is already compiled into `dist`
# by the build stage, so nothing has to be generated for this layer.
RUN npm ci --omit=dev --ignore-scripts \
 && rm -rf node_modules/prisma node_modules/typescript node_modules/@prisma/config \
           node_modules/@prisma/dev node_modules/@prisma/engines node_modules/@prisma/studio-core \
           node_modules/effect node_modules/@standard-schema/spec node_modules/fast-check \
           node_modules/pure-rand node_modules/@electric-sql \
 && npm cache clean --force

# --------------------------------------------------------------------------
# runtime: the application image.
#
# Contains compiled output, the generated Prisma client (compiled into dist),
# production node_modules, and the schema plus config the image documents
# itself with. It does NOT contain the Prisma CLI or the TypeScript compiler:
# both are build tools, they are pruned in the `prod-deps` stage, and nothing
# the application loads at runtime needs either. `tests/health/image-contents`
# fails if they reappear. No source, no dev dependencies, no shell build
# toolchain beyond what Alpine ships.
#
# Runs as the unprivileged `node` user that the official image already
# provides (uid 1000). tini is PID 1 so SIGTERM reaches Node and the Nest
# shutdown hooks run on `docker compose stop`.
# --------------------------------------------------------------------------
FROM base AS runtime
RUN apk add --no-cache tini

COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/prisma ./prisma
COPY --from=build --chown=node:node /app/prisma.config.ts ./prisma.config.ts
COPY --chown=node:node package.json package-lock.json ./

USER node
EXPOSE 3000

HEALTHCHECK --interval=17s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/main.js"]

# --------------------------------------------------------------------------
# migrate: the one-shot migration image.
#
# Same base and lockfile as the application, but it deliberately keeps the
# Prisma CLI and its tooling. It is a separate target so the runtime image
# above does not have to carry the CLI just to apply migrations.
#
# `prisma migrate deploy` applies every migration Prisma has not yet recorded in
# `_prisma_migrations`, then exits. The `migrate` service in docker-compose.yml
# runs it before any application replica starts. Because the service runs on
# every `docker compose up`, a later startup re-executes it; Prisma's own
# `_prisma_migrations` table makes that a no-op rather than a re-application.
# --------------------------------------------------------------------------
FROM deps AS migrate
COPY --chown=node:node prisma ./prisma
COPY --chown=node:node prisma.config.ts ./
# The Prisma CLI writes engine binaries into its own package directory on
# first use, so that directory has to belong to the runtime user.
RUN chown -R node:node /app/node_modules/@prisma /app/node_modules/prisma
USER node
CMD ["npx", "prisma", "migrate", "deploy"]
