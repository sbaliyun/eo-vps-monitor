-- One private read per Agent request. Keep authentication, viewer state and the
-- previous heartbeat in one snapshot; never send the whole core to the worker.
begin;
create or replace function public.eo_monitor_agent_context(p_hash text, p_mode text)
returns jsonb
language plpgsql stable security invoker set search_path = ''
as $$
declare
  cfg jsonb;
  node jsonb;
  uid text;
  prefs jsonb;
  result jsonb;
  previous jsonb;
  sites jsonb;
  routing jsonb := '[]';
  certificates jsonb;
  ssl text;
  regions boolean;
  auto_ssl boolean;
  policy boolean := p_mode in ('policy','inline');
  report boolean := p_mode in ('report','inline');
begin
  if p_hash is null or p_hash !~ '^sha256:[0-9a-f]{64}$'
    or p_mode is null or p_mode not in ('policy','inline','report','basic','ping') then
    return null;
  end if;
  select value::jsonb into cfg from eo_monitor.documents where key = 'eo_636f7265';
  select c into node from jsonb_array_elements(cfg->'clients') c
    where c->>'token_hash' = p_hash limit 1;
  uid := node->>'uuid';
  if uid is null then return null; end if;

  result := jsonb_build_object('client', jsonb_build_object(
    'uuid', uid, 'name', node->'name', 'traffic_reset_day', node->'traffic_reset_day'));
  if p_mode = 'basic' then return result; end if;
  -- Channel credentials are read separately only if a notification fires.
  select coalesce(jsonb_object_agg(k,v), '{}') into prefs
  from jsonb_each(cfg->'settings') s(k,v)
  where k = 'ping_record_persist_interval_sec'
     or (policy and k in ('live_poll_active_interval_sec','live_poll_active_max_duration_sec','ssl_probe_client'))
     or (report and k in ('record_enabled','record_preserve_time','ping_record_preserve_time',
       'record_persist_interval_sec','notification_method','enable_ip_change_notification',
       'webhook_retry_count','audit_log_preserve_time'))
     or ((policy or report) and k = 'live_poll_idle_interval_sec');

  result := result || jsonb_build_object('settings', prefs,
    'ping_tasks', coalesce((select jsonb_agg(task) from jsonb_array_elements(cfg->'ping_tasks') task
      where (task->>'all_clients')::boolean or (task->'clients') ? uid), '[]'));
  if p_mode = 'ping' then return result; end if;

  if report then
    select value::jsonb into previous from eo_monitor.documents
      where key = 'eo_' || encode(convert_to('lv_' || uid, 'UTF8'), 'hex');
    -- All IDs are needed to distinguish deleted tasks from temporarily
    -- unassigned ones. Only send definitions applicable to this client.
    result := result || jsonb_build_object(
      'heartbeat', jsonb_build_object('h', previous->'h', 'm', previous->'m'),
      'ping_ids', coalesce((select jsonb_agg(t->'id') from jsonb_array_elements(cfg->'ping_tasks') t), '[]'),
      'rule_ids', coalesce((select jsonb_agg(r->'id') from jsonb_array_elements(cfg->'load_notifications') r), '[]'),
      'load_notifications', coalesce((select jsonb_agg(r) from jsonb_array_elements(cfg->'load_notifications') r
        where jsonb_array_length(r->'clients') = 0 or (r->'clients') ? uid), '[]'));
  end if;

  select coalesce(jsonb_agg(w), '[]') into sites
    from jsonb_array_elements(cfg->'websites') w where (w->>'enabled')::boolean;
  ssl := coalesce(nullif(btrim(prefs->>'ssl_probe_client'), ''), 'auto');
  if policy then
    result := result || jsonb_build_object('viewers_until', coalesce((
      select value::jsonb->'until' from eo_monitor.documents where key = 'eo_76696577657273'), '0'));
    regions := exists(select from jsonb_array_elements(sites) w where w->>'agent_probe_mode' = 'country_auto');
    auto_ssl := ssl = 'auto' and exists(select from jsonb_array_elements(sites) w
      where w->>'method' <> 'TCP' and w->>'url' ~* '^https://');
    if regions or auto_ssl then
      -- Keep locale-dependent ties in JS. For SSL alone only the online,
      -- lowest-order eligible group can win, so omit every other heartbeat.
      with visible as materialized (
        select c, d.value::jsonb as live, coalesce((c->>'sort_order')::integer,0) as rank
        from jsonb_array_elements(cfg->'clients') c
        left join eo_monitor.documents d on d.key = 'eo_' || encode(convert_to('lv_' || (c->>'uuid'), 'UTF8'), 'hex')
        where not coalesce((c->>'hidden')::boolean, false)
      ), choices as (
        select *, coalesce(auto_ssl and (live->>'exp')::bigint > extract(epoch from now())*1000
          and (live#>'{m,features}') ? 'ssl_cert', false) as eligible from visible
      )
      select coalesce(jsonb_agg(jsonb_build_array(c->'uuid', c->'name', rank,
        case when regions then coalesce(nullif(live#>>'{m,region}', ''), c#>>'{seed,region}') end,
        eligible)), '[]') into routing
      from choices where regions or (eligible and rank = (select min(rank) from choices where eligible));
    end if;
    result := result || jsonb_build_object('routing', routing);
  end if;

  -- Preserve checks from a previous assignment. A certificate-only result
  -- needs just the enabled HTTPS monitor's ID and configuration revision.
  with task as (
    select w, w->>'method' <> 'TCP' and w->>'url' ~* '^https://' as https,
      w->>'agent_probe_mode' = 'country_auto'
      or (w->>'agent_probe_mode' = 'selected' and (w->'agent_probe_clients') ? uid) as assigned
    from jsonb_array_elements(sites) w
  ), included as (
    select *, coalesce(assigned or (policy and https and (ssl = uid or (ssl = 'auto' and
      exists(select from jsonb_array_elements(routing) r where r->>0 = uid and (r->>4)::boolean)))), false) as full_task
    from task
  )
  select coalesce(jsonb_agg(w) filter(where full_task), '[]'),
    coalesce(jsonb_object_agg(w->>'id',w->'config_revision') filter(where report and https and not full_task), '{}')
  into sites, certificates from included;
  return result || jsonb_build_object('websites', sites, 'ssl_revisions', certificates);
end;
$$;

revoke all on function public.eo_monitor_agent_context(text,text) from public, anon, authenticated;
grant execute on function public.eo_monitor_agent_context(text,text) to service_role;
notify pgrst, 'reload schema';
commit;
