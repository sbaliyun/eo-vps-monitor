-- Run after 20261224000100_monitor.sql. Only the small aggregation state lives
-- in the original node_<uuid> document. Sample rows disappear with their node.
begin;

create table if not exists eo_monitor.history (
  node_key text not null references eo_monitor.documents(key) on delete cascade,
  kind text not null check (kind in ('fine', 'coarse', 'ping', 'ping_coarse', 'gpu')),
  task_id bigint not null,
  sample_sec bigint not null,
  payload jsonb not null,
  expires_sec bigint not null,
  primary key (node_key, kind, sample_sec, task_id)
);
create index if not exists eo_history_expiry on eo_monitor.history(expires_sec);
alter table eo_monitor.history enable row level security;
revoke all on table eo_monitor.history from public, anon, authenticated;
grant select, insert, update, delete on table eo_monitor.history to service_role;

-- Only chart requests fetch samples. For a report the caller supplies load
-- rules with column indexes from RECORD_FIELDS. Aggregate older samples here,
-- leaving the caller to combine them with the new points in the same report.
create or replace function public.eo_monitor_history_read(
  p_key text, p_query jsonb, p_now bigint
) returns jsonb
language sql stable security invoker set search_path = ''
as $$
  select coalesce((
    select jsonb_build_object(
      'version', d.xmin::text,
      'head', d.value::jsonb,
      'stats', case when p_query->>'mode' = 'ingest' and d.value::jsonb->>'_history' = '1'
      then (
        select jsonb_object_agg(r.id, jsonb_build_object(
          'samples', a.samples, 'exceeded', a.exceeded, 'avg_value', coalesce(a.mean, 0)))
        from jsonb_to_recordset(p_query->'rules')
          as r(id text, since bigint, field integer, total integer, threshold double precision)
        cross join lateral (
          select count(v) samples, count(*) filter (where v >= r.threshold) exceeded, avg(v) mean
          from (
            select case
              when r.total is null then (h.payload->>r.field)::double precision
              when (h.payload->>r.total)::double precision > 0
                then (h.payload->>r.field)::double precision / (h.payload->>r.total)::double precision * 100
              else 0 end as v
            from eo_monitor.history as h
            where h.node_key = d.key and h.kind = 'fine' and h.expires_sec >= p_now
              and h.sample_sec between r.since and p_now
          ) as points
        ) as a
      ) end,
      'rows', case when p_query->>'mode' = 'ingest' then '[]'::jsonb else coalesce((
        select jsonb_agg(jsonb_build_array(s.kind, s.task_id, s.sample_sec, s.payload)
                         order by s.sample_sec)
        from (
          select h.kind, h.task_id, h.sample_sec, h.payload
          from eo_monitor.history as h
          where h.node_key = d.key and h.expires_sec >= p_now
            and h.sample_sec >= coalesce((p_query->>'since')::bigint, 0)
            and h.sample_sec <= coalesce((p_query->>'until')::bigint, 9223372036854775807)
            and case p_query->>'mode'
              when 'recent' then h.kind = 'fine'
              when 'load' then h.kind in ('fine', 'coarse')
              when 'ping' then h.kind in ('ping', 'ping_coarse')
                and h.task_id in (select value::bigint from jsonb_array_elements_text(p_query->'ids'))
              when 'gpu' then h.kind = 'gpu'
              when 'all' then true
              else false end
          order by h.sample_sec desc
          limit (p_query->>'limit')::integer
        ) as s
      ), '[]'::jsonb) end
    )
    from eo_monitor.documents as d
    where d.key = p_key and left(d.key, 13) = 'eo_6e6f64655f'
  ), '{}'::jsonb);
$$;

-- The version is the previous row's transaction ID, used only for the short
-- read/append interval of a single report. Concurrent writers must re-read
-- the checkpoint before applying a new set of changes.
create or replace function public.eo_monitor_history_append(
  p_key text, p_version text, p_head jsonb, p_rows jsonb,
  p_now bigint, p_keep integer, p_keep_ping integer, p_tasks bigint[]
) returns boolean
language plpgsql volatile security invoker set search_path = ''
as $$
begin
  if left(p_key, 13) <> 'eo_6e6f64655f'
     or p_keep not between 3600 and 259200 or p_keep_ping not between 3600 and 259200
     or jsonb_typeof(p_rows) <> 'array' or p_head->>'_history' is distinct from '1'
  then
    raise exception 'Invalid history append';
  end if;
  if p_version is null then
    insert into eo_monitor.documents (key, value) values (p_key, p_head::text)
    on conflict (key) do nothing;
  else
    update eo_monitor.documents as d set value = p_head::text, updated_at = now()
    where d.key = p_key and d.xmin::text = p_version;
  end if;
  if not found then return false; end if;

  -- Read an imported EO node document once, then replace it with a checkpoint.
  -- A second import of the same node also replaces its previous sample rows.
  if p_head->>'_import' = 'true' then
    delete from eo_monitor.history where node_key = p_key;
  end if;

  insert into eo_monitor.history (node_key, kind, task_id, sample_sec, payload, expires_sec)
    select p_key, x->>0, (x->>1)::bigint, (x->>2)::bigint, x->3,
      (x->>2)::bigint + case x->>0
        when 'fine' then 14400 when 'ping' then 14400
        when 'ping_coarse' then p_keep_ping else p_keep end
    from jsonb_array_elements(p_rows) as v(x)
  on conflict (node_key, kind, sample_sec, task_id)
    do update set payload = excluded.payload, expires_sec = excluded.expires_sec;

  -- Ordinary writes only touch their new points. A non-NULL task list
  -- signals a removed task or shorter retention setting. General expiration
  -- is handled by the hourly cleanup; reads always filter expired rows.
  if p_tasks is not null then
    delete from eo_monitor.history where node_key = p_key and (
      (kind in ('coarse', 'gpu') and sample_sec < p_now - p_keep)
      or (kind = 'ping_coarse' and sample_sec < p_now - p_keep_ping)
      or (kind in ('ping', 'ping_coarse') and not (task_id = any(p_tasks)))
    );
    update eo_monitor.history
      set expires_sec = sample_sec + case when kind = 'ping_coarse' then p_keep_ping else p_keep end
      where node_key = p_key and (
        (kind in ('coarse', 'gpu') and expires_sec > sample_sec + p_keep)
        or (kind = 'ping_coarse' and expires_sec > sample_sec + p_keep_ping)
      );
  end if;
  return true;
end;
$$;

revoke all on function public.eo_monitor_history_read(text,jsonb,bigint),
  public.eo_monitor_history_append(text,text,jsonb,jsonb,bigint,integer,integer,bigint[])
  from public, anon, authenticated;
grant execute on function public.eo_monitor_history_read(text,jsonb,bigint),
  public.eo_monitor_history_append(text,text,jsonb,jsonb,bigint,integer,integer,bigint[])
  to service_role;

notify pgrst, 'reload schema';
commit;
