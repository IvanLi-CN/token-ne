# token-ne

[English](./README.md) | [简体中文](./README.zh-CN.md)

Real-time token usage and cost observability for AI coding agents.

Status: implementation bootstrap. Phase 1 product requirements, feasibility, architecture, and technology selection are documented in [`docs/`](./docs/README.md). The repository now has buildable Rust core, Go API, and Web skeletons; feature slices follow the architecture and acceptance criteria.

## Problem

Agent clients such as Codex and omp do not expose effective spend in one place. Cached input, output, and reasoning tokens are spread across provider responses, while local session JSONL logs can double-count forked conversations and miss requests that never reach disk. Subscription plans make cost per task hard to attribute at all.

## Direction

Account for usage at an LLM gateway: agent traffic passes through a local proxy that records model, input/output/cached tokens, latency, and per-call cost, then exposes a query and dashboard surface. Gateway-side accounting is independent of agent log formats; Phase 1 covers clients that use the supported OpenAI-style HTTP endpoints, with Anthropic-style clients planned for later.

## Phase 1 design

Phase 1 is an OpenAI-compatible gateway with usage accounting, model/upstream routing, API-key upstream management, optional OIDC administrator login, and versioned Rust forwarding cores behind Caddy.

- [Glossary](./GLOSSARY.md)
- [Product requirements](./docs/prd.md)
- [Feasibility analysis](./docs/feasibility.md)
- [Development and deployment architecture](./docs/architecture.md)
- [API contract](./docs/api.md) and [OpenAPI](./openapi.yaml)
- [Error contract](./docs/errors.md)
- [Upstream HTTP semantics](./docs/upstream-http.md)
- [Core spool lifecycle](./docs/spool.md)
- [Web design](./DESIGN.md)
- [Technology selection](./docs/tech-selection.md)
- [OIDC administrator login spec](./docs/specs/oidc-admin-login/SPEC.md)
- [OIDC administrator login runbook](./docs/runbooks/admin-oidc.md)
- [Upgrade and rollback runbook](./docs/runbooks/upgrade.md)
- [Architecture decision records](./docs/adr/)

## OMP session plugin

The optional OMP extension reports OMP session metadata to token-ne. Installation, configuration, privacy boundaries, and distribution are documented in the [plugin guide (中文)](./extensions/omp-session-reporter/README.md); agents should follow [AGENTS.md](./extensions/omp-session-reporter/AGENTS.md).

## Development bootstrap

```bash
cd core && cargo check
cd ../server && go test ./...
cd ../web && bun install && bun run build
```

```bash
make hooks   # install the shared .githooks (staged checks + pre-push lint)
make lint    # run the same Rust, Go, and Web gates as CI
```

`ops/compose.yaml` is the Phase 1 deployment skeleton. It expects an external TLS reverse proxy in front of Caddy; see [`docs/architecture.md`](./docs/architecture.md).

## Non-goals (phase 1)

- Not an API-key marketplace or credential reseller.
- Not a prompt/response archive by default; token accounting does not require retaining message bodies.
- No upstream OAuth account pool, Anthropic protocol, multi-tenancy, or multi-node high availability yet.

## Status

No releases. The phase 1 contract is documented; implementation follows the architecture and acceptance criteria. See [LICENSE](./LICENSE) for terms.
