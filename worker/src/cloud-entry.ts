import { handleMonitorRequest, jsonResponse, trustedEdgeOneRequest, type EdgeOneContext } from './edgeone-entry';
import { resolveInvocation } from './platform/env';
import { createSupabaseBinding } from './platform/supabase';

// edgeone@1.7.13's Node adapter passes Object.fromEntries(response.headers) to
// res.writeHead(). Duplicate names would discard the session cookie. Give this
// adapter Node's string[] representation, retaining the native getSetCookie().
function preserveCookies(response: Response): Response {
  const headers = response.headers as Headers & { getSetCookie?(): string[] };
  const cookies = headers.getSetCookie?.();
  if (cookies && cookies.length > 1) {
    Object.defineProperty(headers, Symbol.iterator, {
      value: function* () {
        for (const pair of headers.entries()) if (pair[0] !== 'set-cookie') yield pair;
        yield ['set-cookie', cookies];
      },
    });
  }
  return response;
}

// Cloud Functions provide a Web Request and a separate trusted context.clientIp.
export async function onRequest(context: EdgeOneContext & { clientIp?: string }): Promise<Response> {
  const { env } = resolveInvocation(context.env, undefined);
  env.EDGEONE = true;
  env.MONITOR_BACKEND = 'supabase';
  try {
    env.MONITOR_KV = createSupabaseBinding(env);
  } catch {
    // Never route a misconfigured Cloud deployment to an old global KV binding.
    return jsonResponse({
      ok: false, platform: 'tencent-edgeone', backend: 'supabase',
      error: '请检查 EdgeOne Cloud Functions 的 SUPABASE_URL 和 SUPABASE_SECRET_KEY 配置并重新部署。',
    }, 503);
  }
  const request = trustedEdgeOneRequest(context.request, context.clientIp || 'unknown');
  return preserveCookies(await handleMonitorRequest(request, env));
}

export default onRequest;
