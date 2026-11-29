-- +goose Up
alter table usage_events
  add column text_input_tokens bigint,
  add column text_output_tokens bigint;

update usage_events
   set text_input_tokens  = input_tokens - coalesce(cached_input_tokens,0)
                                       - coalesce(cache_write_tokens,0)
                                       - coalesce(audio_input_tokens,0),
       text_output_tokens = output_tokens - coalesce(reasoning_tokens,0)
                                        - coalesce(audio_output_tokens,0)
 where input_tokens is not null
   and output_tokens is not null
   and input_tokens - coalesce(cached_input_tokens,0)
                    - coalesce(cache_write_tokens,0)
                    - coalesce(audio_input_tokens,0) >= 0
   and output_tokens - coalesce(reasoning_tokens,0)
                     - coalesce(audio_output_tokens,0) >= 0;

-- The count has to be a warning: notice sits below the default
-- log_min_messages, so it would never reach the migration log.
-- +goose StatementBegin
do $$
declare n bigint;
begin
  select count(*) into n from usage_events
   where text_input_tokens is null or text_output_tokens is null;
  raise warning 'token dimension backfill left % rows empty', n;
end $$;
-- +goose StatementEnd

-- +goose Down
alter table usage_events
  drop column if exists text_output_tokens,
  drop column if exists text_input_tokens;
