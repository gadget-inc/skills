-- in supabase/cron/schedule.sql
-- run with: psql "$DIRECT_DATABASE_URL" -f supabase/cron/schedule.sql
-- SQL-only work runs as postgres, which skips row-level security. As app_server with no store set, this delete finds 0 rows
select cron.schedule('prune-audit-logs', '0 2 * * *', $$ delete from audit_log where created_at < now() - interval '90 days' $$);
-- work that needs your code: one message an hour; the worker retries it, which pg_cron never does
select cron.schedule('enqueue-reconcile-shops', '0 * * * *', $$ select pgmq.send('scheduled', '{"job": "reconcileShops"}') $$);
-- pg_cron keeps a row per run forever
select cron.schedule('prune-cron-history', '30 3 * * *', $$ delete from cron.job_run_details where end_time < now() - interval '7 days' $$);
