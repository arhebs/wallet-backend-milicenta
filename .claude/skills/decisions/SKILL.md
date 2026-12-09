---
name: decisions
description: Rules for DECISIONS.md, the engineering decision record. Use when making or changing a design decision (money type, balances, monthly stats, ids, migrations, concurrency, GraphQL loading, Docker), when editing DECISIONS.md, and before finishing a task.
---

# Decisions

`DECISIONS.md` is the engineering decision record. Each entry states what was
implemented and where, why it is technically appropriate, the alternatives
considered, the trade-offs accepted, and which test verifies it.

## What agents do

- When a change makes or alters a decision covered by an entry, update the
  `Chosen:` line and the body to match the code, and say which test verifies it.
  Keep the body factual.
- When a change makes a significant decision that has no entry yet, add one in
  the same shape: a `##` heading, a `Chosen:` line, the rationale with its
  alternatives and trade-offs, and a reference to the test that holds it.
- Prefer a concrete mechanism over a claim. "PostgreSQL refuses the second
  withdrawal, see `tests/mutation/concurrency.test.mjs`" is worth more than "the
  implementation is safe under concurrency".
- Never invent an answer on the owner's behalf. Where the owner has supplied
  wording, use it verbatim rather than paraphrasing it into something that reads
  more finished than it is.
- Keep every entry answered. A question with no answer is an incomplete entry,
  not a pending one, and the record should contain none.
