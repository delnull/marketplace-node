/**
 * 节点激励参考实现的总装：初始化、后台任务、两个 router、对账状态。
 */

import { ensureSettings } from './store.js';
import {
  incentiveReconcileStatus,
  runIncentiveReconcile,
  startIncentiveReconcile,
  stopIncentiveReconcile,
} from './reconcile.js';
import { snapshotAttribution } from './store.js';
import { runUserAction, runAdminAction, previewInvite, acceptInvite } from './service.js';
import router from './routes.js';
import adminRouter from './admin.js';

/** 启动期调用：确保 settings 单例行存在（失败不拖垮节点，路由层读到时会再补） */
export async function initIncentives() {
  try {
    await ensureSettings();
  } catch (e) {
    console.error('[incentive] 设置初始化失败（启动继续）:', e?.message || e);
  }
}

export {
  router as incentivesRouter,
  adminRouter as incentivesAdminRouter,
  startIncentiveReconcile,
  stopIncentiveReconcile,
  runIncentiveReconcile,
  incentiveReconcileStatus,
  snapshotAttribution,
  runUserAction,
  runAdminAction,
  previewInvite,
  acceptInvite,
};
