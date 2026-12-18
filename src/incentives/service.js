/**
 * 参考实现的领域服务：邀请码、预览/接受、结算、管理动作。
 * HTTP 只做鉴权/解析/审计接线，业务判据在本文件。
 */

import crypto from 'node:crypto';
import { listPaymentTokenConfigs } from '../paymentTokens.js';
import { nodeOwner } from '../shops.js';
import { logAudit } from '../audit.js';
import {
  KIND_LABEL,
  MAX_PLANS,
  PLAN_KINDS,
  cleanText,
  mergeConfigFields,
  normalizeConfig,
  parseMicroDecimal,
} from './plans.js';
import {
  acceptBinding,
  activeCodeOf,
  adminRebind,
  appendPlanVersion,
  bindingOf,
  cancelPayout,
  claimableOf,
  createPlan,
  createPayout,
  ensureInviteCode,
  freezeBinding,
  getBinding,
  getPayout,
  getSettings,
  loadPlans,
  markPayoutPaid,
  resolveCode,
  rotateInviteCode,
  saveSettings,
  setPlanBudget,
  unfreezeBinding,
  voidUnclaimedEntries,
} from './store.js';
import { previewView } from './present.js';
import { verifyPayoutTx } from './payout.js';
import { runIncentiveReconcile } from './reconcile.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function planId() {
  let s = '';
  for (let i = 0; i < 12; i += 1) s += CROCKFORD[crypto.randomInt(0, CROCKFORD.length)];
  return s;
}

function userError(message) {
  const e = new Error(message);
  e.userMessage = message;
  return e;
}

function planTitle(plan) {
  return plan?.latest?.config?.title || (plan ? KIND_LABEL[plan.kind] : '');
}

/** 公开可用的 USDT 出金资产：节点 payment_tokens 里第一个 6 位小数的 token */
async function usdtToken() {
  const tokens = await listPaymentTokenConfigs();
  return tokens.find((t) => Number(t.decimals) === 6) || null;
}

function invitePlanTitles(plans) {
  return plans
    .filter((p) => ['invite_rebate', 'invite_bonus', 'welcome_bonus'].includes(p.kind) && p.latest?.status !== 'ended')
    .map((p) => planTitle(p));
}

async function hasInviteSurface() {
  const plans = await loadPlans();
  return plans.some((p) => ['invite_rebate', 'invite_bonus', 'welcome_bonus'].includes(p.kind) && p.latest?.status !== 'ended');
}

// ── 用户动作 ──────────────────────────────────────────────────────────────

export async function runUserAction({ user, id, fields }) {
  if (id === 'invite.code.create') {
    if (!(await hasInviteSurface())) throw userError('本节点没有进行中的邀请计划');
    const r = await ensureInviteCode(user);
    return { message: r.created ? '邀请码已生成' : '你已有邀请码', audit: null };
  }
  const m = /^claim\.([A-Za-z0-9._-]{1,64})$/.exec(id);
  if (m) {
    const planIdWanted = m[1];
    const plans = await loadPlans();
    const plan = plans.find((p) => p.id === planIdWanted);
    if (!plan) throw userError('计划不存在');
    const claimable = await claimableOf({ planId: plan.id, beneficiary: user, currency: plan.currency });
    const min = BigInt(plan.latest.config.minClaimMicro || '0');
    if (claimable <= 0n) throw userError('当前没有可结算的奖励');
    if (claimable < min) throw userError('未达到最低结算额');
    try {
      const created = await createPayout({ planId: plan.id, beneficiary: user, currency: plan.currency, amountMicro: claimable.toString() });
      return { message: `结算单 #${created.id} 已生成，等待节点付款`, audit: null };
    } catch (e) {
      if (e?.code === 'ER_DUP_ENTRY') throw userError('已有结算单在处理中');
      throw e;
    }
  }
  throw Object.assign(userError('未知操作'), { statusCode: 404 });
}

// ── 邀请预览 / 接受 ───────────────────────────────────────────────────────

export async function previewInvite({ code, viewer = null }) {
  const plans = await loadPlans();
  const titles = invitePlanTitles(plans);
  const settings = await getSettings();
  const row = await resolveCode(code);
  if (!row || String(row.state) !== 'active') {
    return { view: previewView({ inviter: row?.inviter || '0x0000000000000000000000000000000000000000', planTitles: titles, acceptable: false, reason: 'invalid', message: '邀请码无效或已失效', selfRebindAllowed: settings.allowSelfRebind }), row: null };
  }
  if (!titles.length) {
    return { view: previewView({ inviter: String(row.inviter), planTitles: titles, acceptable: false, reason: 'unavailable', message: '节点暂无进行中的邀请计划', selfRebindAllowed: settings.allowSelfRebind }), row };
  }
  const inviter = String(row.inviter).toLowerCase();
  let binding = null;
  if (viewer) {
    binding = await bindingOf(viewer);
    if (String(viewer).toLowerCase() === inviter) {
      return { view: previewView({ inviter, planTitles: titles, acceptable: false, reason: 'self', message: '不能邀请自己', selfRebindAllowed: settings.allowSelfRebind }), row, binding };
    }
    if (binding) {
      if (binding.inviter === inviter) {
        return { view: previewView({ inviter, planTitles: titles, acceptable: true, reason: 'already', message: '你已绑定该邀请人', selfRebindAllowed: settings.allowSelfRebind, boundInviter: binding.inviter }), row, binding };
      }
      if (binding.state === 'frozen') {
        return { view: previewView({ inviter, planTitles: titles, acceptable: false, reason: 'frozen', message: '你的绑定已被冻结，请联系节点处理', selfRebindAllowed: settings.allowSelfRebind }), row, binding };
      }
      if (!settings.allowSelfRebind) {
        return { view: previewView({ inviter, planTitles: titles, acceptable: false, reason: 'bound_other', message: '你已有邀请人；本节点不允许自助改绑', selfRebindAllowed: false, boundInviter: binding.inviter }), row, binding };
      }
      return { view: previewView({ inviter, planTitles: titles, acceptable: true, reason: 'rebind', message: '接受后将改绑邀请人（只影响之后创建的订单）', selfRebindAllowed: true, boundInviter: binding.inviter }), row, binding };
    }
  }
  return { view: previewView({ inviter, planTitles: titles, acceptable: true, selfRebindAllowed: settings.allowSelfRebind }), row, binding };
}

export async function acceptInvite({ user, code }) {
  const settings = await getSettings();
  const row = await resolveCode(code);
  if (!row || String(row.state) !== 'active') {
    return { schema: 1, accepted: false, reason: 'invalid', message: '邀请码无效或已失效' };
  }
  const inviter = String(row.inviter).toLowerCase();
  if (String(user).toLowerCase() === inviter) {
    return { schema: 1, accepted: false, reason: 'self', message: '不能邀请自己' };
  }
  if (!(await hasInviteSurface())) {
    return { schema: 1, accepted: false, reason: 'unavailable', message: '节点暂无进行中的邀请计划' };
  }
  const r = await acceptBinding({
    invitee: user,
    inviter,
    code: String(row.code),
    allowSelfRebind: settings.allowSelfRebind,
  });
  switch (r.action) {
    case 'created':
      return { schema: 1, accepted: true, message: '已接受邀请' };
    case 'already':
      return { schema: 1, accepted: true, reason: 'already', message: '你已绑定该邀请人' };
    case 'rebound':
      return { schema: 1, accepted: true, reason: 'rebound', message: '已改绑邀请人，仅影响之后创建的订单' };
    case 'bound_other':
      return { schema: 1, accepted: false, reason: 'bound_other', message: '你已有邀请人；本节点不允许自助改绑' };
    case 'frozen':
      return { schema: 1, accepted: false, reason: 'frozen', message: '你的绑定已被冻结，请联系节点处理' };
    case 'self':
      return { schema: 1, accepted: false, reason: 'self', message: '不能邀请自己' };
    case 'invalid':
      return { schema: 1, accepted: false, reason: 'invalid', message: '邀请码无效或已失效' };
    default:
      return { schema: 1, accepted: false, reason: 'invalid', message: '接受邀请失败' };
  }
}

// ── 管理动作 ──────────────────────────────────────────────────────────────

function auditInfo(action, targetType, targetId, detail) {
  return { action, targetType, targetId, detail };
}

function requireField(fields, key) {
  const v = fields?.[key];
  if (v === undefined || v === null || String(v).trim() === '') throw userError(`缺少字段：${key}`);
  return v;
}

function decimalOf(v, label) {
  const micro = parseMicroDecimal(v);
  if (micro === null || BigInt(micro) <= 0n) throw userError(`${label}必须是大于 0 的金额（最多 6 位小数）`);
  return micro;
}

function boolOf(v) {
  return v === true || v === 'true' || v === 1 || v === '1';
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
function addressField(fields, key, label) {
  const raw = String(requireField(fields, key)).trim();
  if (!ADDRESS_RE.test(raw)) throw userError(`${label}格式非法`);
  return raw.toLowerCase();
}

/** 管理动作里的原因/说明是单行协议文本：入口先清洗换行与控制字符（见 plans.cleanText） */
function reasonField(fields, key = 'reason', max = 200) {
  return cleanText(requireField(fields, key)).slice(0, max);
}

function payoutIdField(fields) {
  const id = Number(requireField(fields, 'payoutId'));
  if (!Number.isSafeInteger(id) || id <= 0) throw userError('结算单编号非法');
  return id;
}

async function createPlanAction({ kind, fields, actor }) {
  if (!PLAN_KINDS.includes(kind)) throw userError('未知计划类型');
  const plans = await loadPlans();
  if (plans.length >= MAX_PLANS) throw userError(`计划数量已达上限 ${MAX_PLANS}`);
  const currency = String(requireField(fields, 'currency'));
  if (currency !== 'BTY' && currency !== 'USDT') throw userError('币种只能是 BTY 或 USDT');
  let token = null;
  if (currency === 'USDT') {
    token = await usdtToken();
    if (!token) throw userError('节点未配置 6 位小数的出金 ERC20 资产，无法创建 USDT 计划');
  }
  const config = mergeConfigFields(kind, null, fields);
  const budgetMicro = parseMicroDecimal(fields.budgetMicro ?? '0');
  if (budgetMicro === null) throw userError('预算金额格式非法（最多 6 位小数）');
  if (BigInt(budgetMicro) <= 0n) throw userError('预算总额必须大于 0');
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const id = planId();
    try {
      await createPlan({
        id,
        kind,
        currency,
        payoutToken: token ? String(token.address).toLowerCase() : null,
        tokenSymbol: token ? String(token.symbol) : null,
        tokenDecimals: token ? Number(token.decimals) : null,
        config,
        budgetMicro,
        createdBy: actor,
      });
      return { message: `计划已创建：${config.title}`, audit: auditInfo(`incentive.plan.create.${kind}`, 'incentive_plan', id, { title: config.title, currency, budgetMicro }) };
    } catch (e) {
      if (e?.code === 'ER_DUP_ENTRY') continue;
      throw e;
    }
  }
  throw userError('计划编号生成失败，请重试');
}

async function editPlanAction({ planId: id, fields, actor }) {
  const plans = await loadPlans();
  const plan = plans.find((p) => p.id === id);
  if (!plan) throw userError('计划不存在');
  const config = mergeConfigFields(plan.kind, plan.latest.config, fields);
  const status = plan.latest?.status || 'active';
  const version = await appendPlanVersion({ planId: id, status, config, createdBy: actor });
  return {
    message: `已保存版本 v${version}（只影响之后创建的订单）`,
    audit: auditInfo('incentive.plan.edit', 'incentive_plan', id, { version, title: config.title }),
  };
}

async function schedulePlanAction({ planId: id, fields, actor }) {
  const plans = await loadPlans();
  const plan = plans.find((p) => p.id === id);
  if (!plan) throw userError('计划不存在');
  const config = mergeConfigFields(plan.kind, plan.latest.config, fields);
  const status = plan.latest?.status || 'active';
  const version = await appendPlanVersion({ planId: id, status, config, createdBy: actor });
  return {
    message: `已保存版本 v${version}（只影响之后创建的订单）`,
    audit: auditInfo('incentive.plan.schedule', 'incentive_plan', id, { version }),
  };
}

async function statusAction({ fields, actor }) {
  const id = String(requireField(fields, 'planId'));
  const status = String(requireField(fields, 'status'));
  if (!['active', 'paused', 'ended'].includes(status)) throw userError('状态非法');
  const plans = await loadPlans();
  const plan = plans.find((p) => p.id === id);
  if (!plan) throw userError('计划不存在');
  const version = await appendPlanVersion({ planId: id, status, config: plan.latest.config, createdBy: actor });
  return {
    message: `计划状态已更新为 ${status}`,
    audit: auditInfo('incentive.plan.status', 'incentive_plan', id, { status, version }),
  };
}

async function budgetAction({ fields, actor }) {
  const id = String(requireField(fields, 'planId'));
  const amount = decimalOf(requireField(fields, 'amount'), '预算总额');
  await setPlanBudget({ planId: id, totalMicro: amount });
  return { message: '预算已更新', audit: auditInfo('incentive.plan.budget', 'incentive_plan', id, { totalMicro: amount }) };
}

/**
 * 管理动作总入口：只返回 {message, audit}；HTTP 层负责鉴权与写审计。
 * staff 只读由描述层控制，写动作这里再做一次 hostOnly 兜底（route 层）。
 */
export async function runAdminAction({ actor, id, fields }) {
  const settings = await getSettings();
  if (id === 'settings.save') {
    // 只提交部分开关时保留另一个的当前值；不能把"没提交"当成"关掉"
    const has = (k) => fields && Object.prototype.hasOwnProperty.call(fields, k);
    const next = await saveSettings({
      allowRebind: has('allow_rebind') ? boolOf(fields.allow_rebind) : settings.allowRebind,
      allowSelfRebind: has('allow_self_rebind') ? boolOf(fields.allow_self_rebind) : settings.allowSelfRebind,
    });
    return {
      message: '设置已保存',
      audit: auditInfo('incentive.settings.save', 'node', 'incentive', {
        allowRebind: next.allowRebind,
        allowSelfRebind: next.allowSelfRebind,
      }),
    };
  }
  if (id.startsWith('plan.create.')) {
    return createPlanAction({ kind: id.slice('plan.create.'.length), fields, actor });
  }
  if (id.startsWith('plan.edit.')) {
    return editPlanAction({ planId: id.slice('plan.edit.'.length), fields, actor });
  }
  if (id.startsWith('plan.schedule.')) {
    return schedulePlanAction({ planId: id.slice('plan.schedule.'.length), fields, actor });
  }
  if (id === 'plan.status') return statusAction({ fields, actor });
  if (id === 'plan.budget') return budgetAction({ fields, actor });
  if (id === 'binding.rebind') {
    if (!settings.allowRebind) throw userError('本节点已关闭管理台改绑');
    const invitee = addressField(fields, 'invitee', '被邀请人地址');
    const inviter = addressField(fields, 'inviter', '邀请人地址');
    const reason = reasonField(fields);
    await adminRebind({ invitee, inviter, reason, actor });
    return { message: '已改绑邀请人（只影响之后创建的订单）', audit: auditInfo('incentive.binding.rebind', 'incentive_binding', invitee, { inviter, reason }) };
  }
  if (id === 'binding.freeze') {
    const invitee = addressField(fields, 'invitee', '被邀请人地址');
    const reason = reasonField(fields);
    await freezeBinding({ invitee, reason });
    return { message: '绑定已冻结', audit: auditInfo('incentive.binding.freeze', 'incentive_binding', invitee, { reason }) };
  }
  if (id === 'binding.unfreeze') {
    const invitee = addressField(fields, 'invitee', '被邀请人地址');
    await unfreezeBinding({ invitee });
    return { message: '绑定已解冻', audit: auditInfo('incentive.binding.unfreeze', 'incentive_binding', invitee, {}) };
  }
  if (id === 'binding.void_unclaimed') {
    const invitee = addressField(fields, 'invitee', '被邀请人地址');
    const reason = reasonField(fields);
    const r = await voidUnclaimedEntries({ invitee, reason });
    return { message: `已作废 ${r.count} 条未结算奖励`, audit: auditInfo('incentive.binding.void_unclaimed', 'incentive_binding', invitee, { ...r, reason }) };
  }
  if (id === 'payout.confirm') {
    const payoutId = payoutIdField(fields);
    const txHash = String(requireField(fields, 'txHash')).toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(txHash)) throw userError('交易哈希格式非法');
    const payout = await getPayout(payoutId);
    if (!payout) throw userError('结算单不存在');
    // 先判状态再做链上 RPC：已取消/已到账的结算单不该浪费一次外部调用，也不该给出误导性报错
    if (payout.status !== 'requested') throw userError('结算单不在待结算状态，请刷新后重试');
    const plan = (await loadPlans()).find((p) => p.id === String(payout.plan_id));
    if (!plan) throw userError('计划不存在');
    const owner = await nodeOwner();
    if (!owner) throw userError('本节点未配置节点主地址，无法核验出金');
    const verified = await verifyPayoutTx({ payout, plan, txHash, owner });
    if (!verified.ok) throw userError(verified.message);
    try {
      await markPayoutPaid({ id: payoutId, txHash, confirmedBy: actor });
    } catch (e) {
      if (e?.code === 'ER_DUP_ENTRY') throw userError('该交易哈希已被其他结算单使用');
      throw e;
    }
    return {
      message: `结算单 #${payoutId} 已确认到账`,
      audit: auditInfo('incentive.payout.confirm', 'incentive_payout', String(payoutId), { txHash, amountMicro: String(payout.amount_micro) }),
    };
  }
  if (id === 'payout.cancel') {
    const payoutId = payoutIdField(fields);
    const reason = reasonField(fields);
    await cancelPayout({ id: payoutId, reason });
    return { message: '结算单已取消', audit: auditInfo('incentive.payout.cancel', 'incentive_payout', String(payoutId), { reason }) };
  }
  if (id === 'code.rotate') {
    const inviter = addressField(fields, 'inviter', '邀请人地址');
    const reason = reasonField(fields);
    const r = await rotateInviteCode({ inviter, reason });
    return { message: '邀请码已轮换', audit: auditInfo('incentive.code.rotate', 'incentive_invite_code', inviter, { oldCode: r.oldCode, code: r.code, reason }) };
  }
  if (id === 'reconcile.run') {
    const r = await runIncentiveReconcile({ manual: true });
    if (r.busy) throw userError('对账正在运行，请稍后再试');
    const failed = r.stats?.failedPlans?.length || 0;
    return {
      message: failed
        ? `对账完成：新增 ${r.stats?.processed || 0} 条，${failed} 个计划失败`
        : `对账完成：新增 ${r.stats?.processed || 0} 条`,
      audit: auditInfo('incentive.reconcile.run', 'node', 'incentive', { processed: r.stats?.processed || 0, stalledPlans: r.stats?.stalledPlans || [] }),
    };
  }
  throw Object.assign(userError('未知管理操作'), { statusCode: 404 });
}

export { logAudit };
