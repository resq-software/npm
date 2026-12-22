# AGENTS.md — @resq-systems/decorators

TypeScript method and class decorators for caching, rate limiting, control flow, and observability. Part of the [ResQ Systems npm workspace](../../AGENTS.md).

## Commands

```bash
bun install                                   # from repo root
bun --filter @resq-systems/decorators build
bun --filter @resq-systems/decorators test
```

## What's here

- One folder per decorator: `memoize`, `memoize-async`, `throttle`, `throttle-async`, `debounce`, `delay`, `delegate`, `bind`, `readonly`, `observer`, `exec-time`, `before`, `after`, `execute`, `rate-limit`.
- `types.ts`, `_utils.ts`, `_assert.ts` — shared internals.
- `quint/` — [Quint](https://quint-lang.org) models of the decorators whose correctness depends on how async steps interleave (so far `memoize-async`). Each has a plain-text description (`.md`) next to the model (`.qnt`). Not published.
- Single entry point (`.`).

## Dependencies

- **Runtime:** none.
- **Peers:** none.

## Rules

- **Zero runtime deps.**
- Decorators must preserve the decorated member's signature — `type-preservation.test.ts` guards this. Run it after any type or signature change.
- Keep one decorator per folder; don't merge unrelated decorators into one module.
- `memoize-async` is model-checked. Changing when it reads, writes, refuses or evicts (`memoize-async.fn.ts`, and its expiry bookkeeping in `expiry-ledger.ts`) means changing `quint/memoize-async.qnt` (and its `.md`) to match. `memoize-async.quint.test.ts` replays runs of the model against the code in the normal test run and fails when the two disagree; `bun run quint:verify` (from the repo root, needs Java 17+) checks every reachable state of the model. Each fix has a model instance with only that fix turned off, which `quint:verify` expects to break the rule the fix is for; a new fix gets one too.

## Changesets

Behavior changes need a `.changeset/*.md` bumping `@resq-systems/decorators`. See the [root guide](../../AGENTS.md#commits--changesets).

## References

- [Package README](README.md)
- [Workspace guide](../../AGENTS.md)
