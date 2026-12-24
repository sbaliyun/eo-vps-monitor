-- Optional, one-time import of the EO core document. No API for replacing it.
begin;

create or replace function public.eo_monitor_import_core(p_value text)
returns boolean
language plpgsql volatile security invoker set search_path = ''
as $$
declare
  doc jsonb := p_value::jsonb;
begin
  if doc->'schema' is distinct from '1'::jsonb
     or jsonb_typeof(doc->'settings') is distinct from 'object'
     or jsonb_typeof(doc->'clients') is distinct from 'array'
     or jsonb_array_length(doc->'users') is distinct from 1
     or coalesce(doc#>>'{users,0,passwd}', '') = ''
     or coalesce(doc#>>'{users,0,uuid}', '') = ''
     or coalesce(doc#>>'{users,0,username}', '') = ''
  then
    raise exception 'Invalid EO core document';
  end if;

  -- Serialize with other imports and normal writers, including a concurrent
  -- first login. Never modify or merge an already initialized destination.
  lock table eo_monitor.documents in share row exclusive mode;
  if exists (select from eo_monitor.documents) then return false; end if;
  insert into eo_monitor.documents(key, value) values ('eo_636f7265', p_value)
    on conflict (key) do nothing;
  return found;
end;
$$;

revoke all on function public.eo_monitor_import_core(text) from public, anon, authenticated;
grant execute on function public.eo_monitor_import_core(text) to service_role;

notify pgrst, 'reload schema';
commit;
