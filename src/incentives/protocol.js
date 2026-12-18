/**
 * 节点激励协议 v1 —— **服务端校验器与限额的唯一实现**。
 *
 * 契约来源：仓库根 `protocol/fixtures/incentive-v1/`（limits.json + valid/invalid 夹具）。
 * 本文件与前端校验器是跨语言的两份实现，靠同一套共享夹具对拍（夹具位于 protocol/；
 * 该跨端测试按 `.main.test.js` 约定只在完整工程运行，不随节点发布内容提供）。
 *
 * 纪律：
 *  - v1 词表封闭：未知 schema / 能力 / 元素 / 值 / 字段/筛选类型、超限、危险动作缺确认、
 *    select 无 options、重复 action id、records 行列不等 —— 一律判整份数据非法；
 *  - 未知**属性键**忽略（JSON 常规容忍），未知**类型标签**不忽略；
 *  - 校验器只判"形状合法"，不解释业务语义；节点内部怎么算、绑定怎么改全由节点决定；
 *  - 文本一律按纯文本对待（前端负责转义），本文件校验类型/长度/控制字符边界。
 */

/** 协议限额（与 protocol/fixtures/incentive-v1/limits.json 逐字一致；测试对拍） */
export const LIMITS = Object.freeze({
  schema: 1,
  maxPlans: 20,
  maxSectionsPerView: 20,
  maxElementsPerSection: 30,
  maxElementsPerView: 120,
  maxFactsPerElement: 30,
  maxFactsPerView: 500,
  maxTableColumns: 12,
  maxTableRows: 100,
  maxTableRowsPerView: 300,
  maxStepsPerElement: 10,
  maxActionsPerView: 32,
  maxRecordsPerView: 8,
  maxFiltersPerRecords: 6,
  maxFieldsPerAction: 10,
  maxOptionsPerField: 50,
  maxParticipations: 20,
  maxOffers: 20,
  maxInviteCodes: 8,
  maxRecordsResponseRows: 100,
  maxRecordsResponseColumns: 12,
  maxIdLen: 64,
  maxCodeLen: 128,
  maxKindLen: 32,
  maxTitleLen: 80,
  maxLabelLen: 60,
  maxTextLen: 500,
  maxNoticeLen: 500,
  maxMessageLen: 300,
  maxReasonLen: 64,
  maxSuccessMessageLen: 200,
  maxHrefLen: 2048,
  maxAmountDigits: 76,
  maxDecimals: 18,
  maxSymbolLen: 16,
  maxCounterDigits: 15,
  maxCursorLen: 256,
  maxViewTextChars: 65536,
  maxPreviewFacts: 50,
  maxConfirmFacts: 20,
  maxPlaceholderLen: 60,
  maxFieldDefaultLen: 500,
});

export const CAPABILITIES = Object.freeze(['me', 'invite', 'records', 'actions']);
export const TONES = Object.freeze(['neutral', 'info', 'success', 'warning', 'danger']);
export const FIELD_TYPES = Object.freeze(['text', 'textarea', 'int', 'amount', 'address', 'bool', 'date', 'select']);
export const FILTER_TYPES = Object.freeze(['text', 'address', 'date', 'select']);
export const VALUE_TYPES = Object.freeze(['text', 'amount', 'percent', 'count', 'days', 'date', 'address', 'hash', 'bool', 'status']);
export const ELEMENT_TYPES = Object.freeze(['facts', 'notice', 'progress', 'table', 'records', 'steps', 'link']);
/** id 允许点号：夹具里的动作 id 形如 `invite.code.create` / `claim.plan` */
const ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const FIELD_KEY_RE = /^[A-Za-z0-9._-]{1,64}$/;
const KIND_RE = /^[A-Za-z0-9._-]{1,32}$/;
const CODE_RE = /^[A-Za-z0-9_-]{1,128}$/;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const INTEGER_RE = /^-?\d+$/;
const DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const ISO_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2}))?$/;
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export class ProtocolError extends Error {
  constructor(path, message) {
    super(`${path}: ${message}`);
    this.name = 'ProtocolError';
    this.path = path;
  }
}

function bad(path, message) {
  throw new ProtocolError(path, message);
}
function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function isNonNegInt(v) {
  return Number.isInteger(v) && v >= 0;
}
/**
 * 协议字符串统一规则（与前端 `asString` 同一判据）：类型/长度/必填/控制字符；
 * 非多行文本拒绝换行与制表符。`empty:true` 只用于协议显式允许空串的字段（说明/成功提示等）。
 */
function str(path, v, max, { empty = false, multiline = false } = {}) {
  if (typeof v !== 'string') bad(path, '必须是字符串');
  if (v.length > max) bad(path, `长度超过 ${max}`);
  if (CONTROL_RE.test(v)) bad(path, '含非法控制字符');
  if (!multiline && /[\n\r\t]/.test(v)) bad(path, '不得包含换行或制表符');
  if (!empty && v.trim() === '') bad(path, '不能为空');
  return v;
}
function oneOf(path, v, list) {
  if (!list.includes(v)) bad(path, `必须是 ${list.join('/')} 之一`);
  return v;
}
function intStr(path, v, maxDigits, { negative = false } = {}) {
  if (typeof v !== 'string') bad(path, '必须是十进制整数字符串');
  const re = negative ? /^-?\d+$/ : /^\d+$/;
  if (!re.test(v)) bad(path, '必须是十进制整数字符串');
  if (v.replace('-', '').length > maxDigits) bad(path, `整数位数超过 ${maxDigits}`);
  return v;
}
function isIsoDate(v) {
  if (typeof v !== 'string' || v.length > 40) return false;
  const m = ISO_DATE_RE.exec(v);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dayCheck = new Date(Date.UTC(year, month - 1, day));
  if (dayCheck.getUTCFullYear() !== year || dayCheck.getUTCMonth() !== month - 1 || dayCheck.getUTCDate() !== day) {
    return false;
  }
  if (m[4] !== undefined && (Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6]) > 59)) return false;
  return Number.isFinite(Date.parse(v));
}
function dateStr(path, v) {
  if (!isIsoDate(v)) bad(path, '必须是 ISO-8601 时刻');
  return v;
}
function addressStr(path, v) {
  if (typeof v !== 'string' || !ADDRESS_RE.test(v)) bad(path, '必须是 0x+40 位十六进制地址');
  return v;
}
function hashStr(path, v) {
  if (typeof v !== 'string' || !HASH_RE.test(v)) bad(path, '必须是 0x+64 位十六进制哈希');
  return v;
}
function arr(path, v, max, { min = 0 } = {}) {
  if (!Array.isArray(v)) bad(path, '必须是数组');
  if (v.length < min) bad(path, `至少 ${min} 项`);
  if (v.length > max) bad(path, `超过上限 ${max}`);
  return v;
}

function tone(path, v) {
  return oneOf(path, v, TONES);
}

function statusValue(path, v, ctx) {
  if (!isObj(v)) bad(path, '必须是对象');
  str(`${path}.label`, v.label, LIMITS.maxLabelLen);
  tone(`${path}.tone`, v.tone);
  ctx && (ctx.textChars += String(v.label || '').length);
}

function value(path, v, ctx) {
  if (!isObj(v)) bad(path, '必须是对象');
  const type = oneOf(`${path}.type`, v.type, VALUE_TYPES);
  switch (type) {
    case 'text':
      str(`${path}.value`, v.value, LIMITS.maxTextLen);
      ctx && (ctx.textChars += v.value.length);
      break;
    case 'amount':
      intStr(`${path}.value`, v.value, LIMITS.maxAmountDigits, { negative: true });
      if (!Number.isInteger(v.decimals) || v.decimals < 0 || v.decimals > LIMITS.maxDecimals) {
        bad(`${path}.decimals`, `必须是 0..${LIMITS.maxDecimals} 的整数`);
      }
      str(`${path}.symbol`, v.symbol, LIMITS.maxSymbolLen);
      break;
    case 'percent':
      intStr(`${path}.bps`, v.bps, LIMITS.maxCounterDigits);
      break;
    case 'count':
    case 'days':
      intStr(`${path}.value`, v.value, LIMITS.maxCounterDigits);
      break;
    case 'date':
      dateStr(`${path}.value`, v.value);
      break;
    case 'address':
      addressStr(`${path}.value`, v.value);
      break;
    case 'hash':
      hashStr(`${path}.value`, v.value);
      break;
    case 'bool':
      if (typeof v.value !== 'boolean') bad(`${path}.value`, '必须是布尔值');
      break;
    case 'status':
      str(`${path}.label`, v.label, LIMITS.maxLabelLen);
      tone(`${path}.tone`, v.tone);
      ctx && (ctx.textChars += String(v.label || '').length);
      break;
    default:
      bad(`${path}.type`, '未知值类型');
  }
}

function fact(path, v, ctx) {
  if (!isObj(v)) bad(path, '必须是对象');
  str(`${path}.label`, v.label, LIMITS.maxLabelLen);
  ctx.textChars += v.label.length;
  if (v.tone !== undefined) tone(`${path}.tone`, v.tone);
  value(`${path}.value`, v.value, ctx);
}

function factsRows(path, rows, ctx) {
  arr(path, rows, LIMITS.maxFactsPerElement, { min: 1 });
  rows.forEach((r, i) => fact(`${path}[${i}]`, r, ctx));
  ctx.facts += rows.length;
}

function fieldDef(path, v, { filter = false } = {}) {
  if (!isObj(v)) bad(path, '必须是对象');
  if (typeof v.key !== 'string' || !FIELD_KEY_RE.test(v.key)) bad(`${path}.key`, '非法字段 key');
  if (RESERVED_KEYS.has(v.key)) bad(`${path}.key`, '字段 key 不能使用保留名');
  str(`${path}.label`, v.label, LIMITS.maxLabelLen);
  const types = filter ? FILTER_TYPES : FIELD_TYPES;
  const type = oneOf(`${path}.type`, v.type, types);
  if (v.required !== undefined && typeof v.required !== 'boolean') bad(`${path}.required`, '必须是布尔值');
  if (v.placeholder !== undefined) str(`${path}.placeholder`, v.placeholder, LIMITS.maxPlaceholderLen);
  let options = null;
  if (v.options !== undefined) {
    arr(`${path}.options`, v.options, LIMITS.maxOptionsPerField, { min: 1 });
    const seenValues = new Set();
    options = v.options.map((o, i) => {
      if (!isObj(o)) bad(`${path}.options[${i}]`, '必须是对象');
      str(`${path}.options[${i}].label`, o.label, LIMITS.maxLabelLen);
      if (typeof o.value !== 'string' || o.value.trim() === '' || o.value.length > LIMITS.maxFieldDefaultLen) {
        bad(`${path}.options[${i}].value`, `必须是 1..${LIMITS.maxFieldDefaultLen} 字符字符串`);
      }
      if (CONTROL_RE.test(o.value) || /[\n\r\t]/.test(o.value)) bad(`${path}.options[${i}].value`, '含非法字符');
      if (seenValues.has(o.value)) bad(`${path}.options[${i}].value`, '选项值重复');
      seenValues.add(o.value);
      return o;
    });
  }
  if (type === 'select' && options === null) bad(`${path}.options`, 'select 字段必须提供选项');
  if (v.default !== undefined) {
    if (typeof v.default !== 'string' && typeof v.default !== 'boolean') bad(`${path}.default`, '必须是字符串或布尔值');
    if (typeof v.default === 'string' && v.default.length > LIMITS.maxFieldDefaultLen) bad(`${path}.default`, '默认值过长');
    /*
      默认值是**类型化**的（与前端校验器同一判据）：空字符串对 amount/date/int/address/select
      不是"没有默认值"，而是非法值。生成端应省略 default，而不是塞空串。
    */
    const d = v.default;
    switch (type) {
      case 'bool':
        if (typeof d !== 'boolean') bad(`${path}.default`, 'bool 字段的默认值必须是布尔值');
        break;
      case 'text':
        if (typeof d !== 'string') bad(`${path}.default`, '文本字段的默认值必须是字符串');
        else {
          if (CONTROL_RE.test(d) || /[\n\r\t]/.test(d)) bad(`${path}.default`, '文本字段的默认值含非法换行或控制字符');
        }
        break;
      case 'textarea':
        if (typeof d !== 'string') bad(`${path}.default`, '文本字段的默认值必须是字符串');
        else if (CONTROL_RE.test(d)) bad(`${path}.default`, '文本字段的默认值含非法控制字符');
        break;
      case 'int':
        if (typeof d !== 'string' || !INTEGER_RE.test(d)) bad(`${path}.default`, '整数字段的默认值必须是整数字符串');
        break;
      case 'amount': {
        if (typeof d !== 'string' || !DECIMAL_RE.test(d)) bad(`${path}.default`, '金额字段的默认值必须是十进制字符串');
        const dot = d.indexOf('.');
        const decimals = Number.isInteger(v.decimals) ? v.decimals : LIMITS.maxDecimals;
        if (dot >= 0 && d.length - dot - 1 > decimals) bad(`${path}.default`, `小数位超过 ${decimals}`);
        break;
      }
      case 'address':
        if (typeof d !== 'string' || !ADDRESS_RE.test(d)) bad(`${path}.default`, '地址字段的默认值必须是 0x+40 位十六进制地址');
        break;
      case 'date':
        // 动作里的 date 字段是日期输入（YYYY-MM-DD）；完整时刻会把 UI 的 <input type="date"> 截断
        if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d) || !isIsoDate(d)) {
          bad(`${path}.default`, '日期字段的默认值必须是 YYYY-MM-DD');
        }
        break;
      case 'select': {
        if (typeof d !== 'string' || !(options || []).some((o) => o.value === d)) {
          bad(`${path}.default`, '选项字段的默认值必须在 options 里');
        }
        break;
      }
      default:
        break;
    }
  }
  if (v.maxLength !== undefined) {
    if (!Number.isInteger(v.maxLength) || v.maxLength < 1 || v.maxLength > LIMITS.maxTextLen) bad(`${path}.maxLength`, '非法 maxLength');
  }
  if (type === 'int') {
    if (v.min !== undefined && (typeof v.min !== 'string' || !INTEGER_RE.test(v.min) || v.min.length > LIMITS.maxFieldDefaultLen)) {
      bad(`${path}.min`, '整数字段的 min 必须是整数字符串');
    }
    if (v.max !== undefined && (typeof v.max !== 'string' || !INTEGER_RE.test(v.max) || v.max.length > LIMITS.maxFieldDefaultLen)) {
      bad(`${path}.max`, '整数字段的 max 必须是整数字符串');
    }
  }
  if (type === 'amount') {
    if (!Number.isInteger(v.decimals) || v.decimals < 0 || v.decimals > LIMITS.maxDecimals) bad(`${path}.decimals`, 'amount 字段必须给 decimals(0..18)');
    str(`${path}.symbol`, v.symbol, LIMITS.maxSymbolLen);
    for (const bound of ['min', 'max']) {
      if (v[bound] === undefined) continue;
      const s = v[bound];
      if (typeof s !== 'string' || !DECIMAL_RE.test(s)) bad(`${path}.${bound}`, `金额字段的 ${bound} 必须是十进制字符串`);
      const dot = s.indexOf('.');
      if (dot >= 0 && s.length - dot - 1 > v.decimals) bad(`${path}.${bound}`, `小数位超过 ${v.decimals}`);
    }
  }
  return type;
}

function confirmDef(path, v) {
  if (!isObj(v)) bad(path, '必须是对象');
  if (v.title !== undefined) str(`${path}.title`, v.title, LIMITS.maxTitleLen);
  if (v.danger !== undefined && typeof v.danger !== 'boolean') bad(`${path}.danger`, '必须是布尔值');
  arr(`${path}.facts`, v.facts, LIMITS.maxConfirmFacts, { min: 1 });
  const ctx = newCtx();
  v.facts.forEach((f, i) => fact(`${path}.facts[${i}]`, f, ctx));
}

function actionDef(path, v, seenIds) {
  if (!isObj(v)) bad(path, '必须是对象');
  if (typeof v.id !== 'string' || !ID_RE.test(v.id)) bad(`${path}.id`, '非法动作 id');
  if (seenIds.has(v.id)) bad(`${path}.id`, `动作 id 重复：${v.id}`);
  seenIds.add(v.id);
  str(`${path}.label`, v.label, LIMITS.maxLabelLen);
  if (v.tone !== undefined) oneOf(`${path}.tone`, v.tone, ['default', 'danger']);
  if (v.successMessage !== undefined) str(`${path}.successMessage`, v.successMessage, LIMITS.maxSuccessMessageLen, { empty: true });
  if (v.fields !== undefined) {
    arr(`${path}.fields`, v.fields, LIMITS.maxFieldsPerAction);
    const keys = new Set();
    v.fields.forEach((f, i) => {
      const t = fieldDef(`${path}.fields[${i}]`, f);
      if (keys.has(f.key)) bad(`${path}.fields[${i}].key`, `字段 key 重复：${f.key}`);
      keys.add(f.key);
      void t;
    });
  }
  if (v.tone === 'danger') {
    if (!v.confirm) bad(`${path}.confirm`, 'danger 动作必须有 confirm');
    confirmDef(`${path}.confirm`, v.confirm);
  } else if (v.confirm !== undefined) {
    confirmDef(`${path}.confirm`, v.confirm);
  }
}

function recordsDecl(path, v, seenKinds) {
  if (!isObj(v)) bad(path, '必须是对象');
  if (typeof v.kind !== 'string' || !KIND_RE.test(v.kind)) bad(`${path}.kind`, '非法记录 kind');
  if (seenKinds.has(v.kind)) bad(`${path}.kind`, `记录 kind 重复：${v.kind}`);
  seenKinds.add(v.kind);
  str(`${path}.title`, v.title, LIMITS.maxTitleLen);
  if (v.filters !== undefined) {
    arr(`${path}.filters`, v.filters, LIMITS.maxFiltersPerRecords);
    const keys = new Set();
    v.filters.forEach((f, i) => {
      fieldDef(`${path}.filters[${i}]`, f, { filter: true });
      if (keys.has(f.key)) bad(`${path}.filters[${i}].key`, `筛选 key 重复：${f.key}`);
      keys.add(f.key);
    });
  }
}

function element(path, v, ctx) {
  if (!isObj(v)) bad(path, '必须是对象');
  const type = oneOf(`${path}.type`, v.type, ELEMENT_TYPES);
  switch (type) {
    case 'facts':
      factsRows(`${path}.rows`, v.rows, ctx);
      break;
    case 'notice':
      str(`${path}.text`, v.text, LIMITS.maxNoticeLen, { multiline: true });
      ctx.textChars += v.text.length;
      if (v.tone !== undefined) tone(`${path}.tone`, v.tone);
      break;
    case 'progress': {
      str(`${path}.label`, v.label, LIMITS.maxLabelLen);
      intStr(`${path}.value`, v.value, LIMITS.maxCounterDigits);
      intStr(`${path}.max`, v.max, LIMITS.maxCounterDigits);
      if (v.unit !== undefined) str(`${path}.unit`, v.unit, 16);
      break;
    }
    case 'table': {
      arr(`${path}.columns`, v.columns, LIMITS.maxTableColumns, { min: 1 });
      v.columns.forEach((c, i) => {
        if (!isObj(c)) bad(`${path}.columns[${i}]`, '必须是对象');
        str(`${path}.columns[${i}].label`, c.label, LIMITS.maxLabelLen);
        if (c.align !== undefined) oneOf(`${path}.columns[${i}].align`, c.align, ['start', 'end']);
      });
      arr(`${path}.rows`, v.rows, LIMITS.maxTableRows);
      v.rows.forEach((row, ri) => {
        if (!Array.isArray(row)) bad(`${path}.rows[${ri}]`, '必须是数组');
        if (row.length !== v.columns.length) bad(`${path}.rows[${ri}]`, '列数与 columns 不一致');
        row.forEach((cell, ci) => value(`${path}.rows[${ri}][${ci}]`, cell, ctx));
      });
      ctx.tableRows += v.rows.length;
      break;
    }
    case 'records':
      if (typeof v.kind !== 'string' || !KIND_RE.test(v.kind)) bad(`${path}.kind`, '非法记录 kind');
      str(`${path}.title`, v.title, LIMITS.maxTitleLen);
      break;
    case 'steps': {
      arr(`${path}.items`, v.items, LIMITS.maxStepsPerElement, { min: 1 });
      v.items.forEach((it, i) => {
        if (!isObj(it)) bad(`${path}.items[${i}]`, '必须是对象');
        str(`${path}.items[${i}].label`, it.label, LIMITS.maxLabelLen);
        oneOf(`${path}.items[${i}].state`, it.state, ['done', 'current', 'pending']);
      });
      break;
    }
    case 'link': {
      str(`${path}.label`, v.label, LIMITS.maxLabelLen);
      if (typeof v.href !== 'string' || v.href.length > LIMITS.maxHrefLen) bad(`${path}.href`, `必须是 ≤${LIMITS.maxHrefLen} 字符字符串`);
      let u;
      try {
        u = new URL(v.href);
      } catch {
        bad(`${path}.href`, '不是合法 URL');
      }
      if (u.protocol !== 'https:') bad(`${path}.href`, '只允许 https');
      break;
    }
    default:
      bad(`${path}.type`, '未知元素类型');
  }
}

function newCtx() {
  return { sections: 0, elements: 0, facts: 0, tableRows: 0, textChars: 0 };
}

function section(path, v, ctx) {
  if (!isObj(v)) bad(path, '必须是对象');
  if (v.title !== undefined) str(`${path}.title`, v.title, LIMITS.maxTitleLen);
  arr(`${path}.elements`, v.elements, LIMITS.maxElementsPerSection);
  ctx.sections += 1;
  if (ctx.sections > LIMITS.maxSectionsPerView) bad(path, `区块数超过 ${LIMITS.maxSectionsPerView}`);
  for (let i = 0; i < v.elements.length; i += 1) {
    ctx.elements += 1;
    if (ctx.elements > LIMITS.maxElementsPerView) bad(path, `元素数超过 ${LIMITS.maxElementsPerView}`);
    element(`${path}.elements[${i}]`, v.elements[i], ctx);
  }
}

function sections(path, v) {
  arr(path, v, LIMITS.maxSectionsPerView);
  const ctx = newCtx();
  v.forEach((s, i) => section(`${path}[${i}]`, s, ctx));
  if (ctx.facts > LIMITS.maxFactsPerView) bad(path, `事实行超过 ${LIMITS.maxFactsPerView}`);
  if (ctx.tableRows > LIMITS.maxTableRowsPerView) bad(path, `表格行超过 ${LIMITS.maxTableRowsPerView}`);
  if (ctx.textChars > LIMITS.maxViewTextChars) bad(path, `文本总量超过 ${LIMITS.maxViewTextChars}`);
  return ctx;
}

function recordsKinds(path, v) {
  arr(path, v, LIMITS.maxRecordsPerView);
  const seen = new Set();
  v.forEach((r, i) => recordsDecl(`${path}[${i}]`, r, seen));
}

function programView(path, v) {
  if (!isObj(v)) bad(path, '必须是对象');
  if (typeof v.id !== 'string' || !ID_RE.test(v.id)) bad(`${path}.id`, '非法 id');
  if (v.planId !== undefined && (typeof v.planId !== 'string' || !ID_RE.test(v.planId))) bad(`${path}.planId`, '非法 planId');
  str(`${path}.title`, v.title, LIMITS.maxTitleLen);
  if (v.status !== undefined) statusValue(`${path}.status`, v.status);
  sections(`${path}.sections`, v.sections);
  arr(`${path}.actions`, v.actions, LIMITS.maxActionsPerView);
  const seen = new Set();
  v.actions.forEach((a, i) => actionDef(`${path}.actions[${i}]`, a, seen));
  recordsKinds(`${path}.records`, v.records);
  return { id: v.id };
}

/** 整个响应（所有字符串值）的文本预算：与前端遍历口径一致，防止超长载荷撑爆页面。 */
function assertViewTextBudget(data) {
  let total = 0;
  const walk = (node) => {
    if (typeof node === 'string') {
      total += node.length;
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node !== null && typeof node === 'object') {
      for (const value of Object.values(node)) walk(value);
    }
  };
  walk(data);
  if (total > LIMITS.maxViewTextChars) bad('data', `文本总量超过 ${LIMITS.maxViewTextChars}`);
}

export function validateSubject(subject, data) {
  if (!isObj(data)) bad('data', '必须是对象');
  if (data.schema !== 1) bad('data.schema', '必须是 1');
  assertViewTextBudget(data);
  switch (subject) {
    case 'root': {
      const caps = arr('capabilities', data.capabilities, CAPABILITIES.length);
      caps.forEach((c, i) => oneOf(`capabilities[${i}]`, c, CAPABILITIES));
      if (new Set(caps).size !== caps.length) bad('capabilities', '重复能力');
      sections('sections', data.sections);
      arr('plans', data.plans, LIMITS.maxPlans);
      const ids = new Set();
      data.plans.forEach((p, i) => {
        if (!isObj(p)) bad(`plans[${i}]`, '必须是对象');
        if (typeof p.id !== 'string' || !ID_RE.test(p.id)) bad(`plans[${i}].id`, '非法 id');
        if (ids.has(p.id)) bad(`plans[${i}].id`, '计划 id 重复');
        ids.add(p.id);
        str(`plans[${i}].title`, p.title, LIMITS.maxTitleLen);
        if (p.status !== undefined) statusValue(`plans[${i}].status`, p.status);
        sections(`plans[${i}].sections`, p.sections);
      });
      return true;
    }
    case 'me': {
      sections('sections', data.sections);
      arr('inviteCodes', data.inviteCodes, LIMITS.maxInviteCodes);
      const codeSeen = new Set();
      data.inviteCodes.forEach((c, i) => {
        if (!isObj(c)) bad(`inviteCodes[${i}]`, '必须是对象');
        if (typeof c.code !== 'string' || !CODE_RE.test(c.code)) bad(`inviteCodes[${i}].code`, '非法邀请码');
        if (codeSeen.has(c.code)) bad(`inviteCodes[${i}].code`, '邀请码重复');
        codeSeen.add(c.code);
        if (c.label !== undefined) str(`inviteCodes[${i}].label`, c.label, LIMITS.maxLabelLen);
      });
      arr('actions', data.actions, LIMITS.maxActionsPerView);
      const actionSeen = new Set();
      data.actions.forEach((a, i) => actionDef(`actions[${i}]`, a, actionSeen));
      arr('participations', data.participations, LIMITS.maxParticipations);
      const viewIds = new Set();
      data.participations.forEach((p, i) => {
        const view = programView(`participations[${i}]`, p);
        if (viewIds.has(view.id)) bad(`participations[${i}].id`, '视图 id 重复');
        viewIds.add(view.id);
      });
      arr('offers', data.offers, LIMITS.maxOffers);
      data.offers.forEach((p, i) => {
        const view = programView(`offers[${i}]`, p);
        if (viewIds.has(view.id)) bad(`offers[${i}].id`, '视图 id 重复');
        viewIds.add(view.id);
      });
      return true;
    }
    case 'admin': {
      sections('sections', data.sections);
      arr('actions', data.actions, LIMITS.maxActionsPerView);
      const seen = new Set();
      data.actions.forEach((a, i) => actionDef(`actions[${i}]`, a, seen));
      recordsKinds('records', data.records);
      return true;
    }
    case 'records': {
      arr('columns', data.columns, LIMITS.maxRecordsResponseColumns, { min: 1 });
      data.columns.forEach((c, i) => {
        if (!isObj(c)) bad(`columns[${i}]`, '必须是对象');
        str(`columns[${i}].label`, c.label, LIMITS.maxLabelLen);
        if (c.align !== undefined) oneOf(`columns[${i}].align`, c.align, ['start', 'end']);
      });
      arr('rows', data.rows, LIMITS.maxRecordsResponseRows);
      const ctx = newCtx();
      data.rows.forEach((row, ri) => {
        if (!Array.isArray(row)) bad(`rows[${ri}]`, '必须是数组');
        if (row.length !== data.columns.length) bad(`rows[${ri}]`, '列数与 columns 不一致');
        row.forEach((cell, ci) => value(`rows[${ri}][${ci}]`, cell, ctx));
      });
      if (data.nextCursor !== null) {
        if (typeof data.nextCursor !== 'string' || data.nextCursor.trim() === '' || data.nextCursor.length > LIMITS.maxCursorLen) {
          bad('nextCursor', '非法游标');
        }
      }
      return true;
    }
    case 'preview': {
      if (typeof data.acceptable !== 'boolean') bad('acceptable', '必须是布尔值');
      if (data.reason !== undefined) str('reason', data.reason, LIMITS.maxReasonLen, { empty: true });
      if (data.message !== undefined) str('message', data.message, LIMITS.maxMessageLen, { empty: true });
      const ctx = newCtx();
      arr('facts', data.facts, LIMITS.maxPreviewFacts);
      data.facts.forEach((f, i) => {
        ctx.facts += 1;
        fact(`facts[${i}]`, f, ctx);
      });
      arr('confirmFacts', data.confirmFacts, LIMITS.maxConfirmFacts);
      data.confirmFacts.forEach((f, i) => {
        ctx.facts += 1;
        fact(`confirmFacts[${i}]`, f, ctx);
      });
      if (data.acceptable && data.confirmFacts.length === 0) bad('confirmFacts', 'acceptable=true 时确认事实不能为空');
      return true;
    }
    case 'accept': {
      if (typeof data.accepted !== 'boolean') bad('accepted', '必须是布尔值');
      if (data.reason !== undefined) str('reason', data.reason, LIMITS.maxReasonLen, { empty: true });
      if (data.message !== undefined) str('message', data.message, LIMITS.maxMessageLen, { empty: true });
      return true;
    }
    default:
      throw new Error(`未知协议 subject：${subject}`);
  }
}

/** 返回 true / 抛 ProtocolError；测试与一致性检查器共用这一个入口 */
export function assertProtocol(subject, data) {
  return validateSubject(subject, data);
}

export function isProtocolValid(subject, data) {
  try {
    validateSubject(subject, data);
    return true;
  } catch {
    return false;
  }
}
