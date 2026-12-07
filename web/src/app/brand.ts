/**
 * The product's display name, as an administrator sees it.
 *
 * The interface is English, so the wordmark is the latin form `Token ne`. The
 * Chinese form `Token 呢` is a repository and documentation name only and must not
 * appear in the interface.
 *
 * `token-ne` is something else again: the project, repository and deployment
 * identifier — images and containers `token-ne-*`, metrics `token_ne_`, database
 * `token_ne`, headers `X-Token-Ne-*`, labels `com.token-ne.*` (see
 * `docs/architecture.md`, 「命名约定」). Those identifiers are code-facing and stay
 * as they are; this constant is the only place the interface reads the user-facing
 * name from, so the display name and the identifiers never get tied together again.
 */
export const PRODUCT_NAME = "Token ne";
