-- One checkpoint per project. A live write (lv_<uuid>) is the clock even when
-- no history is being recorded. Only the database clock decides what is stale.
begin;

create table if not exists eo_monitor.retention (
  singleton boolean primary key default true check (singleton),
  last_success_at timestamptz not null default '-infinity',
  last_deleted bigint not null default 0
);
insert into eo_monitor.retention (singleton) values (true) on conflict do nothing;
alter table eo_monitor.retention enable row level security;
revoke all on eo_monitor.retention from public, anon, authenticated;
grant select, update on eo_monitor.retention to service_role;

create or replace function eo_monitor.sweep_history()
returns trigger language plpgsql security invoker set search_path = ''
as $$
declare
  cutoff bigint := floor(extract(epoch from statement_timestamp()));
  started timestamptz := clock_timestamp();
  n integer;
  removed bigint := 0;
begin
  -- SKIP LOCKED keeps other concurrent reports from waiting on cleanup.
  perform 1 from eo_monitor.retention
    where singleton and last_success_at <= statement_timestamp() - interval '1 hour'
    for update skip locked;
  if not found then return new; end if;

  loop
    with expired as (
      select h.ctid from eo_monitor.history h where h.expires_sec < cutoff
      order by h.expires_sec limit 2000 for update skip locked
    )
    delete from eo_monitor.history h using expired where h.ctid = expired.ctid;
    get diagnostics n = row_count;
    removed := removed + n;
    exit when n < 2000;
    -- Drain unusually large backlogs across heartbeats. Do not advance
    -- last_success_at before the sweep is complete.
    if clock_timestamp() - started > interval '400 milliseconds' then return new; end if;
  end loop;

  update eo_monitor.retention set last_success_at = statement_timestamp(),
    last_deleted = removed where singleton;
  return new;
exception when others then
  -- Roll back this subtransaction only, keep the heartbeat, retry next time.
  raise warning 'EO history cleanup failed (SQLSTATE %)', sqlstate;
  return new;
end;
$$;

revoke all on function eo_monitor.sweep_history() from public, anon, authenticated;
grant execute on function eo_monitor.sweep_history() to service_role;
create or replace trigger eo_live_hourly_cleanup
  after insert or update of value on eo_monitor.documents
  for each row when (left(new.key, 9) = 'eo_6c765f')
  execute function eo_monitor.sweep_history();

-- Encourage timely reuse of deleted space on small projects. Never run a
-- blocking VACUUM FULL on an ingestion path.
alter table eo_monitor.history set (autovacuum_vacuum_scale_factor = 0.05);
commit;
