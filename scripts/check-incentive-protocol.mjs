#!/usr/bin/env node
/**
 * 节点激励协议 v1 一致性检查器。
 *
 * 用途：任何节点实现者拿它对自己的 origin 自测；平台验收/运维体检也用它。
 * 读数以 GET 为主；拒绝路径验证会发未知动作/`__probe__` 邀请码的 POST 探针（参考实现不会落库；
 * 第三方实现若把 `__probe__` 当真实入口，探针可能命中，运行前先确认）。
 *
 * 用法：
 *   node scripts/check-incentive-protocol.mjs https://node.example.com
 *   node scripts/check-incentive-protocol.mjs https://node.example.com --token=<普通用户 Bearer>
 *   node scripts/check-incentive-protocol.mjs https://node.example.com --admin-token=<节点管理员 Bearer>
 *   （令牌也可从环境变量 MK_INCENTIVE_TOKEN / MK_INCENTIVE_ADMIN_TOKEN 读取，避免进入 shell 历史）
 *
 * 退出码：0 = 全部通过（SKIP 不算失败）；1 = 有 FAIL；2 = 用法/网络错误。
 */

import { assertProtocol, ProtocolError } from '../src/incentives/protocol.js';

const args = process.argv.slice(2);
const originArg = args.find((a) => !a.startsWith('--'));
const tokenArg =
  (args.find((a) => a.startsWith('--token=')) || '').slice('--token='.length) || String(process.env.MK_INCENTIVE_TOKEN || '');
const adminArg =
  (args.find((a) => a.startsWith('--admin-token=')) || '').slice('--admin-token='.length) ||
  String(process.env.MK_INCENTIVE_ADMIN_TOKEN || '');

if (!originArg) {
  console.error('用法：check-incentive-protocol.mjs <origin> [--token=…] [--admin-token=…]');
  process.exit(2);
}
const origin = originArg.replace(/\/+$/, '');

const results = [];
function record(level, name, detail = '') {
  results.push({ level, name, detail });
  const tag = level === 'PASS' ? 'PASS' : level === 'SKIP' ? 'SKIP' : 'FAIL';
  console.log(`[${tag}] ${name}${detail ? ` — ${detail}` : ''}`);
}
function pass(name, detail) {
  record('PASS', name, detail);
}
function fail(name, detail) {
  record('FAIL', name, detail);
}
function skip(name, detail) {
  record('SKIP', name, detail);
}

async function req(method, path, { token = '', body = undefined } = {}) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(`${origin}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    return { networkError: String(e?.message || e) };
  }
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json, headers: res.headers };
}

function envelopeOk(r) {
  return r && !r.networkError && r.json && r.json.code === 0 && r.json.data && typeof r.json.data === 'object';
}

function checkShape(label, subject, data) {
  try {
    assertProtocol(subject, data);
    pass(`${label} 形状合法`);
    return true;
  } catch (e) {
    if (e instanceof ProtocolError) fail(`${label} 形状非法`, e.message);
    else fail(`${label} 校验异常`, String(e?.message || e));
    return false;
  }
}

function capabilityList(root) {
  return Array.isArray(root?.capabilities) ? root.capabilities.map(String) : [];
}

async function main() {
  console.log(`激励协议 v1 一致性检查：${origin}`);
  console.log(`普通令牌：${tokenArg ? '已提供' : '未提供（认证相关项将 SKIP）'}；管理令牌：${adminArg ? '已提供' : '未提供'}`);

  const rootRes = await req('GET', '/api/incentives');
  if (rootRes.networkError) {
    fail('GET /api/incentives 可达', rootRes.networkError);
    return summarize();
  }
  if (!envelopeOk(rootRes)) {
    fail('GET /api/incentives 返回成功信封', `HTTP ${rootRes.status}，code=${rootRes.json?.code}`);
    return summarize();
  }
  pass('GET /api/incentives 返回成功信封');
  const root = rootRes.json.data;
  const shapeOk = checkShape('公开根', 'root', root);
  if (!shapeOk) return summarize();
  const caps = capabilityList(root);
  console.log(`  能力：${caps.join(', ') || '(仅 plans)'}`);

  // /me
  if (caps.includes('me')) {
    const anon = await req('GET', '/api/incentives/me');
    if (anon.status === 401) pass('GET /me 未登录返回 401');
    else fail('GET /me 未登录应 401', `HTTP ${anon.status}`);
    if (tokenArg) {
      const me = await req('GET', '/api/incentives/me', { token: tokenArg });
      if (!envelopeOk(me)) fail('GET /me（带令牌）返回成功信封', `HTTP ${me.status}`);
      else {
        checkShape('/me', 'me', me.json.data);
        // records：逐一检查声明的 kind（未登录必须 401；带令牌形状合法）
        const kinds = new Set();
        for (const view of [...(me.json.data.participations || []), ...(me.json.data.offers || [])]) {
          for (const r of view.records || []) kinds.add(String(r.kind));
        }
        for (const kind of kinds) {
          const path = `/api/incentives/records/${encodeURIComponent(kind)}?limit=5`;
          const no = await req('GET', path);
          if (no.status === 401) pass(`GET records/${kind} 未登录 401`);
          else fail(`GET records/${kind} 未登录应 401`, `HTTP ${no.status}`);
          const withToken = await req('GET', path, { token: tokenArg });
          if (!envelopeOk(withToken)) fail(`GET records/${kind} 返回成功信封`, `HTTP ${withToken.status}`);
          else checkShape(`records/${kind}`, 'records', withToken.json.data);
        }
        // 未知记录 kind：用户面必须拒绝而不是返回空成功
        const unknownKind = await req('GET', '/api/incentives/records/__probe__?limit=5', { token: tokenArg });
        if (unknownKind.status === 200 && unknownKind.json?.code === 0) fail('未知用户记录 kind 不得成功', 'code=0');
        else pass('未知用户记录 kind 被拒绝', `HTTP ${unknownKind.status} code=${unknownKind.json?.code}`);
      }
    } else {
      skip('/me 认证形状', '未提供 --token');
    }
  } else {
    skip('/me', '节点未声明 me 能力');
  }

  // actions：未登录必须 401；带令牌用不存在的动作探测（必须不是成功）
  if (caps.includes('actions')) {
    const anon = await req('POST', '/api/incentives/actions/__probe__', { body: { fields: {} } });
    if (anon.status === 401) pass('POST actions 未登录 401');
    else fail('POST actions 未登录应 401', `HTTP ${anon.status}`);
    if (tokenArg) {
      const probe = await req('POST', '/api/incentives/actions/__probe__', { token: tokenArg, body: { fields: {} } });
      if (probe.status === 200 && probe.json?.code === 0) fail('未知动作不得成功', 'code=0');
      else pass('未知动作被拒绝', `HTTP ${probe.status} code=${probe.json?.code}`);
    } else {
      skip('未知动作探测', '未提供 --token');
    }
  }

  // invite
  if (caps.includes('invite')) {
    const preview = await req('GET', '/api/incentives/invite/preview?code=__probe__');
    if (!envelopeOk(preview)) fail('GET invite/preview 返回成功信封', `HTTP ${preview.status}`);
    else {
      checkShape('invite/preview', 'preview', preview.json.data);
      if (preview.json.data.acceptable === false) pass('探测码返回 acceptable=false');
      else fail('探测码不得 acceptable=true');
    }
    if (tokenArg) {
      const personalized = await req('GET', '/api/incentives/invite/preview?code=__probe__', { token: tokenArg });
      if (!envelopeOk(personalized)) fail('GET invite/preview（带令牌）返回成功信封', `HTTP ${personalized.status}`);
      else checkShape('invite/preview（带令牌）', 'preview', personalized.json.data);
    }
    const acceptAnon = await req('POST', '/api/incentives/invite/accept', { body: { code: '__probe__' } });
    if (acceptAnon.status === 401) pass('POST invite/accept 未登录 401');
    else fail('POST invite/accept 未登录应 401', `HTTP ${acceptAnon.status}`);
    if (tokenArg) {
      const acceptProbe = await req('POST', '/api/incentives/invite/accept', { token: tokenArg, body: { code: '__probe__' } });
      if (!envelopeOk(acceptProbe)) fail('POST invite/accept（探查码）返回成功信封', `HTTP ${acceptProbe.status}`);
      else {
        checkShape('invite/accept（探查码）', 'accept', acceptProbe.json.data);
        if (acceptProbe.json.data.accepted === false) pass('探查码 accepted=false');
        else fail('探查码不得 accepted=true');
      }
    }
  }

  // 管理面必备
  const adminAnon = await req('GET', '/api/incentives/admin');
  if (adminAnon.status === 401) pass('GET admin 未登录 401（必备管理面存在）');
  else fail('GET admin 未登录应 401', `HTTP ${adminAnon.status}`);
  const adminActionAnon = await req('POST', '/api/incentives/admin/actions/__probe__', { body: { fields: {} } });
  if (adminActionAnon.status === 401) pass('POST admin/actions 未登录 401');
  else fail('POST admin/actions 未登录应 401', `HTTP ${adminActionAnon.status}`);
  if (adminArg) {
    const admin = await req('GET', '/api/incentives/admin', { token: adminArg });
    if (!envelopeOk(admin)) fail('GET admin（管理令牌）返回成功信封', `HTTP ${admin.status}`);
    else {
      checkShape('admin', 'admin', admin.json.data);
      // 遍历全部声明的记录（不是只抽查前 3 种）
      for (const decl of admin.json.data.records || []) {
        const kind = String(decl.kind);
        const params = new URLSearchParams({ limit: '5' });
        const filter = (decl.filters || []).find((f) => f.type === 'select' && f.options?.length);
        if (filter) params.set(String(filter.key), String(filter.options[0].value));
        const page = await req('GET', `/api/incentives/admin/records/${encodeURIComponent(kind)}?${params}`, { token: adminArg });
        if (!envelopeOk(page)) fail(`GET admin/records/${kind} 返回成功信封`, `HTTP ${page.status}`);
        else checkShape(`admin/records/${kind}`, 'records', page.json.data);
      }
      const unknownKind = await req('GET', '/api/incentives/admin/records/__probe__?limit=5', { token: adminArg });
      if (unknownKind.status === 200 && unknownKind.json?.code === 0) fail('未知管理记录 kind 不得成功', 'code=0');
      else pass('未知管理记录 kind 被拒绝', `HTTP ${unknownKind.status} code=${unknownKind.json?.code}`);
      const unknownAction = await req('POST', '/api/incentives/admin/actions/__probe__', { token: adminArg, body: { fields: {} } });
      if (unknownAction.status === 200 && unknownAction.json?.code === 0) fail('未知管理动作不得成功', 'code=0');
      else pass('未知管理动作被拒绝', `HTTP ${unknownAction.status} code=${unknownAction.json?.code}`);
    }
  } else {
    skip('管理面认证形状', '未提供 --admin-token');
  }

  return summarize();
}

function summarize() {
  const failed = results.filter((r) => r.level === 'FAIL');
  const passed = results.filter((r) => r.level === 'PASS').length;
  const skipped = results.filter((r) => r.level === 'SKIP').length;
  console.log(`\n结果：PASS ${passed} · FAIL ${failed.length} · SKIP ${skipped}`);
  return failed.length ? 1 : 0;
}

let code = 2;
try {
  code = await main();
} catch (e) {
  console.error(`[FAIL] 检查器异常：${e?.stack || e?.message || e}`);
  code = 2;
}
/*
  不用 `process.exit(code)`：Windows 上在 fetch（undici）还有未回收句柄时强制退出会撞
  libuv 断言（`!(handle->flags & UV_HANDLE_CLOSING)`），结果在 PASS 之后以崩溃码收场，
  运维脚本无法区分"检查通过"与"检查器自己挂了"。设 exitCode 让事件循环自然收口；
  顶层 await 已保证所有请求完成。
*/
process.exitCode = code;
