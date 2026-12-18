/**
 * 激励参考实现的数据库访问层（SQL 只在本文件）。
 *
 * 事务纪律沿用仓库既有做法：金额/状态迁移都在 `withTransaction` 内，锁行用 FOR UPDATE，
 * 并发正确性依赖唯一键与守卫 UPDATE，不靠"先查后写"的时序。
 */

import crypto from 'node:crypto';
import { getDb, withTransaction } from '../db.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ADDRESS_RE = /^0x[0-9a-f]{40}$/;

/**
 * 预期业务拒绝（400/409）：带 `userMessage`，HTTP 层原样回给管理员/用户；
 * 不带它的异常才是 500。状态/输入类拒绝一律走这里，避免正常操作变成"服务内部错误"。
 */
function domainError(message, statusCode = 400) {
  return Object.assign(new Error(message), { userMessage: message, statusCode });
}

function addressOf(v, label) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!ADDRESS_RE.test(s)) throw domainError(`${label}格式非法`);
  return s;
}

function cursorInt(cursor) {
  if (cursor === undefined || cursor === null || cursor === '') return null;
  const n = Number(cursor);
  if (!Number.isSafeInteger(n) || n <= 0) throw domainError('分页游标非法');
  return n;
}

function code12() {
  let out = '';
  for (let i = 0; i < 12; i += 1) out += CROCKFORD[crypto.randomInt(0, CROCKFORD.length)];
  return out;
}

/** JSON 列在不同 MySQL 驱动配置下可能是已解析对象；统一归一 */
export function jsonOf(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'object') return v;
  try {
    return JSON.parse(String(v));
  } catch {
    return null;
  }
}

export function db() {
  return getDb();
}

// ── 设置 ──────────────────────────────────────────────────────────────────

export async function ensureSettings() {
  await db().run('INSERT IGNORE INTO incentive_settings (id) VALUES (1)');
}

export async function getSettings() {
  const row = await db().get('SELECT id, allow_rebind, allow_self_rebind, updated_at FROM incentive_settings WHERE id = 1');
  if (row) {
    return {
      allowRebind: Number(row.allow_rebind) === 1,
      allowSelfRebind: Number(row.allow_self_rebind) === 1,
      updatedAt: row.updated_at,
    };
  }
  await ensureSettings();
  return { allowRebind: true, allowSelfRebind: false, updatedAt: null };
}

export async function saveSettings({ allowRebind, allowSelfRebind }) {
  await ensureSettings();
  await db().run(
    'UPDATE incentive_settings SET allow_rebind = ?, allow_self_rebind = ?, updated_at = CURRENT_TIMESTAMP(3) WHERE id = 1',
    allowRebind ? 1 : 0,
    allowSelfRebind ? 1 : 0
  );
  return getSettings();
}

// ── 计划与版本 ────────────────────────────────────────────────────────────

function versionDto(row) {
  const config = jsonOf(row.config) || {};
  return {
    planId: String(row.plan_id),
    version: Number(row.version),
    effectiveFrom: row.effective_from,
    status: String(row.status),
    config,
    createdBy: String(row.created_by),
    createdAt: row.created_at,
  };
}

/** 全部计划：计划行 + 版本（升序）+ 预算。计划最多 8 个，直接整表读。 */
export async function loadPlans() {
  await db();
  const plans = await db().all('SELECT * FROM incentive_plans ORDER BY created_at ASC, id ASC');
  if (!plans.length) return [];
  const versions = await db().all('SELECT * FROM incentive_plan_versions ORDER BY plan_id ASC, version ASC');
  const budgets = await db().all('SELECT * FROM incentive_budget');
  const byPlan = new Map();
  for (const v of versions) {
    const dto = versionDto(v);
    if (!byPlan.has(dto.planId)) byPlan.set(dto.planId, []);
    byPlan.get(dto.planId).push(dto);
  }
  const budgetOf = new Map(budgets.map((b) => [String(b.plan_id), b]));
  return plans.map((p) => {
    const vs = byPlan.get(String(p.id)) || [];
    return {
      id: String(p.id),
      kind: String(p.kind),
      currency: String(p.currency),
      payoutToken: p.payout_token ? String(p.payout_token) : null,
      tokenSymbol: p.token_symbol ? String(p.token_symbol) : null,
      tokenDecimals: p.token_decimals === null ? null : Number(p.token_decimals),
      createdAt: p.created_at,
      versions: vs,
      latest: vs.length ? vs[vs.length - 1] : null,
      budget: budgetOf.get(String(p.id)) || null,
    };
  });
}

export async function createPlan({ id, kind, currency, payoutToken = null, tokenSymbol = null, tokenDecimals = null, config, budgetMicro, createdBy }) {
  await withTransaction(async () => {
    await db().run(
      'INSERT INTO incentive_plans (id, kind, currency, payout_token, token_symbol, token_decimals) VALUES (?, ?, ?, ?, ?, ?)',
      id,
      kind,
      currency,
      payoutToken,
      tokenSymbol,
      tokenDecimals
    );
    await db().run(
      'INSERT INTO incentive_plan_versions (plan_id, version, effective_from, status, config, created_by) VALUES (?, 1, CURRENT_TIMESTAMP(3), ?, ?, ?)',
      id,
      'active',
      JSON.stringify(config),
      createdBy
    );
    await db().run('INSERT INTO incentive_budget (plan_id, total_micro) VALUES (?, ?)', id, String(budgetMicro));
  });
  return id;
}

/** 追加一个新版本；返回新版本号。同一计划版本号在事务内取 MAX+1 并锁行。 */
export async function appendPlanVersion({ planId, status, config, createdBy, budgetMicro = undefined }) {
  return withTransaction(async () => {
    const plan = await db().get('SELECT id FROM incentive_plans WHERE id = ? FOR UPDATE', planId);
    if (!plan) throw domainError('计划不存在', 404);
    const row = await db().get('SELECT COALESCE(MAX(version), 0) AS v FROM incentive_plan_versions WHERE plan_id = ?', planId);
    const version = Number(row.v) + 1;
    await db().run(
      'INSERT INTO incentive_plan_versions (plan_id, version, effective_from, status, config, created_by) VALUES (?, ?, CURRENT_TIMESTAMP(3), ?, ?, ?)',
      planId,
      version,
      status,
      JSON.stringify(config),
      createdBy
    );
    if (budgetMicro !== undefined) {
      const changed = await db().run(
        'UPDATE incentive_budget SET total_micro = ? WHERE plan_id = ? AND ? >= used_micro',
        String(budgetMicro),
        planId,
        String(budgetMicro)
      );
      if (changed.foundRows !== 1) throw domainError('新预算不能低于已使用金额');
    }
    return version;
  });
}

export async function setPlanBudget({ planId, totalMicro }) {
  const plan = await db().get('SELECT id FROM incentive_plans WHERE id = ?', String(planId));
  if (!plan) throw domainError('计划不存在', 404);
  const changed = await db().run(
    'UPDATE incentive_budget SET total_micro = ? WHERE plan_id = ? AND ? >= used_micro',
    String(totalMicro),
    planId,
    String(totalMicro)
  );
  if (changed.foundRows !== 1) throw domainError('新预算不能低于已使用金额');
}

export async function getPlan(planId) {
  const plans = await loadPlans();
  return plans.find((p) => p.id === planId) || null;
}

// ── 邀请码 ────────────────────────────────────────────────────────────────

export async function activeCodeOf(inviter) {
  return db().get(
    "SELECT code, inviter, state, created_at FROM incentive_invite_codes WHERE inviter = ? AND state = 'active' LIMIT 1",
    String(inviter).toLowerCase()
  );
}

export async function ensureInviteCode(inviter) {
  const addr = addressOf(inviter, '邀请人地址');
  return withTransaction(async () => {
    // 先非锁定读：不存在的邀请人若先拿 FOR UPDATE 会拿间隙锁，两个并发首次建码会互相死锁
    let existing = await db().get(
      "SELECT code FROM incentive_invite_codes WHERE inviter = ? AND state = 'active' LIMIT 1",
      addr
    );
    if (existing) {
      existing = await db().get(
        "SELECT code FROM incentive_invite_codes WHERE inviter = ? AND state = 'active' LIMIT 1 FOR UPDATE",
        addr
      );
    }
    if (existing) return { code: String(existing.code), created: false };
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const code = code12();
      try {
        await db().run('INSERT INTO incentive_invite_codes (code, inviter) VALUES (?, ?)', code, addr);
        return { code, created: true };
      } catch (e) {
        if (e?.code === 'ER_DUP_ENTRY') {
          // 并发下另一个请求刚建好：直接复用，别再生成第二张
          const now = await db().get(
            "SELECT code FROM incentive_invite_codes WHERE inviter = ? AND state = 'active' LIMIT 1 FOR UPDATE",
            addr
          );
          if (now) return { code: String(now.code), created: false };
          continue;
        }
        throw e;
      }
    }
    throw domainError('邀请码生成失败，请重试');
  });
}

export async function rotateInviteCode({ inviter, reason }) {
  const addr = addressOf(inviter, '邀请人地址');
  return withTransaction(async () => {
    const existing = await db().get(
      "SELECT code FROM incentive_invite_codes WHERE inviter = ? AND state = 'active' FOR UPDATE",
      addr
    );
    if (!existing) throw domainError('该邀请人没有活跃邀请码');
    await db().run(
      "UPDATE incentive_invite_codes SET state = 'revoked', revoked_at = CURRENT_TIMESTAMP(3), revoked_reason = ? WHERE code = ?",
      String(reason || '').slice(0, 200),
      String(existing.code)
    );
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const code = code12();
      try {
        await db().run('INSERT INTO incentive_invite_codes (code, inviter) VALUES (?, ?)', code, addr);
        return { oldCode: String(existing.code), code };
      } catch (e) {
        if (e?.code === 'ER_DUP_ENTRY') continue;
        throw e;
      }
    }
    throw domainError('邀请码轮换失败，请重试');
  });
}

export async function resolveCode(code) {
  return db().get(
    'SELECT code, inviter, state, created_at, revoked_at FROM incentive_invite_codes WHERE code = ? LIMIT 1',
    String(code)
  );
}

// ── 绑定 ──────────────────────────────────────────────────────────────────

export async function getBinding(invitee) {
  return db().get('SELECT * FROM incentive_bindings WHERE invitee = ?', String(invitee).toLowerCase());
}

function bindingDto(row) {
  if (!row) return null;
  return {
    invitee: String(row.invitee),
    inviter: String(row.inviter),
    code: row.code ? String(row.code) : null,
    boundAt: row.bound_at,
    updatedAt: row.updated_at,
    state: String(row.state),
    frozenReason: row.frozen_reason ? String(row.frozen_reason) : null,
    rebindReason: row.rebind_reason ? String(row.rebind_reason) : null,
  };
}

export async function bindingOf(invitee) {
  return bindingDto(await getBinding(invitee));
}

async function writeBindingHistory(entry) {
  await db().run(
    `INSERT INTO incentive_binding_history (invitee, old_inviter, new_inviter, source, code, reason, actor)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    String(entry.invitee).toLowerCase(),
    entry.oldInviter ? String(entry.oldInviter).toLowerCase() : null,
    String(entry.newInviter).toLowerCase(),
    entry.source,
    entry.code ? String(entry.code) : null,
    entry.reason ? String(entry.reason).slice(0, 200) : null,
    entry.actor ? String(entry.actor).toLowerCase() : null
  );
}

/**
 * 接受邀请：建立绑定；已有绑定时的分支（幂等/自助改绑/拒绝）由调用方按设置决定。
 * 返回 { action: 'created'|'already'|'rebound', binding }。
 */
export async function acceptBinding({ invitee, inviter, code, allowSelfRebind }) {
  const addr = String(invitee).toLowerCase();
  const newInviter = String(inviter).toLowerCase();
  if (addr === newInviter) return { action: 'self' };
  return withTransaction(async () => {
    // 码的 active 状态在事务内复核：解析与落绑定之间被轮换/撤销时不得继续建立绑定
    const codeRow = await db().get('SELECT inviter, state FROM incentive_invite_codes WHERE code = ? FOR UPDATE', String(code));
    if (!codeRow || String(codeRow.state) !== 'active' || String(codeRow.inviter).toLowerCase() !== newInviter) {
      return { action: 'invalid' };
    }
    // 不存在行时不能先 FOR UPDATE（间隙锁 + 并发插入 = 死锁）；先普通读，插入冲突再锁行分流
    let current = await db().get('SELECT * FROM incentive_bindings WHERE invitee = ?', addr);
    if (current) current = await db().get('SELECT * FROM incentive_bindings WHERE invitee = ? FOR UPDATE', addr);
    if (!current) {
      try {
        await db().run(
          'INSERT INTO incentive_bindings (invitee, inviter, code) VALUES (?, ?, ?)',
          addr,
          newInviter,
          String(code)
        );
        await writeBindingHistory({ invitee: addr, newInviter, source: 'accept', code, actor: addr });
        return { action: 'created', binding: bindingDto(await db().get('SELECT * FROM incentive_bindings WHERE invitee = ?', addr)) };
      } catch (e) {
        // 并发首次接受：另一个请求先插入成功；重新锁行后按"已有绑定"分支处理（幂等返回 already）
        if (e?.code !== 'ER_DUP_ENTRY') throw e;
        current = await db().get('SELECT * FROM incentive_bindings WHERE invitee = ? FOR UPDATE', addr);
        if (!current) throw e;
      }
    }
    if (String(current.inviter) === newInviter) {
      return { action: 'already', binding: bindingDto(current) };
    }
    if (current.state === 'frozen') return { action: 'frozen', binding: bindingDto(current) };
    if (!allowSelfRebind) return { action: 'bound_other', binding: bindingDto(current) };
    await db().run(
      "UPDATE incentive_bindings SET inviter = ?, code = ?, updated_at = CURRENT_TIMESTAMP(3), rebind_reason = 'self_rebind' WHERE invitee = ?",
      newInviter,
      String(code),
      addr
    );
    await writeBindingHistory({
      invitee: addr,
      oldInviter: current.inviter,
      newInviter,
      source: 'self_rebind',
      code,
      reason: 'self_rebind',
      actor: addr,
    });
    return { action: 'rebound', binding: bindingDto(await db().get('SELECT * FROM incentive_bindings WHERE invitee = ?', addr)) };
  });
}

export async function adminRebind({ invitee, inviter, reason, actor }) {
  const addr = addressOf(invitee, '被邀请人地址');
  const newInviter = addressOf(inviter, '邀请人地址');
  if (addr === newInviter) throw domainError('被邀请人与邀请人不能相同');
  return withTransaction(async () => {
    let current = await db().get('SELECT * FROM incentive_bindings WHERE invitee = ?', addr);
    if (current) current = await db().get('SELECT * FROM incentive_bindings WHERE invitee = ? FOR UPDATE', addr);
    if (!current) {
      try {
        await db().run(
          "INSERT INTO incentive_bindings (invitee, inviter, state, rebind_reason) VALUES (?, ?, 'active', ?)",
          addr,
          newInviter,
          String(reason).slice(0, 200)
        );
        await writeBindingHistory({ invitee: addr, newInviter, source: 'admin_rebind', reason, actor });
        return;
      } catch (e) {
        // 并发给同一个未绑定用户改绑：输家重读后按"已有绑定"分支继续（不再写一条无变化的改绑历史）
        if (e?.code !== 'ER_DUP_ENTRY') throw e;
        current = await db().get('SELECT * FROM incentive_bindings WHERE invitee = ? FOR UPDATE', addr);
        if (!current) throw e;
      }
    }
    if (String(current.inviter) === newInviter) throw domainError('绑定已指向该邀请人');
    /*
      改绑只换邀请人：冻结状态是节点对这位被邀请人的风控，不应被改绑顺手解除；
      保留 state/frozen_*，避免"改绑=解冻"绕过冻结。解冻走 binding.unfreeze。
    */
    await db().run(
      'UPDATE incentive_bindings SET inviter = ?, code = NULL, updated_at = CURRENT_TIMESTAMP(3), rebind_reason = ? WHERE invitee = ?',
      newInviter,
      String(reason).slice(0, 200),
      addr
    );
    await writeBindingHistory({
      invitee: addr,
      oldInviter: current.inviter,
      newInviter,
      source: 'admin_rebind',
      reason,
      actor,
    });
  });
}

export async function freezeBinding({ invitee, reason }) {
  const addr = addressOf(invitee, '被邀请人地址');
  const changed = await db().run(
    "UPDATE incentive_bindings SET state = 'frozen', frozen_at = CURRENT_TIMESTAMP(3), frozen_reason = ?, updated_at = CURRENT_TIMESTAMP(3) WHERE invitee = ? AND state = 'active'",
    String(reason).slice(0, 200),
    addr
  );
  if (changed.foundRows !== 1) throw domainError('绑定不存在或已冻结');
}

export async function unfreezeBinding({ invitee }) {
  const addr = addressOf(invitee, '被邀请人地址');
  const changed = await db().run(
    "UPDATE incentive_bindings SET state = 'active', frozen_at = NULL, frozen_reason = NULL, updated_at = CURRENT_TIMESTAMP(3) WHERE invitee = ? AND state = 'frozen'",
    addr
  );
  if (changed.foundRows !== 1) throw domainError('绑定不存在或未冻结');
}

/** 冻结后作废未结算条目（恢复预算）；返回作废条数与金额 */
export async function voidUnclaimedEntries({ invitee, reason }) {
  const addr = addressOf(invitee, '被邀请人地址');
  return withTransaction(async () => {
    const rows = await db().all(
      `SELECT e.id, e.plan_id, e.amount_micro
         FROM incentive_entries e
         LEFT JOIN incentive_payout_items pi ON pi.entry_id = e.id
        WHERE e.invitee = ? AND e.voided_at IS NULL AND pi.entry_id IS NULL
        FOR UPDATE`,
      addr
    );
    let total = 0n;
    for (const r of rows) {
      await db().run(
        'UPDATE incentive_entries SET voided_at = CURRENT_TIMESTAMP(3), void_reason = ? WHERE id = ? AND voided_at IS NULL',
        String(reason).slice(0, 200),
        r.id
      );
      const dec = await db().run(
        'UPDATE incentive_budget SET used_micro = used_micro - ? WHERE plan_id = ? AND used_micro >= ?',
        String(r.amount_micro),
        String(r.plan_id),
        String(r.amount_micro)
      );
      if (dec.foundRows !== 1) throw new Error('预算回退失败（账面不一致）');
      total += BigInt(r.amount_micro);
    }
    return { count: rows.length, amountMicro: total.toString() };
  });
}

// ── 归因（订单创建时快照） ────────────────────────────────────────────────

/**
 * 在草稿创建事务内调用：按买家当前绑定写一条不可变归因快照。
 * 返回 null（无绑定）或 { state, reason, inviter }。
 */
export async function snapshotAttribution({ orderId, buyer, seller, shopCode, isProxy }) {
  const b = await db().get('SELECT invitee, inviter, state FROM incentive_bindings WHERE invitee = ?', String(buyer).toLowerCase());
  if (!b) return null;
  let state = 'active';
  let reason = null;
  if (isProxy) {
    state = 'excluded';
    reason = 'proxy';
  } else if (String(buyer).toLowerCase() === String(seller).toLowerCase()) {
    state = 'excluded';
    reason = 'self_trade';
  } else if (String(b.inviter).toLowerCase() === String(seller).toLowerCase()) {
    state = 'excluded';
    reason = 'inviter_is_seller';
  } else {
    const staff = await db().get(
      'SELECT 1 AS hit FROM shop_operators WHERE shop_code = ? AND address = ? LIMIT 1',
      String(shopCode),
      String(b.inviter).toLowerCase()
    );
    if (staff) {
      state = 'excluded';
      reason = 'inviter_is_shop_staff';
    }
  }
  await db().run(
    'INSERT INTO incentive_order_attribution (order_id, inviter, state, reason) VALUES (?, ?, ?, ?)',
    orderId,
    String(b.inviter).toLowerCase(),
    state,
    reason
  );
  return { state, reason, inviter: String(b.inviter).toLowerCase() };
}

// ── 条目 ──────────────────────────────────────────────────────────────────

export class BudgetExhausted extends Error {}

/** 计佣事务：唯一键防重 → 预算条件扣减 → 写条目。预算不足抛 BudgetExhausted（整笔回滚）。 */
export async function insertEntry({ planId, planVersion, orderId, invitee, beneficiary, kind, baseMicro, rateBps, amountMicro, currency, availableAt }) {
  try {
    return await withTransaction(async () => {
      try {
        await db().run(
          `INSERT INTO incentive_entries
            (plan_id, plan_version, order_id, invitee, beneficiary, kind, base_micro, rate_bps, amount_micro, currency, available_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          planId,
          planVersion,
          orderId,
          String(invitee).toLowerCase(),
          String(beneficiary).toLowerCase(),
          kind,
          String(baseMicro),
          rateBps === null || rateBps === undefined ? null : Number(rateBps),
          String(amountMicro),
          currency,
          availableAt
        );
      } catch (e) {
        if (e?.code === 'ER_DUP_ENTRY') return { duplicate: true };
        throw e;
      }
      const reserved = await db().run(
        'UPDATE incentive_budget SET used_micro = used_micro + ? WHERE plan_id = ? AND used_micro + ? <= total_micro',
        String(amountMicro),
        planId,
        String(amountMicro)
      );
      if (reserved.foundRows !== 1) throw new BudgetExhausted('预算不足');
      return { duplicate: false };
    });
  } catch (e) {
    if (e instanceof BudgetExhausted) throw e;
    throw e;
  }
}

export async function sumEntriesForBeneficiary({ planId, beneficiary }) {
  const row = await db().get(
    'SELECT COALESCE(SUM(amount_micro), 0) AS total FROM incentive_entries WHERE plan_id = ? AND beneficiary = ? AND voided_at IS NULL',
    planId,
    String(beneficiary).toLowerCase()
  );
  return BigInt(row?.total || 0);
}

export async function countEntriesForInvitee({ planId, invitee }) {
  const row = await db().get(
    'SELECT COUNT(*) AS c FROM incentive_entries WHERE plan_id = ? AND invitee = ? AND kind = ?',
    planId,
    String(invitee).toLowerCase(),
    'order_rebate'
  );
  return Number(row?.c || 0);
}

/** 可结算余额（未作废、已到成熟期、未进任何结算单） */
export async function claimableOf({ planId, beneficiary, currency }) {
  const row = await db().get(
    `SELECT COALESCE(SUM(e.amount_micro), 0) AS total
       FROM incentive_entries e
       LEFT JOIN incentive_payout_items pi ON pi.entry_id = e.id
      WHERE e.plan_id = ? AND e.beneficiary = ? AND e.currency = ?
        AND e.voided_at IS NULL AND e.available_at <= CURRENT_TIMESTAMP(3) AND pi.entry_id IS NULL`,
    planId,
    String(beneficiary).toLowerCase(),
    currency
  );
  return BigInt(row?.total || 0);
}

/** 用户可结算汇总（按计划+币种），给 /me 动态声明结算动作 */
export async function claimableGroups(beneficiary) {
  return db().all(
    `SELECT e.plan_id, e.currency, COALESCE(SUM(e.amount_micro), 0) AS total
       FROM incentive_entries e
       LEFT JOIN incentive_payout_items pi ON pi.entry_id = e.id
      WHERE e.beneficiary = ? AND e.voided_at IS NULL AND e.available_at <= CURRENT_TIMESTAMP(3) AND pi.entry_id IS NULL
      GROUP BY e.plan_id, e.currency`,
    String(beneficiary).toLowerCase()
  );
}

export async function createPayout({ planId, beneficiary, currency, amountMicro }) {
  return withTransaction(async () => {
    const rows = await db().all(
      `SELECT e.id, e.amount_micro FROM incentive_entries e
         LEFT JOIN incentive_payout_items pi ON pi.entry_id = e.id
        WHERE e.plan_id = ? AND e.beneficiary = ? AND e.currency = ?
          AND e.voided_at IS NULL AND e.available_at <= CURRENT_TIMESTAMP(3) AND pi.entry_id IS NULL
        FOR UPDATE`,
      planId,
      String(beneficiary).toLowerCase(),
      currency
    );
    if (!rows.length) throw domainError('没有可结算的奖励', 409);
    const total = rows.reduce((acc, r) => acc + BigInt(r.amount_micro), 0n);
    // 调用方读到的可结算额与锁内逐条合计必须一致；不一致说明期间有新入账，让用户刷新重试。
    if (amountMicro !== undefined && BigInt(amountMicro) !== total) {
      throw Object.assign(new Error('可结算金额已变化，请刷新后重试'), { userMessage: '可结算金额已变化，请刷新后重试', statusCode: 409 });
    }
    const ins = await db().run(
      'INSERT INTO incentive_payouts (plan_id, beneficiary, currency, amount_micro) VALUES (?, ?, ?, ?)',
      planId,
      String(beneficiary).toLowerCase(),
      currency,
      total.toString()
    );
    for (const r of rows) {
      await db().run('INSERT INTO incentive_payout_items (payout_id, entry_id) VALUES (?, ?)', ins.insertId, r.id);
    }
    return { id: Number(ins.insertId), amountMicro: total.toString() };
  });
}

export async function pendingPayouts(limit = 50) {
  return db().all(
    "SELECT p.*, pl.kind, pl.currency FROM incentive_payouts p JOIN incentive_plans pl ON pl.id = p.plan_id WHERE p.status = 'requested' ORDER BY p.requested_at ASC, p.id ASC LIMIT ?",
    limit
  );
}

export async function getPayout(id) {
  return db().get('SELECT * FROM incentive_payouts WHERE id = ?', Number(id));
}

export async function markPayoutPaid({ id, txHash, confirmedBy }) {
  return withTransaction(async () => {
    const p = await db().get('SELECT * FROM incentive_payouts WHERE id = ? FOR UPDATE', Number(id));
    if (!p || p.status !== 'requested') throw domainError('结算单不存在或不在待结算状态', 409);
    const changed = await db().run(
      "UPDATE incentive_payouts SET status = 'paid', tx_hash = ?, paid_at = CURRENT_TIMESTAMP(3), confirmed_by = ? WHERE id = ? AND status = 'requested'",
      String(txHash).toLowerCase(),
      String(confirmedBy).toLowerCase(),
      Number(id)
    );
    if (changed.foundRows !== 1) {
      if (String(p.tx_hash || '').toLowerCase() === String(txHash).toLowerCase()) return { already: true };
      throw domainError('结算单状态已变化，请刷新后重试', 409);
    }
    return { already: false };
  });
}

export async function cancelPayout({ id, reason }) {
  return withTransaction(async () => {
    const p = await db().get('SELECT * FROM incentive_payouts WHERE id = ? FOR UPDATE', Number(id));
    if (!p || p.status !== 'requested') throw domainError('结算单不存在或不在待结算状态', 409);
    await db().run("UPDATE incentive_payouts SET status = 'cancelled', cancel_reason = ? WHERE id = ?", String(reason).slice(0, 200), Number(id));
    await db().run('DELETE FROM incentive_payout_items WHERE payout_id = ?', Number(id));
  });
}

// ── 对账水位 ──────────────────────────────────────────────────────────────

export async function scanStateOf({ planId, version }) {
  const row = await db().get('SELECT * FROM incentive_version_scan WHERE plan_id = ? AND version = ?', planId, version);
  if (row) return row;
  await db().run('INSERT IGNORE INTO incentive_version_scan (plan_id, version) VALUES (?, ?)', planId, version);
  return db().get('SELECT * FROM incentive_version_scan WHERE plan_id = ? AND version = ?', planId, version);
}

export async function setScanState({ planId, version, scannedTo }) {
  await db().run(
    'UPDATE incentive_version_scan SET scanned_to = ?, last_run_at = CURRENT_TIMESTAMP(3) WHERE plan_id = ? AND version = ?',
    scannedTo,
    planId,
    version
  );
}

export async function markScanRun({ planId, version }) {
  await db().run(
    'UPDATE incentive_version_scan SET last_run_at = CURRENT_TIMESTAMP(3) WHERE plan_id = ? AND version = ?',
    planId,
    version
  );
}

// ── 流水查询（用户/管理） ─────────────────────────────────────────────────

function stateExpr() {
  return `CASE
    WHEN e.voided_at IS NOT NULL THEN 'voided'
    WHEN p.status = 'paid' THEN 'paid'
    WHEN p.status = 'requested' THEN 'requested'
    WHEN e.available_at > CURRENT_TIMESTAMP(3) THEN 'vesting'
    ELSE 'claimable' END`;
}

export async function listEntries({ beneficiary = null, planId = null, state = '', cursor = null, limit = 20 }) {
  const where = ['1 = 1'];
  const params = [];
  if (beneficiary) {
    where.push('e.beneficiary = ?');
    params.push(String(beneficiary).toLowerCase());
  }
  if (planId) {
    where.push('e.plan_id = ?');
    params.push(String(planId));
  }
  if (state) {
    // 派生状态必须进 SQL WHERE：先取 LIMIT 再在应用层过滤会出现"空页但后面有匹配"
    where.push(`(${stateExpr()}) = ?`);
    params.push(String(state));
  }
  const cursorId = cursorInt(cursor);
  if (cursorId !== null) {
    where.push('e.id < ?');
    params.push(cursorId);
  }
  const rows = await db().all(
    `SELECT e.id, e.plan_id, e.order_id, e.invitee, e.beneficiary, e.kind, e.base_micro, e.rate_bps,
            e.amount_micro, e.currency, e.available_at, e.created_at, e.voided_at, e.void_reason,
            o.order_no, p.status AS payout_status, ${stateExpr()} AS entry_state
       FROM incentive_entries e
       LEFT JOIN orders o ON o.id = e.order_id
       LEFT JOIN incentive_payout_items pi ON pi.entry_id = e.id
       LEFT JOIN incentive_payouts p ON p.id = pi.payout_id
      WHERE ${where.join(' AND ')}
      ORDER BY e.id DESC
      LIMIT ?`,
    ...params,
    Number(limit) + 1
  );
  const page = rows.slice(0, Number(limit));
  return { rows: page, nextCursor: rows.length > Number(limit) ? String(page[page.length - 1].id) : null };
}

export async function listPayouts({ beneficiary = null, planId = null, status = '', cursor = null, limit = 20 }) {
  const where = ['1 = 1'];
  const params = [];
  if (beneficiary) {
    where.push('p.beneficiary = ?');
    params.push(String(beneficiary).toLowerCase());
  }
  if (planId) {
    where.push('p.plan_id = ?');
    params.push(String(planId));
  }
  if (status) {
    where.push('p.status = ?');
    params.push(String(status));
  }
  const cursorId = cursorInt(cursor);
  if (cursorId !== null) {
    where.push('p.id < ?');
    params.push(cursorId);
  }
  const rows = await db().all(
    `SELECT p.* FROM incentive_payouts p WHERE ${where.join(' AND ')} ORDER BY p.id DESC LIMIT ?`,
    ...params,
    Number(limit) + 1
  );
  const page = rows.slice(0, Number(limit));
  return { rows: page, nextCursor: rows.length > Number(limit) ? String(page[page.length - 1].id) : null };
}

export async function listBindings({ invitee = '', inviter = '', state = '', cursor = null, limit = 20 }) {
  const where = ['1 = 1'];
  const params = [];
  if (invitee) {
    where.push('invitee LIKE ?');
    params.push(`${String(invitee).toLowerCase()}%`);
  }
  if (inviter) {
    where.push('inviter LIKE ?');
    params.push(`${String(inviter).toLowerCase()}%`);
  }
  if (state) {
    where.push('state = ?');
    params.push(String(state));
  }
  if (cursor) {
    where.push('invitee > ?');
    params.push(String(cursor));
  }
  const rows = await db().all(
    `SELECT * FROM incentive_bindings WHERE ${where.join(' AND ')} ORDER BY invitee ASC LIMIT ?`,
    ...params,
    Number(limit) + 1
  );
  const page = rows.slice(0, Number(limit));
  return { rows: page, nextCursor: rows.length > Number(limit) ? String(page[page.length - 1].invitee) : null };
}

export async function listBindingHistory({ invitee = '', source = '', cursor = null, limit = 20 }) {
  const where = ['1 = 1'];
  const params = [];
  if (invitee) {
    where.push('invitee LIKE ?');
    params.push(`${String(invitee).toLowerCase()}%`);
  }
  if (source) {
    where.push('source = ?');
    params.push(String(source));
  }
  const cursorId = cursorInt(cursor);
  if (cursorId !== null) {
    where.push('id < ?');
    params.push(cursorId);
  }
  const rows = await db().all(
    `SELECT * FROM incentive_binding_history WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`,
    ...params,
    Number(limit) + 1
  );
  const page = rows.slice(0, Number(limit));
  return { rows: page, nextCursor: rows.length > Number(limit) ? String(page[page.length - 1].id) : null };
}

export async function listCodes({ state = '', inviter = '', cursor = null, limit = 20 }) {
  const where = ['1 = 1'];
  const params = [];
  if (state) {
    where.push('state = ?');
    params.push(String(state));
  }
  if (inviter) {
    where.push('inviter LIKE ?');
    params.push(`${String(inviter).toLowerCase()}%`);
  }
  if (cursor) {
    // 复合游标 (created_at, code)：同一毫秒创建的多个码不会被 `<` 跳过
    const cursorCode = String(cursor);
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(cursorCode)) throw domainError('分页游标非法');
    where.push(
      '(created_at < (SELECT created_at FROM incentive_invite_codes WHERE code = ?) OR (created_at = (SELECT created_at FROM incentive_invite_codes WHERE code = ?) AND code > ?))'
    );
    params.push(cursorCode, cursorCode, cursorCode);
  }
  const rows = await db().all(
    `SELECT code, inviter, state, created_at, revoked_at, revoked_reason
       FROM incentive_invite_codes WHERE ${where.join(' AND ')} ORDER BY created_at DESC, code ASC LIMIT ?`,
    ...params,
    Number(limit) + 1
  );
  const page = rows.slice(0, Number(limit));
  return { rows: page, nextCursor: rows.length > Number(limit) ? String(page[page.length - 1].code) : null };
}

export async function listIncentiveAudit({ action = '', cursor = null, limit = 20 }) {
  const where = ["action LIKE 'incentive.%'"];
  const params = [];
  if (action) {
    where.push('action LIKE ?');
    params.push(`${String(action)}%`);
  }
  const cursorId = cursorInt(cursor);
  if (cursorId !== null) {
    where.push('id < ?');
    params.push(cursorId);
  }
  const rows = await db().all(
    `SELECT id, at, actor, actor_role, action, target_type, target_id, detail
       FROM audit_logs WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`,
    ...params,
    Number(limit) + 1
  );
  const page = rows.slice(0, Number(limit));
  return { rows: page, nextCursor: rows.length > Number(limit) ? String(page[page.length - 1].id) : null };
}

// ── 汇总 ──────────────────────────────────────────────────────────────────

export async function incentiveSummary() {
  const plans = await db().all('SELECT id FROM incentive_plans');
  if (!plans.length) return { schema: 1, planCount: 0, activePlanCount: 0 };
  const versions = await db().all(
    `SELECT v.plan_id, v.status, v.config, b.used_micro, b.total_micro
       FROM incentive_plan_versions v
       JOIN incentive_budget b ON b.plan_id = v.plan_id
      WHERE (v.plan_id, v.version) IN (
        SELECT plan_id, MAX(version) FROM incentive_plan_versions GROUP BY plan_id
      )`
  );
  const now = Date.now();
  let active = 0;
  for (const v of versions) {
    if (String(v.status) !== 'active') continue;
    if (BigInt(v.used_micro) >= BigInt(v.total_micro)) continue;
    const cfg = jsonOf(v.config) || {};
    if (cfg.startAt && now < Date.parse(cfg.startAt)) continue;
    if (cfg.endAt && now >= Date.parse(cfg.endAt)) continue;
    active += 1;
  }
  return { schema: 1, planCount: plans.length, activePlanCount: active };
}

export async function countsForAdmin() {
  const [plans, payouts] = await Promise.all([
    db().get('SELECT COUNT(*) AS c FROM incentive_plans'),
    db().get("SELECT COUNT(*) AS c FROM incentive_payouts WHERE status = 'requested'"),
  ]);
  return {
    planCount: Number(plans?.c || 0),
    pendingPayouts: Number(payouts?.c || 0),
  };
}

/** 某个用户在各计划的参与数据（inviter 侧邀请人数、beneficiary 侧金额）与绑定 */
export async function participationData(beneficiary) {
  const addr = String(beneficiary).toLowerCase();
  const [entries, invitees, binding, codes] = await Promise.all([
    db().all(
      `SELECT e.plan_id, e.currency,
              COALESCE(SUM(CASE WHEN e.voided_at IS NULL AND e.available_at > CURRENT_TIMESTAMP(3) THEN e.amount_micro ELSE 0 END), 0) AS vesting,
              COALESCE(SUM(CASE WHEN e.voided_at IS NULL AND e.available_at <= CURRENT_TIMESTAMP(3) AND p.status IS NULL THEN e.amount_micro ELSE 0 END), 0) AS claimable,
              COALESCE(SUM(CASE WHEN p.status = 'requested' THEN e.amount_micro ELSE 0 END), 0) AS requested,
              COALESCE(SUM(CASE WHEN p.status = 'paid' THEN e.amount_micro ELSE 0 END), 0) AS paid,
              COALESCE(SUM(CASE WHEN e.voided_at IS NOT NULL THEN e.amount_micro ELSE 0 END), 0) AS voided
         FROM incentive_entries e
         LEFT JOIN incentive_payout_items pi ON pi.entry_id = e.id
         LEFT JOIN incentive_payouts p ON p.id = pi.payout_id
        WHERE e.beneficiary = ?
        GROUP BY e.plan_id, e.currency`,
      addr
    ),
    db().all(
      "SELECT inviter, COUNT(*) AS c FROM incentive_bindings WHERE inviter = ? AND state = 'active' GROUP BY inviter",
      addr
    ),
    db().get('SELECT * FROM incentive_bindings WHERE invitee = ?', addr),
    db().all("SELECT code FROM incentive_invite_codes WHERE inviter = ? AND state = 'active' LIMIT 1", addr),
  ]);
  return {
    entries,
    inviteeCount: Number(invitees[0]?.c || 0),
    binding,
    code: codes[0] ? String(codes[0].code) : null,
  };
}
