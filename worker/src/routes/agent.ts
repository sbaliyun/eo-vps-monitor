/**
 * Agent 接口（HTTP 模式）。
 */

import { Hono } from 'hono';
import type { AgentMode } from '../store/agent-context';
import { adminSettingsOf } from '../store/core';
import { localRateLimit } from '../store/ratelimit';
import { authenticateAgent, buildAgentPolicy, extractReportItems, ingestBasicInfo, ingestReports, pingTasksForClient } from '../services/agent';
import { maybeRunMaintenance } from '../services/maintenance';
import { flushAudit } from '../services/notify';
import { clientIp, isObject, services, type AppContext, type HonoEnv } from './common';
import { readJsonWithLimit } from '../utils/request-body';

export const agentRoutes = new Hono<HonoEnv>();

const REPORT_MAX_BODY_BYTES = 512 * 1024;

function bearerToken(c: AppContext): string {
  const header = c.req.header('Authorization') || '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

async function requireAgent(c: AppContext, mode: AgentMode) {
  const app = services(c);
  const ip = clientIp(c);
  const attempt = localRateLimit(`agent-auth-attempt:${ip}`, 600, 60_000, app.now());
  if (!attempt.allowed) {
    c.header('Retry-After', String(attempt.retryAfter));
    return { response: c.json({ error: '请求过于频繁' }, 429) };
  }
  const token = bearerToken(c);
  const auth = token ? await authenticateAgent(app, token, mode) : null;
  if (!auth) {
    const failure = localRateLimit(`agent-auth-failure:${ip}`, 20, 60_000, app.now());
    if (!failure.allowed) {
      c.header('Retry-After', String(failure.retryAfter));
      return { response: c.json({ error: '认证失败次数过多，请稍后重试' }, 429) };
    }
    return { response: c.json({ error: 'Unauthorized' }, 401) };
  }
  return { auth };
}

agentRoutes.post('/register', (c) => c.json({ error: '自动注册已移除，请在后台添加节点后使用安装命令' }, 410));

agentRoutes.get('/policy', async (c) => {
  const result = await requireAgent(c, 'policy');
  if ('response' in result) return result.response;
  const app = services(c);
  const policy = await buildAgentPolicy(app, result.auth.core, result.auth.client);
  // Agent policy requests also advance request-triggered maintenance.
  if (app.kv.remaining() >= 4) app.waitUntil(maybeRunMaintenance(app, 'agent'));
  return c.json(policy);
});

agentRoutes.post('/report', async (c) => {
  const inline = c.req.header('X-Agent-Policy') === 'inline-v1';
  const result = await requireAgent(c, inline ? 'inline' : 'report');
  if ('response' in result) return result.response;
  const app = services(c);
  const { core, client } = result.auth;
  const limited = localRateLimit(`agent-report:${client.uuid}`, 120, 60_000, app.now());
  if (!limited.allowed) {
    c.header('Retry-After', String(limited.retryAfter));
    return c.json({ error: `请求过于频繁，请 ${limited.retryAfter} 秒后重试` }, 429);
  }
  const parsed = await readJsonWithLimit(c.req.raw, REPORT_MAX_BODY_BYTES);
  if (!parsed.ok) {
    return parsed.reason === 'too_large'
      ? c.json({ error: `上报数据不能超过 ${REPORT_MAX_BODY_BYTES} 字节` }, 413)
      : c.json({ error: '上报数据 JSON 格式错误' }, 400);
  }
  if (!isObject(parsed.body)) return c.json({ error: '上报数据必须是 JSON 对象' }, 400);
  const items = extractReportItems(parsed.body);
  if (items.length === 0) return c.json({ error: '上报数据不能为空' }, 400);
  try {
    const ingest = await ingestReports(app, core, client, items, clientIp(c, ''), inline);
    // Older agents have a 4 KiB ACK limit. Only negotiate inline policies
    // explicitly, and never turn an accepted batch into a failed upload.
    let policy;
    if (inline) {
      try {
        policy = await buildAgentPolicy(app, core, client);
      } catch {
        console.warn('[agent] inline policy unavailable; agent will refresh separately');
      }
      if (app.kv.remaining() >= 4) app.waitUntil(maybeRunMaintenance(app, 'agent'));
    }
    app.waitUntil(flushAudit(app, Number(adminSettingsOf(core).audit_log_preserve_time || 2160)));
    return c.json({ success: true, persisted: ingest.persisted, accepted: ingest.accepted, policy });
  } catch (error) {
    console.error('[agent] report failed:', error instanceof Error ? error.message : String(error));
    return c.json({ error: '上报失败' }, 500);
  }
});

agentRoutes.get('/ping/tasks', async (c) => {
  const result = await requireAgent(c, 'ping');
  if ('response' in result) return result.response;
  const settings = adminSettingsOf(result.auth.core);
  const interval = Math.min(3600, Math.max(60, Number(settings.ping_record_persist_interval_sec) || 120));
  const tasks = pingTasksForClient(result.auth.core, result.auth.client.uuid, interval);
  if (c.req.query('format') === 'v2') return c.json({ tasks, next_poll_sec: tasks.length ? 3600 : 600 });
  return c.json(tasks);
});

// 旧版 Agent 单独上报基础信息（系统、CPU、地区等）；新版随 /report 的 basic_info 一起上报。
agentRoutes.post('/uploadBasicInfo', async (c) => {
  const result = await requireAgent(c, 'basic');
  if ('response' in result) return result.response;
  const parsed = await readJsonWithLimit(c.req.raw, 64 * 1024);
  if (!parsed.ok || !isObject(parsed.body)) return c.json({ error: '基础信息 JSON 格式错误' }, 400);
  await ingestBasicInfo(services(c), result.auth.client, parsed.body, clientIp(c, ''));
  return c.json({ success: true });
});
agentRoutes.post('/ping/result', (c) => c.json({ error: '请升级 Agent：Ping 结果已随 /api/clients/report 上报' }, 410));

// This port accepts Agent reports over HTTP.
agentRoutes.get('/report', (c) => c.json({
  error: '当前 EO 版本使用 HTTP 上报，请使用 --mode http（或设置 CF_MONITOR_MODE=http）重新安装 Agent',
  mode: 'http',
}, 426));
