/**
 * 参考实现 → 协议视图。
 *
 * 只做"把节点数据摆成协议形状"：不解释业务、不做前端判断。
 * 所有视图都用 src/incentives/protocol.js 自校验（测试覆盖）。
 */

import { listPaymentTokenConfigs } from '../paymentTokens.js';
import {
  KIND_LABEL,
  PLAN_KINDS,
  INVITE_KINDS,
  MAX_PLANS,
  createFields,
  termsFields,
  metaFields,
  microToDecimal,
  planStatusOf,
} from './plans.js';
import {
  activeCodeOf,
  claimableGroups,
  countsForAdmin,
  getSettings,
  listBindingHistory,
  listBindings,
  listCodes,
  listEntries,
  listIncentiveAudit,
  listPayouts,
  loadPlans,
  participationData,
  pendingPayouts,
} from './store.js';
import { incentiveReconcileStatus } from './reconcile.js';
import { cleanText } from './plans.js';

const TZ_NOW = () => new Date();

function amountValue(micro, currency, symbol) {
  return { type: 'amount', value: String(micro), decimals: 6, symbol: symbol || currency };
}
function textValue(v) {
  return { type: 'text', value: String(v) };
}
function fact(label, value) {
  return { label, value };
}
function bpsValue(bps) {
  return { type: 'percent', bps: String(bps) };
}

function planSymbol(plan) {
  // 展示口径以**记账币种**为准（USDT/BTY）；出金资产另以事实行说明，避免把 MOCK 当成计账单位
  return String(plan.currency || 'USDT').slice(0, 16);
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS = /^0x0{40}$/i;

/** 协议 label 上限 60：所有派生 label 统一截断，避免合法配置（如 80 字标题）撑爆管理面 */
function clipLabel(value, max = 60) {
  const s = String(value ?? '');
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;
}

function isInviteKind(kind) {
  return INVITE_KINDS.includes(kind);
}

function scheduleFacts(config) {
  const out = [];
  if (config.startAt) out.push(fact('开始时间', { type: 'date', value: new Date(config.startAt).toISOString() }));
  if (config.endAt) out.push(fact('结束时间', { type: 'date', value: new Date(config.endAt).toISOString() }));
  return out;
}

/** 计划公开卡片（不含任何用户数据） */
function planSections(plan) {
  const cfg = plan.latest?.config || {};
  const sym = planSymbol(plan);
  const facts = [];
  if (plan.kind === 'invite_rebate' || plan.kind === 'order_cashback') {
    facts.push(fact('返佣比例', bpsValue(cfg.rateBps)));
    facts.push(fact('计佣基数', textValue(cfg.base === 'total' ? '订单总额' : '商品金额')));
    facts.push(fact('最低订单金额', amountValue(cfg.minOrderMicro, plan.currency, sym)));
    if (cfg.capPerOrderMicro) facts.push(fact('单笔上限', amountValue(cfg.capPerOrderMicro, plan.currency, sym)));
    if (kindCapLabel(plan.kind) && cfg.capPerInviterMicro) {
      facts.push(fact(kindCapLabel(plan.kind), amountValue(cfg.capPerInviterMicro, plan.currency, sym)));
    }
    if (plan.kind === 'invite_rebate' && cfg.firstOrderOnly) facts.push(fact('计佣范围', textValue('仅首笔终局订单')));
  } else {
    facts.push(fact('奖励金额', amountValue(cfg.bonusMicro, plan.currency, sym)));
    facts.push(fact('最低订单金额', amountValue(cfg.minOrderMicro, plan.currency, sym)));
    // 邀请首单奖/新人奖励均按"首笔进入终局的合格订单"发放；bonus_slot 唯一键兜底只发一次
    facts.push(fact('计佣范围', textValue('首个终局订单')));
  }
  facts.push(fact('成熟期', { type: 'days', value: String(cfg.vestingDays) }));
  facts.push(...scheduleFacts(cfg));
  facts.push(fact('最低结算额', amountValue(cfg.minClaimMicro, plan.currency, sym)));
  if (plan.currency === 'USDT' && plan.payoutToken) {
    const tokenLabel = plan.tokenSymbol ? `${plan.tokenSymbol} ` : '';
    facts.push(fact('出金资产', textValue(clipLabel(`${tokenLabel}${plan.payoutToken}`, 80))));
  }
  const sections = [{ title: '规则', elements: [{ type: 'facts', rows: facts }] }];
  if (cfg.notice) sections.push({ title: '说明', elements: [{ type: 'notice', text: String(cfg.notice) }] });
  return sections;
}

function kindCapLabel(kind) {
  if (kind === 'order_cashback') return '买家累计上限';
  if (kind === 'invite_rebate') return '邀请人累计上限';
  return '';
}

export async function rootView() {
  const plans = await loadPlans();
  const views = plans.map((p) => {
    const latest = p.latest;
    const status = latest
      ? planStatusOf({ latestStatus: latest.status, budget: p.budget, config: latest.config, now: TZ_NOW() })
      : { label: '配置中', tone: 'neutral', code: 'pending' };
    return {
      id: p.id,
      title: latest?.config?.title || KIND_LABEL[p.kind],
      status: { label: status.label, tone: status.tone },
      sections: planSections(p),
    };
  });
  const hasInvite = plans.some((p) => isInviteKind(p.kind) && p.latest && p.latest.status !== 'ended');
  const capabilities = hasInvite ? ['me', 'invite', 'records', 'actions'] : ['me', 'records', 'actions'];
  return { schema: 1, capabilities, sections: [], plans: views };
}

function recordsDecl(kind, title, filters = []) {
  return { kind, title, filters };
}

function entriesRecordsDecl(planId) {
  return recordsDecl(`entries_${planId}`, '明细', [
    {
      key: 'state',
      label: '状态',
      type: 'select',
      options: [
        { label: '待成熟', value: 'vesting' },
        { label: '可结算', value: 'claimable' },
        { label: '结算中', value: 'requested' },
        { label: '已到账', value: 'paid' },
        { label: '已作废', value: 'voided' },
      ],
    },
  ]);
}
function payoutsRecordsDecl(planId) {
  return recordsDecl(`payouts_${planId}`, '结算记录', [
    {
      key: 'status',
      label: '状态',
      type: 'select',
      options: [
        { label: '待结算', value: 'requested' },
        { label: '已到账', value: 'paid' },
        { label: '已取消', value: 'cancelled' },
      ],
    },
  ]);
}

function claimAction(planId, plan, claimable, sym) {
  const cfg = plan.latest.config;
  const minClaim = BigInt(cfg.minClaimMicro || '0');
  if (claimable < minClaim || claimable <= 0n) return null;
  return {
    id: `claim.${planId}`,
    label: '结算',
    confirm: {
      danger: false,
      facts: [
        fact('结算金额', amountValue(claimable, plan.currency, sym)),
        fact('最低结算额', amountValue(cfg.minClaimMicro, plan.currency, sym)),
      ],
    },
    successMessage: '结算单已生成，等待节点付款',
  };
}

export async function meView(user) {
  const addr = String(user).toLowerCase();
  const [plans, settings, data] = await Promise.all([loadPlans(), getSettings(), participationData(addr)]);
  const hasInvite = plans.some((p) => isInviteKind(p.kind) && p.latest && p.latest.status !== 'ended');
  const capabilities = hasInvite ? ['me', 'invite', 'records', 'actions'] : ['me', 'records', 'actions'];

  const claimGroups = await claimableGroups(addr);
  const claimBy = new Map(claimGroups.map((g) => [`${g.plan_id}:${g.currency}`, BigInt(g.total)]));

  const inviteCodes = [];
  if (hasInvite) {
    const code = await activeCodeOf(addr);
    if (code) inviteCodes.push({ code: String(code.code), label: '默认邀请' });
  }
  const actions = [];
  if (hasInvite && inviteCodes.length === 0) {
    actions.push({ id: 'invite.code.create', label: '生成邀请链接', fields: [] });
  }

  const participations = [];
  for (const plan of plans) {
    const cfg = plan.latest?.config;
    if (!cfg) continue;
    const stat = data.entries.find((e) => String(e.plan_id) === plan.id && String(e.currency) === plan.currency);
    const isInvitee = !!data.binding && isInviteKind(plan.kind);
    const isInviter = isInviteKind(plan.kind) && data.inviteeCount > 0;
    if (!stat && !isInvitee && !isInviter) continue;
    const sym = planSymbol(plan);
    const facts = [];
    if (stat) {
      facts.push(fact('待成熟', amountValue(stat.vesting, plan.currency, sym)));
      facts.push(fact('可结算', amountValue(stat.claimable, plan.currency, sym)));
      facts.push(fact('结算中', amountValue(stat.requested, plan.currency, sym)));
      facts.push(fact('已到账', amountValue(stat.paid, plan.currency, sym)));
      if (BigInt(stat.voided) > 0n) facts.push(fact('已作废', amountValue(stat.voided, plan.currency, sym)));
    }
    if (isInviter) facts.push(fact('我邀请的人', { type: 'count', value: String(data.inviteeCount) }));
    if (isInvitee) facts.push(fact('邀请人', { type: 'address', value: String(data.binding.inviter) }));
    if (data.binding && String(data.binding.state) === 'frozen') {
      facts.push(fact('绑定状态', { type: 'status', label: '已冻结', tone: 'warning' }));
    }
    facts.push(fact('成熟期', { type: 'days', value: String(cfg.vestingDays) }));
    const sections = [{ title: '我的奖励', elements: [{ type: 'facts', rows: facts }] }];
    const viewActions = [];
    const claimable = claimBy.get(`${plan.id}:${plan.currency}`) || 0n;
    const claim = claimAction(plan.id, plan, claimable, sym);
    if (claim) viewActions.push(claim);
    participations.push({
      id: `view_${plan.id}`,
      planId: plan.id,
      title: cfg.title || KIND_LABEL[plan.kind],
      status: (() => {
        const s = planStatusOf({ latestStatus: plan.latest.status, budget: plan.budget, config: cfg, now: TZ_NOW() });
        return { label: s.label, tone: s.tone };
      })(),
      sections,
      actions: viewActions,
      records: [entriesRecordsDecl(plan.id), payoutsRecordsDecl(plan.id)],
    });
  }

  return {
    schema: 1,
    capabilities,
    sections: [],
    inviteCodes,
    actions,
    participations,
    offers: [],
    // 内部字段（不进入协议响应，路由层剥掉）：给 /invite/preview 判断自助改绑用
    _settings: settings,
  };
}

/** 去掉内部字段后的 /me 响应 */
export function stripInternal(me) {
  const { _settings, ...rest } = me;
  return rest;
}

function userRecordPlanId(kind) {
  const m = /^entries_(.+)$/.exec(kind);
  if (m) return { type: 'entries', planId: m[1] };
  const p = /^payouts_(.+)$/.exec(kind);
  if (p) return { type: 'payouts', planId: p[1] };
  return null;
}

function codeValue(code) {
  return { type: 'text', value: String(code) };
}
function statusValue(label, tone) {
  return { type: 'status', label, tone };
}
function dateValue(d) {
  return { type: 'date', value: new Date(d).toISOString() };
}
function addrValue(a) {
  return { type: 'address', value: String(a) };
}
function countValue(n) {
  return { type: 'count', value: String(n) };
}

function recordsPage({ columns, rows, nextCursor }) {
  return { schema: 1, columns, rows, nextCursor: nextCursor || null };
}

export async function userRecordsView({ user, kind, query }) {
  const addr = String(user).toLowerCase();
  const parsed = userRecordPlanId(kind);
  if (!parsed) throw Object.assign(new Error('未知记录类型'), { statusCode: 404, userMessage: '未知记录类型' });
  const plan = (await loadPlans()).find((p) => p.id === parsed.planId);
  if (!plan) throw Object.assign(new Error('计划不存在'), { statusCode: 404, userMessage: '计划不存在' });
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
  if (parsed.type === 'entries') {
    const { rows, nextCursor } = await listEntries({
      beneficiary: addr,
      planId: plan.id,
      state: String(query.state || ''),
      cursor: query.cursor,
      limit,
    });
    const sym = planSymbol(plan);
    return recordsPage({
      columns: [{ label: '时间' }, { label: '订单' }, { label: '金额', align: 'end' }, { label: '状态' }],
      rows: rows.map((r) => [
        dateValue(r.created_at),
        textValue(r.order_no ? `${r.order_no}` : `#${r.order_id}`),
        amountValue(r.amount_micro, r.currency, sym),
        statusValue(ENTRY_STATE_LABEL[String(r.entry_state)] || '未识别', ENTRY_STATE_TONE[String(r.entry_state)] || 'neutral'),
      ]),
      nextCursor,
    });
  }
  const { rows, nextCursor } = await listPayouts({
    beneficiary: addr,
    planId: plan.id,
    status: String(query.status || ''),
    cursor: query.cursor,
    limit,
  });
  const sym = planSymbol(plan);
  return recordsPage({
    columns: [{ label: '申请时间' }, { label: '金额', align: 'end' }, { label: '状态' }, { label: '交易哈希' }],
    rows: rows.map((r) => [
      dateValue(r.requested_at),
      amountValue(r.amount_micro, r.currency, sym),
      statusValue(PAYOUT_STATE_LABEL[String(r.status)] || '未识别', PAYOUT_STATE_TONE[String(r.status)] || 'neutral'),
      r.tx_hash ? { type: 'hash', value: String(r.tx_hash) } : textValue('—'),
    ]),
    nextCursor,
  });
}

const ENTRY_STATE_LABEL = Object.freeze({
  vesting: '待成熟',
  claimable: '可结算',
  requested: '结算中',
  paid: '已到账',
  voided: '已作废',
});
const ENTRY_STATE_TONE = Object.freeze({ vesting: 'info', claimable: 'success', requested: 'warning', paid: 'success', voided: 'neutral' });
const PAYOUT_STATE_LABEL = Object.freeze({ requested: '待结算', paid: '已到账', cancelled: '已取消' });
const PAYOUT_STATE_TONE = Object.freeze({ requested: 'warning', paid: 'success', cancelled: 'neutral' });

// ── 管理面 ────────────────────────────────────────────────────────────────

async function usdtPayoutToken() {
  try {
    const tokens = await listPaymentTokenConfigs();
    return tokens.find((t) => Number(t.decimals) === 6) || null;
  } catch {
    return null;
  }
}

function planOptions(plans) {
  return plans.map((p) => ({
    label: clipLabel(`${clipLabel(p.latest?.config?.title || KIND_LABEL[p.kind], 44)}（${p.id}）`),
    value: p.id,
  }));
}

function statusOptions() {
  return [
    { label: '进行中', value: 'active' },
    { label: '已暂停', value: 'paused' },
    { label: '已结束', value: 'ended' },
  ];
}

/** 计划创建动作的字段（currency 决定出金资产；USDT 只有在节点配置了 6 位 payment token 时开放） */
async function planCreateFields(kind, token) {
  const currencyOptions = [{ label: 'BTY', value: 'BTY' }];
  if (token) currencyOptions.push({ label: token.symbol || 'USDT', value: 'USDT' });
  // 创建表单的币种由下拉决定，金额单位未定：统一显示"USDT/BTY"，不能把 BTY 计划标成 USDT
  return createFields(kind, { currency: 'USDT/BTY', currencyOptions });
}

export async function adminView({ isHost }) {
  const [plans, settings, counts, pending, token] = await Promise.all([
    loadPlans(),
    getSettings(),
    countsForAdmin(),
    pendingPayouts(50),
    usdtPayoutToken(),
  ]);
  const task = incentiveReconcileStatus();
  const facts = [
    fact('计划数', countValue(plans.length)),
    fact('待结算单', countValue(counts.pendingPayouts)),
    fact('最近对账', task.lastRunAt ? dateValue(task.lastRunAt) : textValue('—')),
    fact('对账状态', statusValue(task.lastError ? '异常' : task.running ? '运行中' : '正常', task.lastError ? 'danger' : task.running ? 'info' : 'success')),
    fact('允许管理台改绑', { type: 'bool', value: !!settings.allowRebind }),
    fact('允许自助改绑', { type: 'bool', value: !!settings.allowSelfRebind }),
  ];
  if (task.lastError) facts.push(fact('对账错误', textValue(cleanText(task.lastError).slice(0, 300))));
  const sections = [{ title: '概览', elements: [{ type: 'facts', rows: facts }] }];

  const actions = [];
  if (isHost) {
    actions.push({
      id: 'settings.save',
      label: '保存设置',
      fields: [
        { key: 'allow_rebind', label: '允许管理台改绑', type: 'bool', default: !!settings.allowRebind },
        { key: 'allow_self_rebind', label: '允许自助改绑', type: 'bool', default: !!settings.allowSelfRebind },
      ],
      confirm: {
        danger: false,
        facts: [fact('影响范围', textValue('只影响之后的行为；已有绑定/邀请码/奖励不变'))],
      },
      successMessage: '设置已保存',
    });
    if (plans.length < MAX_PLANS) {
      for (const kind of PLAN_KINDS) {
        actions.push({
          id: `plan.create.${kind}`,
          label: `新建${KIND_LABEL[kind]}`,
          fields: await planCreateFields(kind, token),
          confirm: { danger: false, facts: [fact('生效范围', textValue('保存后立即生效；只影响之后创建的订单'))] },
          successMessage: '计划已创建',
        });
      }
    }
    for (const plan of plans) {
      actions.push({
        id: `plan.edit.${plan.id}`,
        label: clipLabel(`编辑${plan.latest?.config?.title || KIND_LABEL[plan.kind]}`),
        fields: termsFields(plan.kind, plan.latest.config, planSymbol(plan)),
        confirm: { danger: false, facts: [fact('生效范围', textValue('新版本只影响之后创建的订单；已有订单按创建时版本结算'))] },
        successMessage: '已保存新版本',
      });
      actions.push({
        id: `plan.schedule.${plan.id}`,
        label: clipLabel(`排期与结算·${plan.latest?.config?.title || KIND_LABEL[plan.kind]}`),
        fields: metaFields(plan.latest.config, planSymbol(plan)),
        confirm: { danger: false, facts: [fact('生效范围', textValue('只影响之后创建的订单'))] },
        successMessage: '已保存新版本',
      });
    }
    if (plans.length) {
      actions.push({
        id: 'plan.status',
        label: '调整计划状态',
        fields: [
          { key: 'planId', label: '计划', type: 'select', required: true, options: planOptions(plans) },
          { key: 'status', label: '状态', type: 'select', required: true, options: statusOptions(), default: 'paused' },
        ],
        confirm: { danger: true, facts: [fact('影响范围', textValue('暂停/结束后不再对新订单计佣；已创建订单仍按原版本结算'))] },
        successMessage: '计划状态已更新',
      });
      actions.push({
        id: 'plan.budget',
        label: '调整预算',
        // 计划可能是 BTY 或 USDT（均 6 位小数）：金额字段的符号只能是"按计划币种"，不能写死 USDT
        fields: [
          { key: 'planId', label: '计划', type: 'select', required: true, options: planOptions(plans) },
          { key: 'amount', label: '新的预算总额（按计划币种）', type: 'amount', required: true, decimals: 6, symbol: 'USDT/BTY' },
        ],
        confirm: { danger: false, facts: [fact('限制', textValue('新预算不能低于已使用金额'))] },
        successMessage: '预算已更新',
      });
    }
    if (settings.allowRebind) {
      actions.push({
        id: 'binding.rebind',
        label: '改绑邀请人',
        tone: 'danger',
        fields: [
          { key: 'invitee', label: '被邀请人', type: 'address', required: true },
          { key: 'inviter', label: '新邀请人', type: 'address', required: true },
          { key: 'reason', label: '原因', type: 'textarea', required: true, maxLength: 200 },
        ],
        confirm: {
          danger: true,
          facts: [fact('影响范围', textValue('只影响之后创建的订单；已有订单归因与已产生奖励不变'))],
        },
        successMessage: '已改绑',
      });
    }
    if (plans.some((p) => isInviteKind(p.kind))) {
      actions.push({
        id: 'binding.freeze',
        label: '冻结绑定',
        tone: 'danger',
        fields: [
          { key: 'invitee', label: '被邀请人', type: 'address', required: true },
          { key: 'reason', label: '原因', type: 'textarea', required: true, maxLength: 200 },
        ],
        confirm: { danger: true, facts: [fact('影响范围', textValue('停止未来计佣；冻结期间成熟的订单不补发'))] },
        successMessage: '绑定已冻结',
      });
      actions.push({
        id: 'binding.unfreeze',
        label: '解冻绑定',
        fields: [{ key: 'invitee', label: '被邀请人', type: 'address', required: true }],
        confirm: { danger: false, facts: [fact('影响范围', textValue('恢复未来计佣；冻结期间已跳过的订单不补'))] },
        successMessage: '绑定已解冻',
      });
      actions.push({
        id: 'binding.void_unclaimed',
        label: '作废未结算奖励',
        tone: 'danger',
        fields: [
          { key: 'invitee', label: '被邀请人', type: 'address', required: true },
          { key: 'reason', label: '原因', type: 'textarea', required: true, maxLength: 200 },
        ],
        confirm: { danger: true, facts: [fact('影响范围', textValue('作废该被邀请人所有未进入结算单的奖励，并释放预算；已到账不受影响'))] },
        successMessage: '已作废未结算奖励',
      });
      if (plans.some((p) => isInviteKind(p.kind) && p.latest?.status !== 'ended')) {
        actions.push({
          id: 'code.rotate',
          label: '轮换邀请码',
          tone: 'danger',
          fields: [
            { key: 'inviter', label: '邀请人', type: 'address', required: true },
            { key: 'reason', label: '原因', type: 'textarea', required: true, maxLength: 200 },
          ],
          confirm: { danger: true, facts: [fact('影响范围', textValue('旧邀请码立即失效；已建立的绑定不受影响'))] },
          successMessage: '邀请码已轮换',
        });
      }
    }
    if (pending.length) {
      actions.push({
        id: 'payout.confirm',
        label: '确认结算',
        fields: [
          {
            key: 'payoutId',
            label: '结算单',
            type: 'select',
            required: true,
            options: pending.map((p) => ({
              label: clipLabel(`#${p.id} ${microToDecimal(p.amount_micro)} ${p.currency} → ${p.beneficiary.slice(0, 10)}…`),
              value: String(p.id),
            })),
          },
          { key: 'txHash', label: '交易哈希', type: 'text', required: true, maxLength: 66 },
        ],
        confirm: { danger: false, facts: [fact('核验条件', textValue('必须由节点 operator 钱包转入收款地址、金额与币种完全匹配'))] },
        successMessage: '结算已确认',
      });
      actions.push({
        id: 'payout.cancel',
        label: '取消结算单',
        tone: 'danger',
        fields: [
          {
            key: 'payoutId',
            label: '结算单',
            type: 'select',
            required: true,
            options: pending.map((p) => ({
              label: clipLabel(`#${p.id} ${microToDecimal(p.amount_micro)} ${p.currency}`),
              value: String(p.id),
            })),
          },
          { key: 'reason', label: '原因', type: 'textarea', required: true, maxLength: 200 },
        ],
        confirm: {
          danger: true,
          facts: [
            fact('影响范围', textValue('释放条目回可结算状态；用户可再次发起结算')),
            fact('取消前确认', textValue('请确认 operator 尚未向收款地址转出这笔款项；已转出但未确认就取消会造成重复付款风险')),
          ],
        },
        successMessage: '结算单已取消',
      });
    }
    actions.push({
      id: 'reconcile.run',
      label: '立即对账',
      fields: [],
      confirm: { danger: false, facts: [fact('说明', textValue('只按既定规则补记成熟订单的奖励；不会改已入账条目'))] },
      successMessage: '对账已执行',
    });
  }

  // 没有计划时不能声明空 options 的 select（协议要求 select 至少一个选项）
  const planFilter = plans.length
    ? [{ key: 'plan', label: '计划', type: 'select', options: planOptions(plans) }]
    : [];
  const records = [
    recordsDecl('plans', '计划', []),
    recordsDecl('ledger', '奖励流水', [
      ...planFilter,
      {
        key: 'state',
        label: '状态',
        type: 'select',
        options: [
          { label: '待成熟', value: 'vesting' },
          { label: '可结算', value: 'claimable' },
          { label: '结算中', value: 'requested' },
          { label: '已到账', value: 'paid' },
          { label: '已作废', value: 'voided' },
        ],
      },
    ]),
    recordsDecl('payouts', '结算单', [
      ...planFilter,
      {
        key: 'status',
        label: '状态',
        type: 'select',
        options: [
          { label: '待结算', value: 'requested' },
          { label: '已到账', value: 'paid' },
          { label: '已取消', value: 'cancelled' },
        ],
      },
    ]),
    recordsDecl('bindings', '绑定关系', [
      { key: 'invitee', label: '被邀请人', type: 'address' },
      { key: 'inviter', label: '邀请人', type: 'address' },
      { key: 'state', label: '状态', type: 'select', options: [{ label: '正常', value: 'active' }, { label: '已冻结', value: 'frozen' }] },
    ]),
    recordsDecl('binding_history', '改绑历史', [
      { key: 'invitee', label: '被邀请人', type: 'address' },
      {
        key: 'source',
        label: '来源',
        type: 'select',
        options: [
          { label: '接受邀请', value: 'accept' },
          { label: '自助改绑', value: 'self_rebind' },
          { label: '管理台改绑', value: 'admin_rebind' },
        ],
      },
    ]),
    recordsDecl('codes', '邀请码', [
      { key: 'state', label: '状态', type: 'select', options: [{ label: '活跃', value: 'active' }, { label: '已撤销', value: 'revoked' }] },
      { key: 'inviter', label: '邀请人', type: 'address' },
    ]),
    recordsDecl('events', '管理审计', [{ key: 'action', label: '动作', type: 'text' }]),
  ];
  return { schema: 1, sections, actions, records };
}

export async function adminRecordsView({ kind, query }) {
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
  const plans = await loadPlans();
  const planTitle = new Map(plans.map((p) => [p.id, p.latest?.config?.title || KIND_LABEL[p.kind]]));
  const planSym = new Map(plans.map((p) => [p.id, planSymbol(p)]));
  if (kind === 'plans') {
    const rows = plans.map((p) => {
      const status = p.latest ? planStatusOf({ latestStatus: p.latest.status, budget: p.budget, config: p.latest.config, now: TZ_NOW() }) : null;
      return [
        textValue(p.id),
        textValue(KIND_LABEL[p.kind]),
        textValue(planSymbol(p)),
        status ? statusValue(status.label, status.tone) : textValue('—'),
        amountValue(p.budget?.used_micro || '0', p.currency, planSymbol(p)),
        amountValue(p.budget?.total_micro || '0', p.currency, planSymbol(p)),
      ];
    });
    return recordsPage({
      columns: [{ label: '编号' }, { label: '类型' }, { label: '币种' }, { label: '状态' }, { label: '已用', align: 'end' }, { label: '预算', align: 'end' }],
      rows,
      nextCursor: null,
    });
  }
  if (kind === 'ledger') {
    const { rows, nextCursor } = await listEntries({
      planId: String(query.plan || '') || null,
      state: String(query.state || ''),
      cursor: query.cursor,
      limit,
    });
    return recordsPage({
      columns: [{ label: '时间' }, { label: '计划' }, { label: '订单' }, { label: '受益人', align: 'start' }, { label: '金额', align: 'end' }, { label: '状态' }],
      rows: rows.map((r) => [
        dateValue(r.created_at),
        textValue(planTitle.get(String(r.plan_id)) || String(r.plan_id)),
        textValue(r.order_no || `#${r.order_id}`),
        addrValue(r.beneficiary),
        amountValue(r.amount_micro, r.currency, planSym.get(String(r.plan_id)) || r.currency),
        statusValue(ENTRY_STATE_LABEL[String(r.entry_state)] || '未识别', ENTRY_STATE_TONE[String(r.entry_state)] || 'neutral'),
      ]),
      nextCursor,
    });
  }
  if (kind === 'payouts') {
    const { rows, nextCursor } = await listPayouts({
      planId: String(query.plan || '') || null,
      status: String(query.status || ''),
      cursor: query.cursor,
      limit,
    });
    return recordsPage({
      columns: [{ label: '申请时间' }, { label: '计划' }, { label: '收款地址' }, { label: '金额', align: 'end' }, { label: '状态' }, { label: '交易哈希' }],
      rows: rows.map((r) => [
        dateValue(r.requested_at),
        textValue(planTitle.get(String(r.plan_id)) || String(r.plan_id)),
        addrValue(r.beneficiary),
        amountValue(r.amount_micro, r.currency, planSym.get(String(r.plan_id)) || r.currency),
        statusValue(PAYOUT_STATE_LABEL[String(r.status)] || '未识别', PAYOUT_STATE_TONE[String(r.status)] || 'neutral'),
        r.tx_hash ? { type: 'hash', value: String(r.tx_hash) } : textValue('—'),
      ]),
      nextCursor,
    });
  }
  if (kind === 'bindings') {
    const { rows, nextCursor } = await listBindings({
      invitee: String(query.invitee || ''),
      inviter: String(query.inviter || ''),
      state: String(query.state || ''),
      cursor: query.cursor,
      limit,
    });
    return recordsPage({
      columns: [{ label: '被邀请人' }, { label: '邀请人' }, { label: '状态' }, { label: '绑定时间' }, { label: '更新时间' }],
      rows: rows.map((r) => [
        addrValue(r.invitee),
        addrValue(r.inviter),
        statusValue(r.state === 'frozen' ? '已冻结' : '正常', r.state === 'frozen' ? 'warning' : 'success'),
        dateValue(r.bound_at),
        dateValue(r.updated_at),
      ]),
      nextCursor,
    });
  }
  if (kind === 'binding_history') {
    const { rows, nextCursor } = await listBindingHistory({
      invitee: String(query.invitee || ''),
      source: String(query.source || ''),
      cursor: query.cursor,
      limit,
    });
    const sourceLabel = { accept: '接受邀请', self_rebind: '自助改绑', admin_rebind: '管理台改绑' };
    return recordsPage({
      columns: [{ label: '时间' }, { label: '被邀请人' }, { label: '原邀请人' }, { label: '新邀请人' }, { label: '来源' }, { label: '原因' }],
      rows: rows.map((r) => [
        dateValue(r.created_at),
        addrValue(r.invitee),
        r.old_inviter ? addrValue(r.old_inviter) : textValue('—'),
        addrValue(r.new_inviter),
        textValue(sourceLabel[String(r.source)] || String(r.source)),
        textValue(cleanText(r.reason || '—').slice(0, 200) || '—'),
      ]),
      nextCursor,
    });
  }
  if (kind === 'codes') {
    const { rows, nextCursor } = await listCodes({
      state: String(query.state || ''),
      inviter: String(query.inviter || ''),
      cursor: query.cursor,
      limit,
    });
    return recordsPage({
      columns: [{ label: '邀请码' }, { label: '邀请人' }, { label: '状态' }, { label: '创建时间' }, { label: '撤销时间' }],
      rows: rows.map((r) => [
        codeValue(r.code),
        addrValue(r.inviter),
        statusValue(r.state === 'revoked' ? '已撤销' : '活跃', r.state === 'revoked' ? 'neutral' : 'success'),
        dateValue(r.created_at),
        r.revoked_at ? dateValue(r.revoked_at) : textValue('—'),
      ]),
      nextCursor,
    });
  }
  if (kind === 'events') {
    const { rows, nextCursor } = await listIncentiveAudit({
      action: String(query.action || ''),
      cursor: query.cursor,
      limit,
    });
    return recordsPage({
      columns: [{ label: '时间' }, { label: '操作者' }, { label: '身份' }, { label: '动作' }, { label: '对象' }, { label: '详情' }],
      rows: rows.map((r) => [
        dateValue(r.at),
        addrValue(r.actor),
        textValue(r.actor_role === 'host' ? '节点主' : r.actor_role === 'staff' ? '节点员工' : String(r.actor_role)),
        textValue(r.action),
        textValue(r.target_type ? `${r.target_type}:${r.target_id || ''}` : '—'),
        // 审计 detail 是自由 JSON，协议 text 值上限 500：展示前截断（原文仍在 audit_logs）
        textValue(String(typeof r.detail === 'string' ? r.detail : JSON.stringify(r.detail || {})).slice(0, 500)),
      ]),
      nextCursor,
    });
  }
  throw Object.assign(new Error('未知管理记录类型'), { statusCode: 404, userMessage: '未知管理记录类型' });
}

/** 邀请码预览视图：acceptable 决策由调用方给 */
export function previewView({ inviter, planTitles, acceptable, reason, message, selfRebindAllowed, boundInviter = null }) {
  const facts = [];
  // 无效邀请码没有邀请人：不能拿零地址冒充事实
  if (inviter && ADDRESS_RE.test(String(inviter)) && !ZERO_ADDRESS.test(String(inviter))) {
    facts.push(fact('邀请人', { type: 'address', value: String(inviter) }));
  }
  facts.push(
    fact('适用计划', { type: 'text', value: (planTitles.join('、') || '（暂无进行中的邀请计划）').slice(0, 500) }),
    fact('节点范围', { type: 'text', value: '仅在本节点生效' }),
    fact('允许自助改绑', { type: 'bool', value: !!selfRebindAllowed }),
  );
  if (boundInviter) facts.push(fact('当前邀请人', { type: 'address', value: String(boundInviter) }));
  const confirmFacts = [];
  if (acceptable) {
    // 自助改绑：把"当前邀请人 → 新邀请人"的后果放进确认事实，不能只给通用影响范围
    if (boundInviter && inviter && String(boundInviter).toLowerCase() !== String(inviter).toLowerCase()) {
      confirmFacts.push(fact('当前邀请人', { type: 'address', value: String(boundInviter) }));
      confirmFacts.push(fact('新邀请人', { type: 'address', value: String(inviter) }));
    }
    confirmFacts.push(
      fact('影响范围', { type: 'text', value: '接受后，之后创建的订单按本节点规则归因；已有订单与已产生奖励不变' }),
      fact('节点范围', { type: 'text', value: '仅在本节点生效' })
    );
  }
  return {
    schema: 1,
    acceptable,
    ...(reason ? { reason: String(reason) } : {}),
    ...(message ? { message: String(message) } : {}),
    facts,
    confirmFacts,
  };
}

export { loadPlans, getSettings };
