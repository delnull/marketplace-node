/**
 * 参考实现的四种内置计划：配置校验、版本选择、计佣规则（纯函数）。
 *
 * 这一层**只属于本节点实现**，不是平台协议的一部分：协议只要求节点把结果用
 * 展示词汇呈现出来；规则怎么算、哪些计划存在，全由节点内部决定。
 */

import { goodsPriceMicroOfRow, priceCurrencyOfRow, sellerNetPriceMicroOfRow } from '../orderMoney.js';

export const PLAN_KINDS = Object.freeze(['invite_rebate', 'invite_bonus', 'welcome_bonus', 'order_cashback']);
export const INVITE_KINDS = Object.freeze(['invite_rebate', 'invite_bonus', 'welcome_bonus']);

export const KIND_LABEL = Object.freeze({
  invite_rebate: '邀请返佣',
  invite_bonus: '邀请首单奖',
  welcome_bonus: '新人奖励',
  order_cashback: '购物返现',
});

export const MAX_PLANS = 8;
export const MIN_VESTING_DAYS = 7;
export const MAX_VESTING_DAYS = 90;
/** 金额列是 DECIMAL(38,0)：微单位最多 38 位；超出即拒绝而不是落到 DB 报错。 */
const MAX_AMOUNT_DIGITS = 38;
const AMOUNT_RE = /^\d{1,38}$/;
const DECIMAL_RE = /^\d{1,60}(?:\.\d{1,6})?$/;
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/** 十进制字符串（最多 6 位小数）→ 整数微单位字符串；非法返回 null */
export function parseMicroDecimal(v) {
  const s = String(v ?? '').trim();
  if (!DECIMAL_RE.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  const micro = BigInt(whole) * 1_000_000n + BigInt((frac + '000000').slice(0, 6));
  const out = micro.toString();
  return out.length > MAX_AMOUNT_DIGITS ? null : out;
}

/** 整数微单位 → 十进制字符串（去尾零），给管理台编辑字段默认值用 */
export function microToDecimal(micro) {
  const n = BigInt(String(micro ?? '0'));
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const whole = abs / 1_000_000n;
  const frac = String(abs % 1_000_000n).padStart(6, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function fail(message) {
  const e = new Error(message);
  e.userMessage = message;
  throw e;
}

/**
 * 单行/多行文本清洗（**唯一入口**）：去掉协议不允许的控制字符；单行文本把换行/制表折成空格。
 * 为什么在写入时做：`reason`/`title` 等来自 textarea 或 API，若原样落库再作为协议 text 值输出，
 * 前端会拒绝整份响应；让非法字符在入口就不可表达。
 */
export function cleanText(v, { multiline = false } = {}) {
  let s = String(v ?? '').replace(CONTROL_RE, '');
  if (!multiline) s = s.replace(/[\r\n\t]+/g, ' ');
  return s.trim();
}

function text(v, max, label, { allowEmpty = false, multiline = false } = {}) {
  const s = cleanText(v, { multiline });
  if (!allowEmpty && !s) fail(`${label}不能为空`);
  if (s.length > max) fail(`${label}不能超过 ${max} 字`);
  return s;
}

function optDate(v, label) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const s = String(v).trim();
  if (s.length > 40 || !Number.isFinite(Date.parse(s))) fail(`${label}不是合法日期`);
  return new Date(s).toISOString();
}

function enumOf(v, allowed, label) {
  const s = String(v ?? '');
  if (!allowed.includes(s)) fail(`${label}只能是 ${allowed.join(' / ')}`);
  return s;
}

function intIn(v, min, max, label) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) fail(`${label}必须是 ${min}..${max} 的整数`);
  return n;
}

function amountMicro(v, label, { allowZero = false } = {}) {
  const parsed = typeof v === 'string' && AMOUNT_RE.test(v) ? v : parseMicroDecimal(v);
  if (parsed === null) fail(`${label}金额格式非法（最多 6 位小数，且不超过 38 位整数微单位）`);
  const n = BigInt(parsed);
  if (n < 0n || (!allowZero && n === 0n)) fail(`${label}金额必须大于 0`);
  return n.toString();
}

function optAmountMicro(v, label) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  return amountMicro(v, label, { allowZero: true });
}

/** 校验并规范化某个 kind 的版本配置；返回可存入 config JSON 的对象 */
export function normalizeConfig(kind, input) {
  if (!PLAN_KINDS.includes(kind)) fail('未知计划类型');
  if (!isObj(input)) fail('计划配置必须是对象');
  const cfg = {
    title: text(input.title ?? KIND_LABEL[kind], 80, '标题'),
    notice: text(input.notice ?? '', 500, '说明', { allowEmpty: true, multiline: true }),
    vestingDays: intIn(input.vestingDays ?? MIN_VESTING_DAYS, MIN_VESTING_DAYS, MAX_VESTING_DAYS, '成熟期天数'),
    startAt: optDate(input.startAt, '开始时间'),
    endAt: optDate(input.endAt, '结束时间'),
    minClaimMicro: amountMicro(input.minClaimMicro ?? '100000', '最低结算额', { allowZero: true }),
  };
  if (cfg.startAt && cfg.endAt && Date.parse(cfg.endAt) <= Date.parse(cfg.startAt)) fail('结束时间必须晚于开始时间');
  if (kind === 'invite_rebate' || kind === 'order_cashback') {
    cfg.base = enumOf(input.base ?? 'goods', ['goods', 'total'], '计佣基数');
    cfg.rateBps = intIn(input.rateBps, 1, 10000, '返佣比例（bps）');
    cfg.minOrderMicro = amountMicro(input.minOrderMicro ?? '0', '最低订单金额', { allowZero: true });
    cfg.capPerOrderMicro = optAmountMicro(input.capPerOrderMicro, '单笔上限');
    cfg.capPerInviterMicro = optAmountMicro(
      input.capPerInviterMicro,
      kind === 'order_cashback' ? '买家累计上限' : '邀请人累计上限'
    );
    if (kind === 'invite_rebate') cfg.firstOrderOnly = input.firstOrderOnly === true;
  } else {
    cfg.bonusMicro = amountMicro(input.bonusMicro, '奖励金额');
    cfg.minOrderMicro = amountMicro(input.minOrderMicro ?? '0', '最低订单金额', { allowZero: true });
  }
  return cfg;
}

/**
 * 管理端表单字段：按"创建 / 条款 / 排期与结算"三组拆开，保证每个动作的字段数
 * 不超过协议上限（maxFieldsPerAction=10）。节点内部怎么分组由节点定，前端只按声明渲染。
 */
export function createFields(kind, { currency = 'USDT', currencyOptions = [{ label: 'BTY', value: 'BTY' }] } = {}) {
  const amount = (key, label, required = false) => ({
    key,
    label,
    type: 'amount',
    ...(required ? { required: true } : {}),
    decimals: 6,
    symbol: currency,
  });
  const base = [
    { key: 'currency', label: '币种', type: 'select', required: true, options: currencyOptions, default: currencyOptions[0].value },
    amount('budgetMicro', '预算总额', true),
    { key: 'title', label: '标题', type: 'text', required: true, maxLength: 80, default: KIND_LABEL[kind] },
  ];
  if (kind === 'invite_rebate' || kind === 'order_cashback') {
    base.push(
      {
        key: 'base',
        label: '计佣基数',
        type: 'select',
        required: true,
        options: [
          { label: '商品金额', value: 'goods' },
          { label: '订单总额', value: 'total' },
        ],
        default: 'goods',
      },
      { key: 'rateBps', label: '比例（bps，100=1%）', type: 'int', required: true, min: '1', max: '10000', default: '500' },
      amount('minOrderMicro', '最低订单金额'),
      amount('capPerOrderMicro', '单笔上限'),
      amount('capPerInviterMicro', kind === 'order_cashback' ? '买家累计上限' : '邀请人累计上限'),
      {
        key: 'vestingDays',
        label: '成熟期（天）',
        type: 'int',
        required: true,
        min: String(MIN_VESTING_DAYS),
        max: String(MAX_VESTING_DAYS),
        default: String(MIN_VESTING_DAYS),
      }
    );
    if (kind === 'invite_rebate') base.push({ key: 'firstOrderOnly', label: '仅首单计佣', type: 'bool', default: false });
  } else {
    base.push(
      amount('bonusMicro', '奖励金额', true),
      amount('minOrderMicro', '最低订单金额'),
      {
        key: 'vestingDays',
        label: '成熟期（天）',
        type: 'int',
        required: true,
        min: String(MIN_VESTING_DAYS),
        max: String(MAX_VESTING_DAYS),
        default: String(MIN_VESTING_DAYS),
      }
    );
  }
  return stripEmptyDefaults(base);
}

/** 条款字段（编辑比例/上限/门槛/成熟期） */
export function termsFields(kind, cfg = {}, currency = 'USDT') {
  const amount = (key, label) => ({
    key,
    label,
    type: 'amount',
    decimals: 6,
    symbol: currency,
    ...(cfg[key] ? { default: microToDecimal(cfg[key]) } : {}),
  });
  if (kind === 'invite_rebate' || kind === 'order_cashback') {
    const out = [
      { key: 'title', label: '标题', type: 'text', required: true, maxLength: 80, default: cfg.title || KIND_LABEL[kind] },
      {
        key: 'base',
        label: '计佣基数',
        type: 'select',
        required: true,
        options: [
          { label: '商品金额', value: 'goods' },
          { label: '订单总额', value: 'total' },
        ],
        default: cfg.base || 'goods',
      },
      { key: 'rateBps', label: '比例（bps，100=1%）', type: 'int', required: true, min: '1', max: '10000', default: String(cfg.rateBps ?? 500) },
      amount('minOrderMicro', '最低订单金额'),
      amount('capPerOrderMicro', '单笔上限'),
      amount('capPerInviterMicro', kind === 'order_cashback' ? '买家累计上限' : '邀请人累计上限'),
      {
        key: 'vestingDays',
        label: '成熟期（天）',
        type: 'int',
        required: true,
        min: String(MIN_VESTING_DAYS),
        max: String(MAX_VESTING_DAYS),
        default: String(cfg.vestingDays ?? MIN_VESTING_DAYS),
      },
    ];
    if (kind === 'invite_rebate') out.push({ key: 'firstOrderOnly', label: '仅首单计佣', type: 'bool', default: !!cfg.firstOrderOnly });
    return stripEmptyDefaults(out);
  }
  return stripEmptyDefaults([
    { key: 'title', label: '标题', type: 'text', required: true, maxLength: 80, default: cfg.title || KIND_LABEL[kind] },
    amount('bonusMicro', '奖励金额'),
    amount('minOrderMicro', '最低订单金额'),
    {
      key: 'vestingDays',
      label: '成熟期（天）',
      type: 'int',
      required: true,
      min: String(MIN_VESTING_DAYS),
      max: String(MAX_VESTING_DAYS),
      default: String(cfg.vestingDays ?? MIN_VESTING_DAYS),
    },
  ]);
}

/** 排期与结算字段（说明/起止/最低结算额） */
export function metaFields(cfg = {}, currency = 'USDT') {
  const day = (v) => (v ? String(v).slice(0, 10) : '');
  return stripEmptyDefaults([
    { key: 'notice', label: '说明', type: 'textarea', maxLength: 500, default: cfg.notice || '' },
    { key: 'startAt', label: '开始时间', type: 'date', default: day(cfg.startAt) },
    { key: 'endAt', label: '结束时间', type: 'date', default: day(cfg.endAt) },
    {
      key: 'minClaimMicro',
      label: '最低结算额',
      type: 'amount',
      decimals: 6,
      symbol: currency,
      default: microToDecimal(cfg.minClaimMicro || '100000'),
    },
  ]);
}

/**
 * 协议里的 `default` 是**类型化字段**：空字符串对 amount/date/int/address/select 不是
 * "没有默认值"，而是非法值。表单里"没有默认值"的形状只能是不带 `default` 键；
 * 这里统一在生成端剥掉，避免节点自己的校验器与前端校验器对同一份数据给出两个结论。
 */
function stripEmptyDefaults(fields) {
  return fields.map((f) => {
    if (f.default !== '') return f;
    const { default: _ignored, ...rest } = f;
    return rest;
  });
}

/** 管理端提交的金额字段是十进制字符串；转成微单位并合并到现有配置（未提交的键保持原值） */
const AMOUNT_KEYS = new Set(['bonusMicro', 'minOrderMicro', 'capPerOrderMicro', 'capPerInviterMicro', 'minClaimMicro']);
export function mergeConfigFields(kind, current, fields) {
  const cfg = { ...(current || {}) };
  const input = fields || {};
  if (input.title !== undefined) cfg.title = String(input.title).trim();
  if (input.notice !== undefined) cfg.notice = String(input.notice ?? '');
  if (input.base !== undefined) cfg.base = String(input.base);
  if (input.rateBps !== undefined) cfg.rateBps = Number(input.rateBps);
  if (input.vestingDays !== undefined) cfg.vestingDays = Number(input.vestingDays);
  if (input.firstOrderOnly !== undefined) cfg.firstOrderOnly = input.firstOrderOnly === true || input.firstOrderOnly === 'true';
  if (input.startAt !== undefined) cfg.startAt = String(input.startAt || '').trim() || null;
  if (input.endAt !== undefined) cfg.endAt = String(input.endAt || '').trim() || null;
  for (const key of AMOUNT_KEYS) {
    if (input[key] === undefined) continue;
    const raw = String(input[key] ?? '').trim();
    if (raw === '') {
      cfg[key] = key === 'minOrderMicro' || key === 'minClaimMicro' ? '0' : null;
      continue;
    }
    const micro = parseMicroDecimal(raw);
    if (micro === null) fail(`${key} 金额格式非法（最多 6 位小数，且不超过 38 位整数微单位）`);
    cfg[key] = micro;
  }
  return normalizeConfig(kind, cfg);
}

/** 按订单创建时刻选择该计划的生效版本（versions 需按 effective_from 升序） */
export function versionAt(versions, createdAt) {
  const at = createdAt instanceof Date ? createdAt.getTime() : Date.parse(createdAt);
  let chosen = null;
  for (const v of versions) {
    const raw = v.effective_from ?? v.effectiveFrom;
    const ef = raw instanceof Date ? raw.getTime() : Date.parse(raw);
    if (Number.isFinite(ef) && ef <= at) chosen = v;
    else if (Number.isFinite(ef)) break;
  }
  return chosen;
}

/**
 * 计算一单在某计划版本下的奖励（纯函数）。
 * @returns null | {entryKind, baseMicro, rateBps, amountMicro, beneficiary, invitee}
 */
export function rewardOf({ kind, plan, config, order, inviter, invitee, proxy = false }) {
  if (!PLAN_KINDS.includes(kind)) return null;
  if (priceCurrencyOfRow(order) !== plan.currency) return null;
  const quoteNet = sellerNetPriceMicroOfRow(order);
  if (quoteNet === null) return null;
  const buyer = String(order.buyer).toLowerCase();
  const seller = String(order.seller).toLowerCase();
  const cfg = config;

  // 首单类：被邀请人/买家必须匹配；自买与代客一律不计
  if (buyer === seller) return null;
  if (proxy) return null;

  const minOrder = BigInt(cfg.minOrderMicro || '0');
  if (quoteNet < minOrder) return null;

  if (kind === 'order_cashback') {
    const base = cfg.base === 'goods' ? minBig(goodsPriceMicroOfRow(order), quoteNet) : quoteNet;
    return rebateAmount({ kind: 'order_cashback', base, cfg, beneficiary: buyer, invitee: buyer });
  }

  if (!inviter) return null;
  const inviterAddr = String(inviter).toLowerCase();
  if (inviterAddr === buyer || inviterAddr === seller) return null;
  if (invitee && String(invitee).toLowerCase() !== buyer) return null;

  if (kind === 'invite_rebate') {
    const base = cfg.base === 'goods' ? minBig(goodsPriceMicroOfRow(order), quoteNet) : quoteNet;
    return rebateAmount({ kind: 'order_rebate', base, cfg, beneficiary: inviterAddr, invitee: buyer });
  }
  if (!quoteNet) return null;
  const amount = BigInt(cfg.bonusMicro);
  return {
    entryKind: kind,
    baseMicro: quoteNet,
    rateBps: null,
    amountMicro: amount.toString(),
    beneficiary: kind === 'welcome_bonus' ? buyer : inviterAddr,
    invitee: buyer,
  };
}

function minBig(a, b) {
  return a < b ? a : b;
}

function rebateAmount({ kind, base, cfg, beneficiary, invitee }) {
  const amount = (base * BigInt(cfg.rateBps)) / 10000n;
  const cap = cfg.capPerOrderMicro ? BigInt(cfg.capPerOrderMicro) : null;
  const capped = cap !== null && amount > cap ? cap : amount;
  if (capped <= 0n) return null;
  return { entryKind: kind, baseMicro: base.toString(), rateBps: cfg.rateBps, amountMicro: capped.toString(), beneficiary, invitee };
}

/** 计划公开状态（由最新版本 + 预算 + 排期派生） */
export function planStatusOf({ latestStatus, budget, config, now = new Date() }) {
  const t = now.getTime();
  if (latestStatus === 'ended') return { label: '已结束', tone: 'neutral', code: 'ended' };
  if (latestStatus === 'paused') return { label: '已暂停', tone: 'warning', code: 'paused' };
  if (budget && BigInt(budget.used_micro) >= BigInt(budget.total_micro)) return { label: '预算已满', tone: 'warning', code: 'exhausted' };
  if (config.startAt && t < Date.parse(config.startAt)) return { label: '未开始', tone: 'info', code: 'scheduled' };
  if (config.endAt && t >= Date.parse(config.endAt)) return { label: '已结束', tone: 'neutral', code: 'ended' };
  return { label: '进行中', tone: 'success', code: 'active' };
}

/** 某订单创建时刻是否落在版本排期内（createdAt 用订单冻结时刻，不用扫描时刻） */
export function inSchedule(config, createdAt) {
  const t = createdAt instanceof Date ? createdAt.getTime() : Date.parse(createdAt);
  if (!Number.isFinite(t)) return false;
  if (config.startAt && t < Date.parse(config.startAt)) return false;
  if (config.endAt && t >= Date.parse(config.endAt)) return false;
  return true;
}
