# Copyright 2026 The token-ne Authors
#
# A committed placeholder keeps `go:embed dist/*` compiling on a fresh clone.
# It must never reach a running binary: `make server-build` replaces it, and the
# check below fails any build that still carries it. Otherwise the server boots,
# answers every page with "管理界面正在准备中", and looks healthy while serving no UI.
.PHONY: web-dist hub-userscript check-placeholder server-build hooks lint lint-core lint-server lint-web lint-userscript lint-e2e

GOLANGCI_LINT ?= $(shell command -v golangci-lint 2>/dev/null || printf '%s/bin/golangci-lint' "$$(go env GOPATH)")

hooks:
	git config core.hooksPath .githooks

lint: lint-core lint-server lint-web lint-userscript lint-e2e

lint-core:
	cd core && cargo fmt --check && cargo clippy -- -D warnings -D clippy::too_many_lines -D clippy::cognitive_complexity -D clippy::too_many_arguments

lint-server:
	@command -v $(GOLANGCI_LINT) >/dev/null || { echo "$(GOLANGCI_LINT) is required; run 'go install github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v2.15.0'" >&2; exit 1; }
	cd server && test -z "$$(gofmt -l .)" && $(GOLANGCI_LINT) run ./... && go vet ./...

lint-web:
	cd web && bun run typecheck && bun run lint

lint-userscript:
	cd extensions/hub-companion && bun run lint

lint-e2e:
	@command -v $(GOLANGCI_LINT) >/dev/null || { echo "$(GOLANGCI_LINT) is required; run 'go install github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v2.15.0'" >&2; exit 1; }
	cd tests/e2e/fake-docker && $(GOLANGCI_LINT) run -c ../.golangci.yml ./...
	cd tests/e2e/mock-proxy && $(GOLANGCI_LINT) run -c ../.golangci.yml ./...
	cd tests/e2e/mock-upstream && $(GOLANGCI_LINT) run -c ../.golangci.yml ./...

web-dist:
	cd web && bun install --frozen-lockfile && bun run build
	rm -rf server/internal/web/dist
	cp -r web/dist server/internal/web/dist

hub-userscript:
	cd extensions/hub-companion && bun install --frozen-lockfile \
		&& TOKENNE_ORIGIN=https://token-ne.invalid \
		   USCRIPT_VERSION=0.0.0-placeholder \
		   USCRIPT_UPDATE_URL=https://token-ne.invalid/hub-companion.user.js \
		   bun run build
	cp extensions/hub-companion/dist/hub-companion.user.js server/internal/hubuserscript/dist/hub-companion.user.js

check-placeholder:
	@if grep -q '管理界面正在准备中' server/internal/web/dist/index.html 2>/dev/null; then \
		echo "server/internal/web/dist is still the committed placeholder." >&2; \
		echo "Run 'make web-dist' before building the server, or the binary serves no UI." >&2; \
		exit 1; \
	fi

server-build: hub-userscript check-placeholder
	cd server && CGO_ENABLED=0 go build -trimpath -o api ./cmd/api
