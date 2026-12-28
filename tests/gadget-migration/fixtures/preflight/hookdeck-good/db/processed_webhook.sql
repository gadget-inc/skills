create table processed_webhook (
  webhook_id text primary key,
  processed_at timestamptz not null default now()
);
