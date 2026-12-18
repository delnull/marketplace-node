/**
 * 节点激励协议 v1 —— **必备管理面**（挂在 /api/incentives/admin）。
 *
 * 平台节点管理台只通过本协议渲染/操作；节点不另设一套专属管理接口。
 * staff（节点员工）可只读：GET 允许，POST 仅节点主。
 */

import express from 'express';
import { ok, fail, wrap, makeAuthMiddleware, simpleRateLimit } from '../http.js';
import { verifySession, isHost } from '../auth.js';
import { logAudit } from '../audit.js';
import { assertProtocol } from './protocol.js';
import { adminRecordsView, adminView } from './present.js';
import { runAdminAction } from './service.js';

const nodeAdmin = makeAuthMiddleware(verifySession, { nodeAdmin: true });
const hostOnly = makeAuthMiddleware(verifySession, { hostOnly: true });
const limiter = simpleRateLimit({ windowMs: 60_000, max: 60, message: '激励管理操作过于频繁，请稍后再试' });

const router = express.Router();

async function respond(res, fn) {
  try {
    return await fn();
  } catch (e) {
    if (e?.userMessage) return fail(res, e.userMessage, 1, e.statusCode || 400);
    throw e;
  }
}

router.get(
  '/',
  limiter,
  nodeAdmin,
  wrap(async (req, res) => {
    const host = await isHost(req.auth.address);
    const data = await adminView({ isHost: host });
    assertProtocol('admin', data);
    ok(res, data);
  })
);

router.get(
  '/records/:kind',
  limiter,
  nodeAdmin,
  wrap(async (req, res) => {
    const data = await respond(res, () => adminRecordsView({ kind: String(req.params.kind), query: req.query }));
    if (!data) return;
    assertProtocol('records', data);
    ok(res, data);
  })
);

router.post(
  '/actions/:id',
  limiter,
  hostOnly,
  wrap(async (req, res) => {
    const actor = String(req.auth.address).toLowerCase();
    const id = String(req.params.id);
    const fields = req.body?.fields && typeof req.body.fields === 'object' ? req.body.fields : {};
    const r = await respond(res, () => runAdminAction({ actor, id, fields }));
    if (!r) return;
    if (r.audit) {
      await logAudit({
        req,
        actor,
        actorRole: 'host',
        action: r.audit.action,
        targetType: r.audit.targetType,
        targetId: r.audit.targetId,
        detail: r.audit.detail || {},
        shopCode: null,
      });
    }
    ok(res, { schema: 1 }, r.message || '成功');
  })
);

export default router;
