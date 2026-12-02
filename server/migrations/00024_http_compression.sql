-- +goose Up
-- Request compression is configured per upstream, with the global defaults in
-- system_state. NULL means inherit, so existing rows keep their pre-upgrade
-- behaviour (identity + balanced) without a backfill.
-- An upstream may override the global compression algorithm; the compression
-- level is always the global default. NULL means inherit, so existing rows keep
-- their pre-upgrade behaviour (identity + balanced) without a backfill.
alter table upstreams
  add column request_compression_algorithm text check (request_compression_algorithm is null or request_compression_algorithm in ('follow', 'identity', 'gzip', 'deflate', 'zstd'));

-- The terminal attempt's transport facts. All columns are nullable: imported
-- history and events from cores without the capability have no observation and
-- must read as unknown, not zero. request_bytes/response_bytes stay the
-- downstream-wire aliases and keep their existing aggregation semantics.
alter table usage_events
  add column request_bytes_downstream bigint,
  add column request_bytes_decoded bigint,
  add column request_bytes_upstream bigint,
  add column request_content_encoding_downstream text,
  add column request_content_encoding_upstream text,
  add column request_compression_algorithm text,
  add column request_compression_mode text,
  add column request_compression_level text,
  add column request_body_rewritten boolean,
  add column response_bytes_upstream bigint,
  add column response_bytes_decoded bigint,
  add column response_bytes_downstream bigint,
  add column response_content_encoding_upstream text,
  add column response_content_encoding_downstream text,
  add column response_compression_mode text;

-- +goose Down
alter table usage_events
  drop column if exists response_compression_mode,
  drop column if exists response_content_encoding_downstream,
  drop column if exists response_content_encoding_upstream,
  drop column if exists response_bytes_downstream,
  drop column if exists response_bytes_decoded,
  drop column if exists response_bytes_upstream,
  drop column if exists request_body_rewritten,
  drop column if exists request_compression_level,
  drop column if exists request_compression_mode,
  drop column if exists request_compression_algorithm,
  drop column if exists request_content_encoding_upstream,
  drop column if exists request_content_encoding_downstream,
  drop column if exists request_bytes_upstream,
  drop column if exists request_bytes_decoded,
  drop column if exists request_bytes_downstream;

alter table upstreams
  drop column if exists request_compression_algorithm;
