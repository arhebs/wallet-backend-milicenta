---
name: architecture
description: Target architecture of this project. Use when planning or scaffolding the application, choosing the project structure, splitting code into modules, or implementing a feature end to end.
---

# Architecture

- The team builds every backend as Nest microservices, so the wallet uses
  the same layout as the rest of our services and can be operated the same
  way: Nest monorepo mode (`"monorepo": true` in `nest-cli.json`), apps under
  `apps/`, shared code under `libs/`.
  - `apps/wallet-gateway` exposes the public GraphQL API and owns no data;
    it talks to the services over the Nest TCP transport (`ClientProxy`,
    `@MessagePattern`).
  - `apps/wallet-ledger-service` (users, accounts, transactions, deposit,
    withdrawal and transfer) and `apps/wallet-stats-service` (monthly
    stats).
  - `libs/wallet-contracts` holds the message patterns and DTOs shared
    between them; patterns are prefixed `wallet.` (`wallet.user.get`,
    `wallet.transfer.create`).
- Every module uses CQRS through `@nestjs/cqrs`, read-only ones included:
  resolvers and controllers dispatch through `QueryBus`/`CommandBus`, with one
  handler per file under `queries/` and `commands/`. All our services look
  the same this way, and new operations can be added later without
  restructuring.
- Money rules (amounts, locking, caching) are in the `wallet` skill.
