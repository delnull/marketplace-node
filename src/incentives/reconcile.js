/**
 * 参考实现的计佣对账任务（**条目唯一写入口**）。
 *
 * 设计要点：
 *  - 按「计划版本」水位推进（不同版本成熟期可以不同），FIFO 处理终局订单；
 *  - 订单创建时刻决定适用版本；`created_at` 落在版本窗口内才处理；
 *  - 成熟判据：status ∈ confirmed/settled/expired 且 updated_at + vestingDays 已过；
 *  - 预算不足：停在当前订单、**不推进水位**（先到先得；追加预算后下一轮继续）；
 *  - 条目唯一键防重；HTTP 路径不写条目；单飞锁避免两轮并发重复扫描。
 */

import { getDb } from '../db.js';
import { withRedisLock } from '../redis.js';
import { INCOME_STATUS, sqlIn } from '../orderStatus.js';
import config from '../config.js';
import { inSchedule, versionAt, rewardOf, INVITE_KINDS } from './plans.js';
import {
  BudgetExhausted,
  countEntriesForInvitee,
  insertEntry,
  loadPlans,
  markScanRun,
  scanStateOf,
  setScanState,
  sumEntriesForBeneficiary,
} from './store.js';

const OVERLAP_MS = 3600_000;
const BATCH = 200;

let timer = null;
let running = false;
let lastRunAt = null;
let lastError = null;
let lastStats = null;

export function incentiveReconcileStatus() {
  return { running, lastRunAt, lastError, stats: lastStats };
}

/**
 * 冻结只作用于**当前绑定**下的归因：旧订单归因给 A、后来改绑到 B，再冻结 B 不应连带
 * 冻结 A 的已创建订单（"已有订单归因与奖励不变"）；无绑定/已改绑时当前冻结不适用。
 */
async function frozenForAttribution(invitee, attrInviter) {
  const row = await getDb().get('SELECT inviter, state FROM incentive_bindings WHERE invitee = ?', String(invitee).toLowerCase());
  if (!row || String(row.state) !== 'frozen') return false;
  return String(row.inviter).toLowerCase() === String(attrInviter).toLowerCase();
}

async function isProxyOrder(orderId) {
  const row = await getDb().get('SELECT 1 AS hit FROM proxy_drafts WHERE order_id = ? LIMIT 1', Number(orderId));
  return !!row;
}

/**
 * 处理一个版本窗口：返回 { processed, stalled }。
 * 调用方持有单飞锁。
 */
async function reconcileVersion({ plan, version, nextEffective, now }) {
  const vestingDays = Number(version.config.vestingDays || 7);
  const to = new Date(now.getTime() - vestingDays * 86_400_000);
  const state = await scanStateOf({ planId: plan.id, version: version.version });
  const from = state?.scanned_to ? new Date(state.scanned_to) : new Date(version.effectiveFrom);
  if (from.getTime() > to.getTime()) {
    await markScanRun({ planId: plan.id, version: version.version });
    return { processed: 0, stalled: false };
  }
  const createdFrom = new Date(version.effectiveFrom);
  const createdTo = nextEffective ? new Date(nextEffective) : null;
  let cursorAt = new Date(from.getTime() - OVERLAP_MS);
  let cursorId = 0;
  let processed = 0;
  let stalled = false;
  let advancedTo = from;

  for (;;) {
    const invite = INVITE_KINDS.includes(plan.kind);
    const where = [
      `o.status IN ${sqlIn(INCOME_STATUS)}`,
      'o.updated_at >= ?',
      'o.updated_at <= ?',
      '(o.updated_at > ? OR (o.updated_at = ? AND o.id > ?))',
      'o.created_at >= ?',
      createdTo ? 'o.created_at < ?' : '1 = 1',
    ];
    const params = [new Date(from.getTime() - OVERLAP_MS), to, cursorAt, cursorAt, cursorId, createdFrom];
    if (createdTo) params.push(createdTo);
    let sql;
    if (invite) {
      where.push("a.state = 'active'");
      sql = `SELECT o.*, a.inviter AS attr_inviter,
                    c.refunded_amount_wei, c.claim_paid_wei, c.stake_paid_wei
               FROM incentive_order_attribution a
               JOIN orders o ON o.id = a.order_id
               LEFT JOIN order_chain c ON c.order_id = o.id
              WHERE ${where.join(' AND ')}
              ORDER BY o.updated_at ASC, o.id ASC
              LIMIT ?`;
    } else {
      sql = `SELECT o.*, c.refunded_amount_wei, c.claim_paid_wei, c.stake_paid_wei
               FROM orders o
               LEFT JOIN order_chain c ON c.order_id = o.id
              WHERE ${where.join(' AND ')}
              ORDER BY o.updated_at ASC, o.id ASC
              LIMIT ?`;
    }
    params.push(BATCH);
    const rows = await getDb().all(sql, ...params);
    if (!rows.length) break;

    for (const order of rows) {
      const applicable = versionAt(plan.versions, order.created_at);
      if (!applicable || applicable.version !== version.version) {
        advancedTo = order.updated_at;
        continue;
      }
      // 版本在订单创建时刻必须是 active：paused/ended 版本覆盖的新订单不计佣
      // （旧版本覆盖的订单仍按旧版本结算，见 loadPlans 的版本链）。
      if (applicable.status !== 'active') {
        advancedTo = order.updated_at;
        continue;
      }
      if (!inSchedule(version.config, order.created_at)) {
        advancedTo = order.updated_at;
        continue;
      }
      const buyer = String(order.buyer).toLowerCase();
      const inviteKind = INVITE_KINDS.includes(plan.kind);
      if (inviteKind) {
        if (await frozenForAttribution(buyer, order.attr_inviter)) {
          advancedTo = order.updated_at;
          continue;
        }
      }
      const proxy = inviteKind ? false : await isProxyOrder(order.id);
      const reward = rewardOf({
        kind: plan.kind,
        plan,
        config: version.config,
        order,
        inviter: inviteKind ? order.attr_inviter : null,
        invitee: buyer,
        proxy,
      });
      if (!reward) {
        advancedTo = order.updated_at;
        continue;
      }
      if (version.config.firstOrderOnly && plan.kind === 'invite_rebate') {
        const prior = await countEntriesForInvitee({ planId: plan.id, invitee: buyer });
        if (prior > 0) {
          advancedTo = order.updated_at;
          continue;
        }
      }
      const cap = version.config.capPerInviterMicro ? BigInt(version.config.capPerInviterMicro) : null;
      if (cap !== null) {
        const used = await sumEntriesForBeneficiary({ planId: plan.id, beneficiary: reward.beneficiary });
        if (used + BigInt(reward.amountMicro) > cap) {
          advancedTo = order.updated_at;
          continue;
        }
      }
      const availableAt = new Date(
        (order.updated_at instanceof Date ? order.updated_at.getTime() : Date.parse(order.updated_at)) + vestingDays * 86_400_000
      );
      try {
        const r = await insertEntry({
          planId: plan.id,
          planVersion: version.version,
          orderId: order.id,
          invitee: reward.invitee,
          beneficiary: reward.beneficiary,
          kind: reward.entryKind,
          baseMicro: reward.baseMicro,
          rateBps: reward.rateBps,
          amountMicro: reward.amountMicro,
          currency: plan.currency,
          availableAt,
        });
        if (!r.duplicate) processed += 1;
        advancedTo = order.updated_at;
      } catch (e) {
        if (e instanceof BudgetExhausted) {
          stalled = true;
          break;
        }
        throw e;
      }
    }

    cursorAt = rows[rows.length - 1].updated_at;
    cursorId = Number(rows[rows.length - 1].id);
    if (stalled) break;
    if (rows.length < BATCH) break;
  }

  await markScanRun({ planId: plan.id, version: version.version });
  if (!stalled) {
    await setScanState({ planId: plan.id, version: version.version, scannedTo: to });
  } else if (advancedTo.getTime() > from.getTime()) {
    await setScanState({ planId: plan.id, version: version.version, scannedTo: advancedTo });
  }
  return { processed, stalled };
}

/** 跑一轮（单飞）。manual=true 供管理动作调用。 */
export async function runIncentiveReconcile({ manual = false } = {}) {
  if (running) return { busy: true, ...incentiveReconcileStatus() };
  running = true;
  const stats = { plans: 0, versions: 0, processed: 0, stalledPlans: [], failedPlans: [] };
  try {
    const lock = await withRedisLock('incentive-reconcile', 120_000, async () => {
      const plans = await loadPlans();
      const now = new Date();
      stats.plans = plans.length;
      for (const plan of plans) {
        /*
          单计划异常不拖垮整轮：坏计划记入 failedPlans，其余计划照常对账；
          预算不足则**停止该计划的后续版本**（预算挂在计划级，不能允许新版本插队花掉预算）。
        */
        try {
          for (let i = 0; i < plan.versions.length; i += 1) {
            const version = plan.versions[i];
            const next = plan.versions[i + 1]?.effectiveFrom || null;
            stats.versions += 1;
            const r = await reconcileVersion({ plan, version, nextEffective: next, now });
            stats.processed += r.processed;
            if (r.stalled) {
              if (!stats.stalledPlans.includes(plan.id)) stats.stalledPlans.push(plan.id);
              break;
            }
          }
        } catch (e) {
          const message = String(e?.message || e).slice(0, 300);
          stats.failedPlans.push({ planId: plan.id, message });
          console.error(`[incentive] 计划 ${plan.id} 对账失败（其余计划继续）:`, message);
        }
      }
      return true;
    });
    if (!lock.acquired) {
      // 锁被别的进程持有：不算失败，下一轮再来
      stats.skipped = true;
    }
    lastRunAt = new Date();
    lastError = stats.failedPlans.length
      ? `部分计划对账失败：${stats.failedPlans.map((f) => f.planId).join('、')}`
      : null;
    lastStats = stats;
    return { busy: false, ...incentiveReconcileStatus() };
  } catch (e) {
    lastRunAt = new Date();
    lastError = String(e?.message || e).slice(0, 300);
    lastStats = stats;
    if (manual) throw e;
    console.error('[incentive] 对账失败（下轮重试）:', e?.message || e);
    return { busy: false, ...incentiveReconcileStatus() };
  } finally {
    running = false;
  }
}

export function startIncentiveReconcile() {
  if (timer) return;
  const interval = config.incentive?.reconcileIntervalMs || 60_000;
  const tick = async () => {
    try {
      await runIncentiveReconcile();
    } catch (e) {
      console.error('[incentive] 对账异常:', e?.message || e);
    }
  };
  timer = setInterval(tick, interval);
  timer.unref?.();
  // 启动后先跑一轮（异步，不阻塞 listen）
  void tick();
  console.log(`[incentive] 计佣对账已启动（每 ${Math.round(interval / 1000)}s）`);
}

export function stopIncentiveReconcile() {
  if (timer) clearInterval(timer);
  timer = null;
}
