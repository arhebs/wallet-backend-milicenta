---
name: architecture
description: Target architecture of this project. Use when planning or scaffolding the application, choosing the project structure, splitting code into modules, or implementing a feature end to end.
---

# Architecture

- This is **one NestJS application**, a modular monolith, deployed as two
  identical stateless replicas behind nginx. There is no service split: a
  single process serves the GraphQL schema and owns the whole wallet domain.
  - Modules live under `src/<area>/`. The implemented set is `wallet/`
    (read service, mutation service, repositories, domain rules, models),
    `health/`, `prisma/` and `common/` (instance id middleware, the Money
    scalar). A module owns its resolvers, services and models; cross-module
    access goes through the exported provider, not through a shared "utils"
    grab bag. The wallet domain stayed in one module on purpose: splitting
    users/accounts/transactions/stats apart would have put the locking and
    balance protocol across module boundaries for no benefit.
  - `PrismaModule` is `@Global()` and exposes the single `PrismaService`.
    Every module that touches the database injects it.
- Do **not** introduce microservices, the Nest TCP transport, `@nestjs/cqrs`,
  a message broker, Redis, Kubernetes manifests or Helm charts. One process,
  one database, two replicas. Adding a service split would make the
  cross-account work in `wallet` harder to keep correct, and the assessment
  does not need it.
- `resolvers` stay thin: they translate GraphQL arguments into calls on a
  service and return its result. Business rules (money, balances, month
  bucketing) belong in services, not in resolvers or in Prisma calls inlined
  into a resolver.
- Money rules live in the `wallet` skill. Read it before touching anything
  that reads or writes an amount.
