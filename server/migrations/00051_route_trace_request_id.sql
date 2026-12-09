-- +goose Up
-- RecordedRoutes is on the live routing path and looks snapshots up by
-- request_id, not by the terminal event primary key.
create index if not exists request_routes_request_id on request_routes (request_id);

-- +goose Down
drop index if exists request_routes_request_id;
