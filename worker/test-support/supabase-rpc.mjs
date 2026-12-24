export function fakeRpc(t, reply) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    const method = url.pathname.split('/').at(-1);
    const args = JSON.parse(init.body);
    calls.push({ url, method, args, init });
    return reply(method, args, url.origin);
  });
  return calls;
}

export function mockProject(t) {
  const data = new Map();
  const calls = fakeRpc(t, (method, args) => {
    if (method === 'eo_monitor_get_many') {
      return Response.json(Object.fromEntries(args.p_keys.filter(key => data.has(key)).map(key => [key, data.get(key)])));
    }
    if (method === 'eo_monitor_agent_context' && args.p_mode === 'policy') {
      const core = JSON.parse(data.get('eo_636f7265') ?? '{}');
      const client = core.clients?.find(c => c.token_hash === args.p_hash);
      if (!client) return Response.json(null);
      const { uuid, name, traffic_reset_day } = client;
      return Response.json({
        client: { uuid, name, traffic_reset_day }, viewers_until: 0, routing: [],
        settings: core.settings ?? {}, ping_tasks: core.ping_tasks ?? [], websites: core.websites ?? [],
      });
    }
    if (method === 'eo_monitor_import_core') {
      if (data.size) return Response.json(false);
      data.set('eo_636f7265', args.p_value);
      return Response.json(true);
    }
    if (method === 'eo_monitor_put') data.set(args.p_key, args.p_value);
    else if (method === 'eo_monitor_delete') data.delete(args.p_key);
    else return new Response('Unknown RPC', { status: 404 });
    return Response.json(true);
  });
  return { data, calls };
}
