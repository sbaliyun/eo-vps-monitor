-- Optional admin snapshot. Size functions inspect allocated storage (including
-- indexes and TOAST), without reading document contents or history samples.
begin;

create or replace function public.eo_monitor_capacity()
returns jsonb
language sql stable security invoker set search_path = '' set timezone = 'UTC'
as $$
  select jsonb_build_object(
    'database_bytes', pg_database_size(current_database()),
    'history_bytes', pg_total_relation_size('eo_monitor.history'::regclass),
    'documents_bytes', pg_total_relation_size('eo_monitor.documents'::regclass),
    'last_cleanup_at', case when isfinite(r.last_success_at) then r.last_success_at end,
    'last_deleted', r.last_deleted,
    'measured_at', statement_timestamp()
  )
  from eo_monitor.retention as r where r.singleton;
$$;

revoke all on function public.eo_monitor_capacity() from public, anon, authenticated;
grant execute on function public.eo_monitor_capacity() to service_role;

notify pgrst, 'reload schema';
commit;
