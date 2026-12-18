/**
 * 激励参考实现：计划/邀请码/绑定/归因/四种计划计佣/预算/结算/改绑/链上核验。
 *
 * 这里直接驱动领域层（store/service/reconcile），HTTP 面见 incentive-api.test.js。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Wallet } from 'ethers';
import { makeCtx, TEST_SHOP_CODE } from './setup.mjs';

const ctx = await makeCtx();
const { db, owner } = ctx;

const store = await import('../src/incentives/store.js');
const service = await import('../src/incentives/service.js');
const { runIncentiveReconcile } = await import('../src/incentives/reconcile.js');
const { verifyPayoutTx } = await import('../src/incentives/payout.js');

const DAY = 86_400_000;
let seq = 0;

/** 每个用例独占自己的计划/订单/绑定：否则上一轮造的历史订单会被下一轮的新计划版本扫到。 */
async function resetDomain() {
  await db.run('DELETE FROM incentive_plans'); // 级联版本/预算/条目/结算单/水位
  await db.run('DELETE FROM orders'); // 级联 order_chain / attribution / entries
  await db.run('DELETE FROM incentive_bindings');
  await db.run('DELETE FROM incentive_binding_history');
  await db.run('DELETE FROM incentive_invite_codes');
  await db.run("UPDATE incentive_settings SET allow_rebind = 1, allow_self_rebind = 0 WHERE id = 1");
}

function orderNo() {
  seq += 1;
  return `B${String(Date.now()).slice(-10)}${String(seq).padStart(4, '0')}${Math.random().toString(36).slice(2, 6).toUpperCase()}`.slice(0, 21).padEnd(21, '0');
}
function hash() {
  return `0x${'ab'.repeat(32).slice(0, 64)}${String(seq).padStart(2, '0')}`.slice(0, 66);
}

async function createPlan(kind, overrides = {}) {
  const common = {
    currency: 'BTY',
    budgetMicro: '1000000000',
    title: `测试-${kind}`,
    notice: '',
    vestingDays: '7',
    startAt: '',
    endAt: '',
    minClaimMicro: '0',
    minOrderMicro: '0',
  };
  const byKind =
    kind === 'invite_bonus' || kind === 'welcome_bonus'
      ? { bonusMicro: '100000', ...common }
      : { base: 'goods', rateBps: '500', capPerOrderMicro: '', capPerInviterMicro: '', ...common };
  const r = await service.runAdminAction({
    actor: owner.address.toLowerCase(),
    id: `plan.create.${kind}`,
    fields: { ...byKind, ...overrides },
  });
  const planId = r.audit.targetId;
  await backdateVersion(planId);
  return planId;
}

async function backdateVersion(planId, days = 30) {
  await db.run(
    'UPDATE incentive_plan_versions SET effective_from = DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? DAY) WHERE plan_id = ?',
    days,
    planId
  );
}

async function mintCode(inviter) {
  await service.runUserAction({ user: inviter, id: 'invite.code.create', fields: {} });
  const code = await store.activeCodeOf(inviter);
  assert.ok(code, '邀请码应已生成');
  return String(code.code);
}

async function accept(user, code) {
  return service.acceptInvite({ user, code });
}

/** 直接造一张 BTY 定价终局订单（金额单位：微 BTY），并快照归因（模拟草稿事务里的那一步）。 */
async function insertOrder({ buyer, seller = owner.address, priceMicro = 1_000_000, createdDaysAgo = 10, updatedDaysAgo = 8, status = 'confirmed', isProxy = false }) {
  const now = Date.now();
  const createdAt = new Date(now - createdDaysAgo * DAY);
  const updatedAt = new Date(now - updatedDaysAgo * DAY);
  const no = orderNo();
  const amountWei = (BigInt(priceMicro) * 10n ** 12n).toString();
  const ins = await db.run(
    `INSERT INTO orders
      (order_no, product_slug, product_snapshot, snapshot_hash, sku_key, sku_specs, buyer, seller, shop_code,
       quantity, amount_wei, payment_token, payment_symbol, payment_decimals, token_usdt_micro_per_token,
       payment_rate_source, payment_rate_stale, price_currency, price_micro, shipping_fee_micro, bty_usdt_rate,
       status, created_at, updated_at)
     VALUES (?, 'p1', '{}', ?, 'k', '{}', ?, ?, ?, 1, ?, '0x0000000000000000000000000000000000000000', 'BTY', 18, 0,
       'none', 0, 'BTY', ?, 0, 0, ?, ?, ?)`,
    no,
    '0x' + 'cd'.repeat(32),
    String(buyer).toLowerCase(),
    String(seller).toLowerCase(),
    TEST_SHOP_CODE,
    amountWei,
    String(priceMicro),
    status,
    createdAt,
    updatedAt
  );
  const orderId = ins.insertId;
  await db.run(
    'INSERT INTO order_chain (order_id, escrow_order_id) VALUES (?, ?)',
    orderId,
    `0x${BigInt(orderId).toString(16).padStart(64, '0')}`
  );
  await store.snapshotAttribution({ orderId, buyer, seller, shopCode: TEST_SHOP_CODE, isProxy });
  return orderId;
}

async function entriesOf(planId) {
  return db.all('SELECT * FROM incentive_entries WHERE plan_id = ? ORDER BY id ASC', planId);
}

test('邀请码：一人一码且永不过期；轮换后旧码失效、新码可用', async () => {
  await resetDomain();
  await createPlan('invite_rebate', { title: '基础邀请计划' });
  const inviter = Wallet.createRandom().address.toLowerCase();
  const code1 = await mintCode(inviter);
  const again = await service.runUserAction({ user: inviter, id: 'invite.code.create', fields: {} });
  assert.match(again.message, /已有邀请码/);
  const codeRow = await db.get('SELECT * FROM incentive_invite_codes WHERE inviter = ?', inviter);
  assert.equal(String(codeRow.code), code1);
  assert.equal(codeRow.expires_at, undefined, '邀请码表不设过期时间');
  const preview1 = await service.previewInvite({ code: code1 });
  assert.equal(preview1.view.acceptable, true);

  const rotated = await service.runAdminAction({
    actor: owner.address.toLowerCase(),
    id: 'code.rotate',
    fields: { inviter, reason: '测试轮换' },
  });
  assert.equal(rotated.audit.targetId, inviter);
  const oldPreview = await service.previewInvite({ code: code1 });
  assert.equal(oldPreview.view.acceptable, false, '旧码应立即失效');
  const active = await store.activeCodeOf(inviter);
  const newPreview = await service.previewInvite({ code: String(active.code) });
  assert.equal(newPreview.view.acceptable, true);
  const activeCount = await db.get(
    "SELECT COUNT(*) AS c FROM incentive_invite_codes WHERE inviter = ? AND state = 'active'",
    inviter
  );
  assert.equal(Number(activeCount.c), 1, '同一邀请人只能有一个活跃码');
});

test('绑定：同邀请人幂等；禁止自邀；自助改绑关闭时拒绝，开启后改绑并留历史', async () => {
  await resetDomain();
  await createPlan('invite_rebate', { title: '基础邀请计划' });
  const inviter = Wallet.createRandom().address.toLowerCase();
  const inviter2 = Wallet.createRandom().address.toLowerCase();
  const invitee = Wallet.createRandom().address.toLowerCase();
  const code1 = await mintCode(inviter);
  const code2 = await mintCode(inviter2);

  const self = await accept(inviter, code1);
  assert.equal(self.accepted, false);
  assert.equal(self.reason, 'self');

  const first = await accept(invitee, code1);
  assert.equal(first.accepted, true);
  const again = await accept(invitee, code1);
  assert.equal(again.accepted, true);
  assert.equal(again.reason, 'already');

  const blocked = await accept(invitee, code2);
  assert.equal(blocked.accepted, false);
  assert.equal(blocked.reason, 'bound_other');
  assert.equal(String((await store.bindingOf(invitee)).inviter), inviter);

  await service.runAdminAction({
    actor: owner.address.toLowerCase(),
    id: 'settings.save',
    fields: { allow_rebind: true, allow_self_rebind: true },
  });
  const rebound = await accept(invitee, code2);
  assert.equal(rebound.accepted, true);
  assert.equal(rebound.reason, 'rebound');
  assert.equal(String((await store.bindingOf(invitee)).inviter), inviter2);
  const hist = await db.all('SELECT * FROM incentive_binding_history WHERE invitee = ? ORDER BY id', invitee);
  assert.deepEqual(hist.map((h) => h.source), ['accept', 'self_rebind']);

  // 管理台改绑：改回 inviter，future-only（历史保留）
  await service.runAdminAction({
    actor: owner.address.toLowerCase(),
    id: 'binding.rebind',
    fields: { invitee, inviter, reason: '客服改绑' },
  });
  assert.equal(String((await store.bindingOf(invitee)).inviter), inviter);
  const hist2 = await db.all('SELECT * FROM incentive_binding_history WHERE invitee = ? ORDER BY id', invitee);
  assert.equal(hist2[hist2.length - 1].source, 'admin_rebind');

  // 关闭开关后：动作被拒绝
  await service.runAdminAction({
    actor: owner.address.toLowerCase(),
    id: 'settings.save',
    fields: { allow_rebind: false, allow_self_rebind: false },
  });
  await assert.rejects(
    () =>
      service.runAdminAction({
        actor: owner.address.toLowerCase(),
        id: 'binding.rebind',
        fields: { invitee, inviter: inviter2, reason: '关闭后' },
      }),
    /关闭管理台改绑/
  );
  // 恢复默认，避免影响后续用例
  await service.runAdminAction({
    actor: owner.address.toLowerCase(),
    id: 'settings.save',
    fields: { allow_rebind: true, allow_self_rebind: false },
  });
});

test('归因快照：proxy / 自买 / 邀请人即店主 / 邀请人是店员 都被标 excluded', async () => {
  await resetDomain();
  await createPlan('invite_rebate', { title: '基础邀请计划' });
  const inviter = Wallet.createRandom().address.toLowerCase();
  const staffInviter = Wallet.createRandom().address.toLowerCase();
  const invitee = Wallet.createRandom().address.toLowerCase();
  const buyer2 = Wallet.createRandom().address.toLowerCase();
  const buyer3 = Wallet.createRandom().address.toLowerCase();

  await accept(invitee, await mintCode(inviter));
  await accept(buyer2, await mintCode(owner.address.toLowerCase()));
  await accept(buyer3, await mintCode(staffInviter));
  await db.run(
    'INSERT INTO shop_operators (shop_code, address) VALUES (?, ?) ON DUPLICATE KEY UPDATE address = address',
    TEST_SHOP_CODE,
    staffInviter
  );

  const normal = await insertOrder({ buyer: invitee });
  const proxy = await insertOrder({ buyer: invitee, isProxy: true });
  const selfTrade = await insertOrder({ buyer: invitee, seller: invitee });
  const sellerInviter = await insertOrder({ buyer: buyer2 });
  const staff = await insertOrder({ buyer: buyer3 });

  const rows = await db.all(
    'SELECT order_id, state, reason FROM incentive_order_attribution WHERE order_id IN (?, ?, ?, ?, ?) ORDER BY order_id',
    normal,
    proxy,
    selfTrade,
    sellerInviter,
    staff
  );
  const byId = new Map(rows.map((r) => [String(r.order_id), r]));
  assert.equal(String(byId.get(String(normal)).state), 'active');
  assert.equal(String(byId.get(String(proxy)).reason), 'proxy');
  assert.equal(String(byId.get(String(selfTrade)).reason), 'self_trade');
  assert.equal(String(byId.get(String(sellerInviter)).reason), 'inviter_is_seller');
  assert.equal(String(byId.get(String(staff)).reason), 'inviter_is_shop_staff');
});

test('四种计划：返佣/邀请首单奖/新人奖/购物返现按成熟期各计一次', async () => {
  await resetDomain();
  const rebate = await createPlan('invite_rebate');
  const inviteBonus = await createPlan('invite_bonus');
  const welcome = await createPlan('welcome_bonus');
  const cashback = await createPlan('order_cashback');

  const inviter = Wallet.createRandom().address.toLowerCase();
  const invitee = Wallet.createRandom().address.toLowerCase();
  await accept(invitee, await mintCode(inviter));
  // 下单后无绑定/未归因的买家（返现只看自己）
  const walkIn = Wallet.createRandom().address.toLowerCase();

  await insertOrder({ buyer: invitee, priceMicro: 1_000_000 });
  await insertOrder({ buyer: invitee, priceMicro: 2_000_000 });
  await insertOrder({ buyer: walkIn, priceMicro: 1_000_000 });

  await runIncentiveReconcile({ manual: true });

  const rebates = await entriesOf(rebate);
  assert.equal(rebates.length, 2, '返佣每单一条');
  assert.ok(rebates.every((e) => String(e.beneficiary) === inviter));
  assert.equal(String(rebates[0].amount_micro), '50000', '1 USDT * 5% = 0.05 USDT');
  assert.equal(String(rebates[0].base_micro), '1000000');

  const bonusEntries = await entriesOf(inviteBonus);
  assert.equal(bonusEntries.length, 1, '邀请首单奖每个被邀请人只一次');
  assert.equal(String(bonusEntries[0].beneficiary), inviter);

  const welcomeEntries = await entriesOf(welcome);
  assert.equal(welcomeEntries.length, 1, '新人奖每个被邀请人只一次');
  assert.equal(String(welcomeEntries[0].beneficiary), invitee);

  const cashEntries = await entriesOf(cashback);
  assert.equal(cashEntries.length, 3, '返现对每笔终局订单（含无邀请买家）');
  assert.ok(cashEntries.some((e) => String(e.beneficiary) === walkIn));

  // 幂等：再跑一轮不会重复计佣
  await runIncentiveReconcile({ manual: true });
  assert.equal((await entriesOf(rebate)).length, 2);
  assert.equal((await entriesOf(inviteBonus)).length, 1);
});

test('预算不足：条目停在该订单不推进水位；追加预算后下一轮补上', async () => {
  await resetDomain();
  const planId = await createPlan('invite_rebate', { budgetMicro: '0.001', title: '预算测试' });
  const inviter = Wallet.createRandom().address.toLowerCase();
  const invitee = Wallet.createRandom().address.toLowerCase();
  await accept(invitee, await mintCode(inviter));
  await insertOrder({ buyer: invitee, priceMicro: 1_000_000 }); // 奖励 50000 > 预算 1000

  await runIncentiveReconcile({ manual: true });
  assert.equal((await entriesOf(planId)).length, 0, '预算不足不得写条目');
  const scan = await db.get('SELECT scanned_to FROM incentive_version_scan WHERE plan_id = ?', planId);
  assert.ok(scan, '版本水位行存在');

  await service.runAdminAction({
    actor: owner.address.toLowerCase(),
    id: 'plan.budget',
    fields: { planId, amount: '1' }, // 1 BTY = 1000000 微
  });
  await runIncentiveReconcile({ manual: true });
  assert.equal((await entriesOf(planId)).length, 1, '追加预算后应补上');
});

test('结算：可结算额生成结算单；取消释放；链上核验通过才 paid', async () => {
  await resetDomain();
  const planId = await createPlan('invite_rebate');
  const inviter = Wallet.createRandom().address.toLowerCase();
  const invitee = Wallet.createRandom().address.toLowerCase();
  await accept(invitee, await mintCode(inviter));
  await insertOrder({ buyer: invitee, priceMicro: 1_000_000 });
  await runIncentiveReconcile({ manual: true });

  const claimable = await store.claimableOf({ planId, beneficiary: inviter, currency: 'BTY' });
  assert.equal(claimable, 50_000n);

  const claim = await service.runUserAction({ user: inviter, id: `claim.${planId}`, fields: {} });
  assert.match(claim.message, /结算单/);
  assert.equal(await store.claimableOf({ planId, beneficiary: inviter, currency: 'BTY' }), 0n);
  const pend = await store.pendingPayouts();
  assert.equal(pend.length, 1);
  const payoutId = Number(pend[0].id);

  // 链上核验（注入假 RPC）：原生 BTY 金额 = 微单位 × 1e12
  const amountWei = (50_000n * 10n ** 12n).toString(16);
  const goodRpc = async (method) => {
    if (method === 'eth_blockNumber') return '0xd0';
    if (method === 'eth_getTransactionByHash') {
      return { from: owner.address.toLowerCase(), to: inviter.toLowerCase(), value: `0x${amountWei}`, blockNumber: '0xc0' };
    }
    return { status: '0x1', blockNumber: '0xc0', logs: [] };
  };
  const payout = await store.getPayout(payoutId);
  const plan = (await store.loadPlans()).find((p) => p.id === planId);
  const okVerify = await verifyPayoutTx({
    payout,
    plan,
    txHash: `0x${'11'.repeat(32)}`,
    owner: owner.address.toLowerCase(),
    rpc: goodRpc,
  });
  assert.equal(okVerify.ok, true);
  const wrongFrom = await verifyPayoutTx({
    payout,
    plan,
    txHash: `0x${'11'.repeat(32)}`,
    owner: Wallet.createRandom().address.toLowerCase(),
    rpc: goodRpc,
  });
  assert.equal(wrongFrom.ok, false);

  await store.markPayoutPaid({ id: payoutId, txHash: `0x${'11'.repeat(32)}`, confirmedBy: owner.address.toLowerCase() });
  const paid = await store.getPayout(payoutId);
  assert.equal(String(paid.status), 'paid');

  // 取消路径：再来一单 → 结算 → 取消 → 条目回可结算
  // 第二轮订单的终局时刻必须晚于上一轮对账水位（生产里 updated_at 单调；测试回填要留出余量）
  await insertOrder({ buyer: invitee, priceMicro: 2_000_000, updatedDaysAgo: 7 + 1 / 1440 });
  await runIncentiveReconcile({ manual: true });
  await service.runUserAction({ user: inviter, id: `claim.${planId}`, fields: {} });
  const pending2 = await store.pendingPayouts();
  assert.equal(pending2.length, 1);
  await service.runAdminAction({
    actor: owner.address.toLowerCase(),
    id: 'payout.cancel',
    fields: { payoutId: String(pending2[0].id), reason: '测试取消' },
  });
  assert.equal(await store.claimableOf({ planId, beneficiary: inviter, currency: 'BTY' }), 100_000n);
});

test('管理面：host 有写动作、staff 只读；记录 7 种且带筛选声明', async () => {
  await resetDomain();
  await createPlan('invite_rebate');
  const hostView = await (await import('../src/incentives/present.js')).adminView({ isHost: true });
  assert.ok(hostView.actions.length > 0);
  const staffView = await (await import('../src/incentives/present.js')).adminView({ isHost: false });
  assert.equal(staffView.actions.length, 0, 'staff 只读');
  assert.deepEqual(
    hostView.records.map((r) => r.kind),
    ['plans', 'ledger', 'payouts', 'bindings', 'binding_history', 'codes', 'events']
  );
  for (const kind of hostView.records.map((r) => r.kind)) {
    const page = await (await import('../src/incentives/present.js')).adminRecordsView({ kind, query: {} });
    assert.equal(page.schema, 1);
    assert.ok(Array.isArray(page.rows));
    assert.ok(page.rows.length <= 20);
  }
  // 协议自校验
  const { assertProtocol } = await import('../src/incentives/protocol.js');
  assertProtocol('admin', hostView);
});

test('归因改绑只影响之后创建的订单（旧归因不变，新单按新邀请人）', async () => {
  await resetDomain();
  const planId = await createPlan('invite_rebate');
  const inviterA = Wallet.createRandom().address.toLowerCase();
  const inviterB = Wallet.createRandom().address.toLowerCase();
  const invitee = Wallet.createRandom().address.toLowerCase();
  await accept(invitee, await mintCode(inviterA));
  const oldOrder = await insertOrder({ buyer: invitee, priceMicro: 1_000_000 });
  await service.runAdminAction({
    actor: owner.address.toLowerCase(),
    id: 'binding.rebind',
    fields: { invitee, inviter: inviterB, reason: '改绑测试' },
  });
  const newOrder = await insertOrder({ buyer: invitee, priceMicro: 1_000_000 });
  await runIncentiveReconcile({ manual: true });
  const rows = await db.all('SELECT order_id, beneficiary FROM incentive_entries WHERE plan_id = ? ORDER BY order_id', planId);
  const byOrder = new Map(rows.map((r) => [Number(r.order_id), String(r.beneficiary)]));
  assert.equal(byOrder.get(oldOrder), inviterA);
  assert.equal(byOrder.get(newOrder), inviterB);
});

test('链上核验：ERC20 结算单按 Transfer 日志精确匹配资产/收款方/金额/出金地址', async () => {
  await resetDomain();
  const token = '0x5555555555555555555555555555555555555555';
  await db.run(
    `INSERT INTO payment_tokens (address, symbol, decimals, mode, fixed_usdt_micro_per_token)
     VALUES (?, 'USDC', 6, 'fixed', '1000000')
     ON DUPLICATE KEY UPDATE address = address`,
    token
  );
  const planId = await createPlan('invite_rebate', { currency: 'USDT', budgetMicro: '100', title: 'USDT 计划' });
  const plans = await store.loadPlans();
  const plan = plans.find((p) => p.id === planId);
  assert.equal(plan.currency, 'USDT');
  assert.equal(plan.payoutToken, token);

  const inviter = Wallet.createRandom().address.toLowerCase();
  const amountMicro = 500_000n;
  const payout = { beneficiary: inviter, amount_micro: amountMicro.toString() };
  const topicFrom = `0x${'0'.repeat(24)}${owner.address.toLowerCase().slice(2)}`;
  const topicTo = `0x${'0'.repeat(24)}${inviter.slice(2)}`;
  const transferTopic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const data = `0x${amountMicro.toString(16).padStart(64, '0')}`;
  const rpc = async (method) => {
    if (method === 'eth_blockNumber') return '0xd0';
    if (method === 'eth_getTransactionByHash') {
      return { from: owner.address.toLowerCase(), to: token, value: '0x0', blockNumber: '0xc0' };
    }
    return {
      status: '0x1',
      blockNumber: '0xc0',
      logs: [{ address: token, topics: [transferTopic, topicFrom, topicTo], data }],
    };
  };
  const ok = await verifyPayoutTx({ payout, plan, txHash: `0x${'22'.repeat(32)}`, owner: owner.address.toLowerCase(), rpc });
  assert.equal(ok.ok, true, ok.message);

  const wrongAmount = await verifyPayoutTx({
    payout,
    plan,
    txHash: `0x${'22'.repeat(32)}`,
    owner: owner.address.toLowerCase(),
    rpc: async (method) => {
      if (method === 'eth_blockNumber') return '0xd0';
      if (method === 'eth_getTransactionByHash') return { from: owner.address.toLowerCase(), to: token, value: '0x0', blockNumber: '0xc0' };
      return { status: '0x1', blockNumber: '0xc0', logs: [{ address: token, topics: [transferTopic, topicFrom, topicTo], data: `0x${(amountMicro + 1n).toString(16).padStart(64, '0')}` }] };
    },
  });
  assert.equal(wrongAmount.ok, false);
});

test('管理面展示：80 字标题/500 字说明/多行原因不会撑爆协议；原因落库前单行化', async () => {
  await resetDomain();
  const title = '标'.repeat(80);
  const notice = '说'.repeat(250) + '\n' + '明'.repeat(249);
  const planId = await createPlan('invite_rebate', { title, notice });
  const inviter = Wallet.createRandom().address.toLowerCase();
  const inviter2 = Wallet.createRandom().address.toLowerCase();
  const invitee = Wallet.createRandom().address.toLowerCase();
  await accept(invitee, await mintCode(inviter));
  await service.runAdminAction({
    actor: owner.address.toLowerCase(),
    id: 'binding.rebind',
    fields: { invitee, inviter: inviter2, reason: '第一行\n第二行\t第三行' },
  });

  const present = await import('../src/incentives/present.js');
  const { assertProtocol } = await import('../src/incentives/protocol.js');
  const admin = await present.adminView({ isHost: true });
  assertProtocol('admin', admin);
  const root = await present.rootView();
  assertProtocol('root', root);
  assert.equal(root.plans[0].title, title, '计划标题保留完整 80 字');
  const history = await present.adminRecordsView({ kind: 'binding_history', query: {} });
  assertProtocol('records', history);
  const reasonCell = history.rows[0][5];
  assert.equal(reasonCell.type, 'text');
  assert.ok(!/[\n\r\t]/.test(reasonCell.value), '改绑原因不得把换行/制表带进协议 text 值');
  assert.equal(reasonCell.value, '第一行 第二行 第三行');
});

test('预算不足停止该计划后续版本；追加预算后按版本顺序补记', async () => {
  await resetDomain();
  const planId = await createPlan('invite_rebate', { budgetMicro: '0.001', title: '跨版本预算' });
  const inviter = Wallet.createRandom().address.toLowerCase();
  const invitee = Wallet.createRandom().address.toLowerCase();
  await accept(invitee, await mintCode(inviter));
  await insertOrder({ buyer: invitee, priceMicro: 1_000_000 }); // v1 应得 50000 > 预算 1000

  await service.runAdminAction({ actor: owner.address.toLowerCase(), id: `plan.edit.${planId}`, fields: {} });
  const plan = (await store.loadPlans()).find((p) => p.id === planId);
  assert.equal(plan.versions.length, 2);
  const orderV2 = await insertOrder({ buyer: invitee, priceMicro: 10_000, createdDaysAgo: 0, updatedDaysAgo: 8 }); // v2 应得 500

  await runIncentiveReconcile({ manual: true });
  assert.equal((await entriesOf(planId)).length, 0, 'v1 预算不足时 v2 不得插队花预算');

  await service.runAdminAction({
    actor: owner.address.toLowerCase(),
    id: 'plan.budget',
    fields: { planId, amount: '1' },
  });
  await runIncentiveReconcile({ manual: true });
  const rows = await entriesOf(planId);
  assert.equal(rows.length, 2, '追加预算后 v1/v2 各记一条');
  assert.ok(rows.some((r) => Number(r.order_id) === Number(orderV2)), 'v2 订单应记入');
});

test('改绑保留冻结状态；冻结只作用于当前绑定归因，不连坐旧邀请人的已创建订单', async () => {
  await resetDomain();
  const planId = await createPlan('invite_rebate', { title: '冻结归因' });
  const inviterA = Wallet.createRandom().address.toLowerCase();
  const inviterB = Wallet.createRandom().address.toLowerCase();
  const invitee = Wallet.createRandom().address.toLowerCase();
  await accept(invitee, await mintCode(inviterA));
  const oldOrder = await insertOrder({ buyer: invitee, priceMicro: 1_000_000 });

  await service.runAdminAction({ actor: owner.address.toLowerCase(), id: 'binding.freeze', fields: { invitee, reason: '风控' } });
  await service.runAdminAction({
    actor: owner.address.toLowerCase(),
    id: 'binding.rebind',
    fields: { invitee, inviter: inviterB, reason: '改绑后仍冻结' },
  });
  const frozen = await store.bindingOf(invitee);
  assert.equal(frozen.inviter, inviterB);
  assert.equal(frozen.state, 'frozen', '改绑不得顺手解除冻结');
  assert.equal(frozen.frozenReason, '风控');

  const newOrder = await insertOrder({ buyer: invitee, priceMicro: 2_000_000 });
  await runIncentiveReconcile({ manual: true });
  let rows = await entriesOf(planId);
  assert.equal(rows.length, 1, '旧归因订单照常计佣；新冻结归因订单跳过');
  assert.equal(Number(rows[0].order_id), Number(oldOrder));
  assert.equal(String(rows[0].beneficiary), inviterA);
  assert.ok(!rows.some((r) => Number(r.order_id) === Number(newOrder)));

  await service.runAdminAction({ actor: owner.address.toLowerCase(), id: 'binding.unfreeze', fields: { invitee } });
  await runIncentiveReconcile({ manual: true });
  rows = await entriesOf(planId);
  assert.equal(rows.length, 1, '冻结期间已跳过的订单不补发');
});

test('记录状态筛选在 SQL 内过滤：最新页全不匹配时仍能取到更早的匹配记录', async () => {
  await resetDomain();
  const planId = await createPlan('invite_rebate', { title: '分页筛选' });
  const inviter = Wallet.createRandom().address.toLowerCase();
  const invitee = Wallet.createRandom().address.toLowerCase();
  await accept(invitee, await mintCode(inviter));
  for (let i = 0; i < 25; i += 1) await insertOrder({ buyer: invitee, priceMicro: 1_000_000 });
  await runIncentiveReconcile({ manual: true });
  const all = await entriesOf(planId);
  assert.equal(all.length, 25);
  const voidIds = all.slice(0, 5).map((r) => Number(r.id));
  await db.run(
    `UPDATE incentive_entries SET voided_at = CURRENT_TIMESTAMP(3), void_reason = '测试作废' WHERE id IN (${voidIds.map(() => '?').join(',')})`,
    ...voidIds
  );
  const voided = await store.listEntries({ planId, state: 'voided', limit: 10 });
  assert.equal(voided.rows.length, 5, '最早 5 条已作废，状态筛选必须穿过最新 20 条找它们');
  const claimable = await store.listEntries({ planId, state: 'claimable', limit: 10 });
  assert.equal(claimable.rows.length, 10);
  assert.ok(claimable.nextCursor, '还有更多可结算记录');
});

test('管理输入边界：非法地址/超精度金额/低于已用的预算均为可读业务错误；settings 部分提交保留另一开关', async () => {
  await resetDomain();
  const planId = await createPlan('invite_rebate', { title: '输入边界' });
  const inviter = Wallet.createRandom().address.toLowerCase();
  const invitee = Wallet.createRandom().address.toLowerCase();
  await accept(invitee, await mintCode(inviter));
  await insertOrder({ buyer: invitee, priceMicro: 1_000_000 });
  await runIncentiveReconcile({ manual: true });

  await assert.rejects(
    () => service.runAdminAction({ actor: owner.address.toLowerCase(), id: 'binding.rebind', fields: { invitee, inviter: '0x123', reason: '坏地址' } }),
    (e) => e.userMessage === '邀请人地址格式非法'
  );
  await assert.rejects(
    () => service.runAdminAction({ actor: owner.address.toLowerCase(), id: 'plan.budget', fields: { planId, amount: '0.001' } }),
    (e) => /不能低于已使用金额/.test(e.userMessage || '')
  );
  await assert.rejects(
    () =>
      service.runAdminAction({
        actor: owner.address.toLowerCase(),
        id: 'plan.create.invite_bonus',
        fields: { currency: 'BTY', budgetMicro: '1', title: '超精度', bonusMicro: '9'.repeat(39), vestingDays: '7' },
      }),
    (e) => /金额格式非法/.test(e.userMessage || '')
  );

  await service.runAdminAction({ actor: owner.address.toLowerCase(), id: 'settings.save', fields: { allow_self_rebind: true } });
  const settings = await store.getSettings();
  assert.equal(settings.allowRebind, true, '只提交 allow_self_rebind 不得把 allow_rebind 关掉');
  assert.equal(settings.allowSelfRebind, true);
});

test('仅首单计佣：同一被邀请人两笔订单只记首笔', async () => {
  await resetDomain();
  const planId = await createPlan('invite_rebate', { title: '仅首单', firstOrderOnly: true });
  const inviter = Wallet.createRandom().address.toLowerCase();
  const invitee = Wallet.createRandom().address.toLowerCase();
  await accept(invitee, await mintCode(inviter));
  await insertOrder({ buyer: invitee, priceMicro: 1_000_000 });
  await insertOrder({ buyer: invitee, priceMicro: 2_000_000 });
  await runIncentiveReconcile({ manual: true });
  assert.equal((await entriesOf(planId)).length, 1, '仅首笔终局订单计佣');
});

test('并发接受同一邀请人：唯一键冲突被吸收为幂等结果，不返回 500', async () => {
  await resetDomain();
  await createPlan('invite_rebate', { title: '并发接受' });
  const inviter = Wallet.createRandom().address.toLowerCase();
  const invitee = Wallet.createRandom().address.toLowerCase();
  const code = await mintCode(inviter);
  const results = await Promise.allSettled([accept(invitee, code), accept(invitee, code)]);
  assert.ok(
    results.every((r) => r.status === 'fulfilled'),
    `并发接受不应抛错：${JSON.stringify(results.map((r) => (r.status === 'rejected' ? String(r.reason?.message || r.reason) : 'ok')))}`
  );
  const accepted = results.filter((r) => r.status === 'fulfilled' && r.value.accepted).length;
  assert.ok(accepted >= 1);
  assert.equal(String((await store.bindingOf(invitee)).inviter), inviter);
});
