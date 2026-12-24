-- Keep EdgeOne's physical eo_<hex> keys and the exact stored text. This
-- allows importing existing KV values without reformatting secrets or numbers.
begin;

create schema if not exists eo_monitor;
revoke all on schema eo_monitor from public, anon, authenticated;
grant usage on schema eo_monitor to service_role;

create table if not exists eo_monitor.documents (
  key text primary key check (octet_length(key) <= 512 and key ~ '^eo_([0-9a-f]{2})+$'),
  value text not null check (octet_length(value) <= 921600),
  updated_at timestamptz not null default now()
);

alter table eo_monitor.documents enable row level security;
revoke all on table eo_monitor.documents from public, anon, authenticated;
grant select, insert, update, delete on table eo_monitor.documents to service_role;

-- A single call for concurrently fetched documents. Missing keys are omitted.
create or replace function public.eo_monitor_get_many(p_keys text[])
returns jsonb
language sql stable security invoker set search_path = ''
as $$
  select coalesce(jsonb_object_agg(d.key, d.value), '{}'::jsonb)
  from eo_monitor.documents as d
  where d.key = any(p_keys);
$$;

create or replace function public.eo_monitor_put(p_key text, p_value text)
returns boolean
language plpgsql volatile security invoker set search_path = ''
as $$
begin
  insert into eo_monitor.documents as d (key, value)
    values (p_key, p_value)
  on conflict (key) do update set
    value = excluded.value, updated_at = now()
  -- lv_<uuid>: a slower write must not rewind a newer heartbeat. Permit
  -- equal receipt times for the legacy basic-info endpoint's metadata update.
  where case when left(excluded.key, 9) = 'eo_6c765f'
    then coalesce((excluded.value::jsonb ->> 't')::bigint, 0)
      >= coalesce((d.value::jsonb ->> 't')::bigint, 0)
    else true end;
  return found;
end;
$$;

create or replace function public.eo_monitor_delete(p_key text)
returns boolean
language plpgsql volatile security invoker set search_path = ''
as $$
begin
  delete from eo_monitor.documents where key = p_key;
  return true;
end;
$$;

-- Explicitly remove Supabase's default function grants on every re-apply.
revoke all on function public.eo_monitor_get_many(text[]),
  public.eo_monitor_put(text, text), public.eo_monitor_delete(text)
  from public, anon, authenticated;
grant execute on function public.eo_monitor_get_many(text[]),
  public.eo_monitor_put(text, text), public.eo_monitor_delete(text)
  to service_role;

notify pgrst, 'reload schema';
commit;
