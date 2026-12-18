/**
 * 节点激励协议 v1 —— 公开/用户端点（挂在 /api/incentives）。
 *
 * 管理面在 ./admin.js（挂在 /api/incentives/admin，必备）。
 * 这里只做：鉴权、限流、调用领域服务、构造响应；形状由 protocol.js 自校验。
 */

import express from 'express';
import { ok, fail, wrap, bearerToken, makeAuthMiddleware, simpleRateLimit } from '../http.js';
import { verifySession } from '../auth.js';
import { assertProtocol } from './protocol.js';
import { meView, rootView, stripInternal, userRecordsView } from './present.js';
import { acceptInvite, previewInvite, runUserAction } from './service.js';

const requireAuth = makeAuthMiddleware(verifySession);

const publicLimiter = simpleRateLimit({ windowMs: 60_000, max: 120, message: '激励信息读取过于频繁，请稍后再试' });
const userLimiter = simpleRateLimit({ windowMs: 60_000, max: 120, message: '激励信息读取过于频繁，请稍后再试' });
const actionLimiter = simpleRateLimit({ windowMs: 60_000, max: 30, message: '操作过于频繁，请稍后再试' });
const inviteLimiter = simpleRateLimit({ windowMs: 60_000, max: 60, message: '邀请操作过于频繁，请稍后再试' });

const router = express.Router();

/** 预期业务错误 → fail；非预期异常原样抛给 wrap（生产 500 / 测试原文） */
async function respond(res, fn, okMessage = '成功') {
  try {
    return await fn();
  } catch (e) {
    if (e?.userMessage) return fail(res, e.userMessage, 1, e.statusCode || 400);
    throw e;
  }
}

router.get(
  '/',
  publicLimiter,
  wrap(async (req, res) => {
    const data = await rootView();
    assertProtocol('root', data);
    // 公开计划不含隐私字段：允许共享缓存 30s（与商品/店铺公开读同口径）
    res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
    res.setHeader('Vary', 'Origin, Authorization');
    ok(res, data);
  })
);

router.get(
  '/me',
  userLimiter,
  requireAuth,
  wrap(async (req, res) => {
    const data = stripInternal(await meView(req.auth.address));
    assertProtocol('me', data);
    ok(res, data);
  })
);

router.get(
  '/records/:kind',
  userLimiter,
  requireAuth,
  wrap(async (req, res) => {
    const data = await userRecordsView({ user: req.auth.address, kind: String(req.params.kind), query: req.query });
    assertProtocol('records', data);
    ok(res, data);
  })
);

router.post(
  '/actions/:id',
  actionLimiter,
  requireAuth,
  wrap(async (req, res) => {
    const r = await respond(res, () =>
      runUserAction({
        user: String(req.auth.address).toLowerCase(),
        id: String(req.params.id),
        fields: req.body?.fields && typeof req.body.fields === 'object' ? req.body.fields : {},
      })
    );
    if (!r) return;
    ok(res, { schema: 1 }, r.message || '成功');
  })
);

router.get(
  '/invite/preview',
  inviteLimiter,
  wrap(async (req, res) => {
    const code = String(req.query.code || '').trim();
    if (!code || code.length > 128 || !/^[A-Za-z0-9_-]+$/.test(code)) return fail(res, '邀请码格式非法', 1, 400);
    let viewer = null;
    const token = bearerToken(req);
    if (token) {
      try {
        const payload = await verifySession(token);
        viewer = String(payload.address).toLowerCase();
      } catch {
        return fail(res, '登录状态无效，请重新登录', 401, 401);
      }
    }
    const r = await previewInvite({ code, viewer });
    assertProtocol('preview', r.view);
    ok(res, r.view);
  })
);

router.post(
  '/invite/accept',
  actionLimiter,
  requireAuth,
  wrap(async (req, res) => {
    const code = String(req.body?.code || '').trim();
    if (!code || code.length > 128 || !/^[A-Za-z0-9_-]+$/.test(code)) return fail(res, '邀请码格式非法', 1, 400);
    const data = await acceptInvite({ user: String(req.auth.address).toLowerCase(), code });
    assertProtocol('accept', data);
    ok(res, data, data.message || (data.accepted ? '已接受邀请' : '未能接受邀请'));
  })
);

export default router;
