# AGENTS.md — @resq-systems/http

Effect-based HTTP client with retry, timeout, and schema validation. Part of the [ResQ Systems npm workspace](../../AGENTS.md).

## Commands

```bash
bun install                                   # from repo root
bun --filter @resq-systems/http build
bun --filter @resq-systems/http test
```

## What's here

- `fetcher.ts` — the Effect-based HTTP client (retry, `Retry-After`, timeout, deadline, tracing, schema validation).
- `observability.ts` — header & URL redaction layers and URL scrubbing helpers; query and fragment redaction defaults are case-insensitive patterns (entry `./observability`).
- `security.ts` — framework-agnostic security helpers (entry `./security`).
- Core barrel (entry `.`).

## Dependencies

- **Runtime:** `@resq-systems/types`.
- **Peers:** `effect`, `@effect/platform-bun`.

## Rules

- Built on Effect — I/O returns `Effect` values, not raw Promises. `effect` and `@effect/platform-bun` are **peers**.
- Responses are schema-validated; add a schema rather than trusting the response shape.
- Security helpers live behind `./security`.
- Retries are a manual loop (`decideRetry`): a `Retry-After` above `maxRetryAfter` fails fast with the real HTTP error; a wait that would end at or after `deadline` fails immediately with a deadline error carrying the last failure. Test time with `TestClock`, never real sleeps.
- Spans follow the OpenTelemetry HTTP client conventions (name = method; custom attributes under `resq.http.*`) and must never carry response bodies or unredacted URLs.
- The `effect` peer range is `^4.2.1`; keep README and `package.json` in sync.

## Changesets

Behavior changes need a `.changeset/*.md` bumping `@resq-systems/http`. See the [root guide](../../AGENTS.md#commits--changesets).

## References

- [Package README](README.md)
- [Workspace guide](../../AGENTS.md)
