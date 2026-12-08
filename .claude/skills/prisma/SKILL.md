---
name: prisma
description: Prisma conventions for this project. Use when editing schema.prisma, creating migrations, writing seed data, or touching PrismaService.
---

# Prisma

## Generated client

The generated client is committed to the repository together with every
schema change, in the same commit as the migration. The build and the
tests then use exactly the client that was reviewed, independent of the
Prisma CLI version installed on the machine; do not keep the folder in
`.gitignore` and do not regenerate it in the Dockerfile.

- Generate the client into `src/generated/prisma`.

## Migrations

- Schema and data changes are both Prisma migrations under
  `prisma/migrations/`; there is no separate seed script.
- Never edit a migration that has already been applied; add a new one.
