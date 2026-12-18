/**
 * 激励协议 v1 的 HTTP 面：公开根、/me、邀请预览/接受、记录、管理面必备端点与审计。
 * domain 细节见 incentive-ledger.test.js。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Wallet } from 'ethers';
import { assertOk, login, makeCtx } from './setup.mjs';

const ctx = await makeCtx();
const { app, request, db, owner } = ctx;
const { validateSubject } = await import('../src/incentives/protocol.js');
const store = await import('../src/incentives/store.js');
const service = await import('../src/incentives/service.js');

const inviter = Wallet.createRandom();

async function createBasePlan() {
  await service.runAdminAction({
    actor: owner.address.toLowerCase(),
    id: 'plan.create.invite_rebate',
    fields: {
      currency: 'BTY',
      budgetMicro: '100',
      title: 'HTTP 邀请返佣',
      notice: '',
      base: 'goods',
      rateBps: '500',
      minOrderMicro: '0',
      capPerOrderMicro: '',
      capPerInviterMicro: '',
      vestingDays: '7',
      startAt: '',
      endAt: '',
      minClaimMicro: '0',
    },
  });
}

test('公开根：schema/capabilities/plans 合法；/api/shop 带激励摘要；缓存头为公开只读', async () => {
  assert.equal((await store.loadPlans()).length, 0);
  await createBasePlan();
  const res = await request(app).get('/api/incentives').expect(200);
  assertOk(res);
  assert.equal(res.body.data.schema, 1);
  assert.ok(res.body.data.capabilities.includes('me'));
  assert.ok(res.body.data.capabilities.includes('invite'));
  assert.doesNotThrow(() => validateSubject('root', res.body.data));
  assert.match(String(res.headers['cache-control']), /public/);

  const shop = await request(app).get('/api/shop').expect(200);
  assertOk(shop);
  assert.equal(shop.body.data.incentives.schema, 1);
  assert.equal(shop.body.data.incentives.planCount, 1);
  assert.equal(shop.body.data.incentives.activePlanCount, 1);
});

test('/me：无 token 401；登录后形状合法，并声明生成邀请码动作', async () => {
  await request(app).get('/api/incentives/me').expect(401);
  const session = await login(ctx, inviter);
  const res = await request(app).get('/api/incentives/me').set('Authorization', `Bearer ${session.token}`).expect(200);
  assertOk(res);
  assert.doesNotThrow(() => validateSubject('me', res.body.data));
  assert.ok(res.body.data.actions.some((a) => a.id === 'invite.code.create'));

  const act = await request(app)
    .post('/api/incentives/actions/invite.code.create')
    .set('Authorization', `Bearer ${session.token}`)
    .send({ fields: {} })
    .expect(200);
  assertOk(act);
  const code = await store.activeCodeOf(inviter.address);
  assert.ok(code);
  const me2 = await request(app).get('/api/incentives/me').set('Authorization', `Bearer ${session.token}`).expect(200);
  assert.equal(me2.body.data.inviteCodes.length, 1);
  assert.equal(me2.body.data.inviteCodes[0].code, String(code.code));
});

test('邀请预览：匿名可用；非法码返回 acceptable=false；接受需要登录', async () => {
  const code = await store.activeCodeOf(inviter.address);
  const preview = await request(app).get(`/api/incentives/invite/preview?code=${code.code}`).expect(200);
  assertOk(preview);
  assert.equal(preview.body.data.acceptable, true);
  assert.doesNotThrow(() => validateSubject('preview', preview.body.data));

  const bad = await request(app).get('/api/incentives/invite/preview?code=NOTACODE').expect(200);
  assertOk(bad);
  assert.equal(bad.body.data.acceptable, false);
  assert.equal(bad.body.data.reason, 'invalid');

  await request(app).post('/api/incentives/invite/accept').send({ code: code.code }).expect(401);

  const invitee = Wallet.createRandom();
  const inviteeSession = await login(ctx, invitee);
  const accepted = await request(app)
    .post('/api/incentives/invite/accept')
    .set('Authorization', `Bearer ${inviteeSession.token}`)
    .send({ code: code.code })
    .expect(200);
  assertOk(accepted);
  assert.equal(accepted.body.data.accepted, true);
  assert.equal(String((await store.bindingOf(invitee.address)).inviter), inviter.address.toLowerCase());
});

test('管理面必备：匿名 401、非管理员 403、host 可读并保存设置（写审计）', async () => {
  await request(app).get('/api/incentives/admin').expect(401);

  const buyer = Wallet.createRandom();
  const buyerSession = await login(ctx, buyer);
  await request(app)
    .get('/api/incentives/admin')
    .set('Authorization', `Bearer ${buyerSession.token}`)
    .expect(403);

  const ownerSession = await login(ctx, owner);
  const admin = await request(app)
    .get('/api/incentives/admin')
    .set('Authorization', `Bearer ${ownerSession.token}`)
    .expect(200);
  assertOk(admin);
  assert.doesNotThrow(() => validateSubject('admin', admin.body.data));
  assert.ok(admin.body.data.actions.some((a) => a.id === 'settings.save'));

  // 计划记录页形状
  const plans = await request(app)
    .get('/api/incentives/admin/records/plans')
    .set('Authorization', `Bearer ${ownerSession.token}`)
    .expect(200);
  assertOk(plans);
  assert.doesNotThrow(() => validateSubject('records', plans.body.data));
  assert.equal(plans.body.data.rows.length, 1);

  // 写设置 + 审计
  const save = await request(app)
    .post('/api/incentives/admin/actions/settings.save')
    .set('Authorization', `Bearer ${ownerSession.token}`)
    .send({ fields: { allow_rebind: true, allow_self_rebind: true } })
    .expect(200);
  assertOk(save);
  const settings = await store.getSettings();
  assert.equal(settings.allowSelfRebind, true);
  const audit = await db.get("SELECT * FROM audit_logs WHERE action = 'incentive.settings.save' ORDER BY id DESC LIMIT 1");
  assert.ok(audit, '管理动作必须写审计');
  assert.equal(String(audit.actor_role), 'host');
  assert.equal(audit.shop_code, null);

  // 非管理员不能执行写动作（hostOnly 兜底）
  await request(app)
    .post('/api/incentives/admin/actions/settings.save')
    .set('Authorization', `Bearer ${buyerSession.token}`)
    .send({ fields: { allow_rebind: false, allow_self_rebind: false } })
    .expect(403);

  // 关掉自助改绑，避免影响其他测试文件？本文件内结束即可。
  await service.runAdminAction({
    actor: owner.address.toLowerCase(),
    id: 'settings.save',
    fields: { allow_rebind: true, allow_self_rebind: false },
  });
});

test('未知动作 / 非法记录类型：业务失败而不是 500', async () => {
  const ownerSession = await login(ctx, owner);
  const unknown = await request(app)
    .post('/api/incentives/admin/actions/nope.nope')
    .set('Authorization', `Bearer ${ownerSession.token}`)
    .send({ fields: {} })
    .expect(404);
  assert.notEqual(unknown.body.code, 0);

  const badKind = await request(app)
    .get('/api/incentives/admin/records/nope')
    .set('Authorization', `Bearer ${ownerSession.token}`)
    .expect(404);
  assert.notEqual(badKind.body.code, 0);
});

test('管理面边界：长标题/长说明仍是合法 admin；预期业务拒绝返回 400 可读消息而不是 500', async () => {
  const ownerSession = await login(ctx, owner);
  const longTitle = '标'.repeat(80);
  const longNotice = '说'.repeat(499) + '明';
  await service.runAdminAction({
    actor: owner.address.toLowerCase(),
    id: 'plan.create.invite_bonus',
    fields: { currency: 'BTY', budgetMicro: '10', title: longTitle, notice: longNotice, bonusMicro: '0.5', vestingDays: '7' },
  });
  const admin = await request(app)
    .get('/api/incentives/admin')
    .set('Authorization', `Bearer ${ownerSession.token}`)
    .expect(200);
  assertOk(admin);
  assert.doesNotThrow(() => validateSubject('admin', admin.body.data));
  const planId = (await store.loadPlans()).find((p) => p.latest?.config?.title === longTitle)?.id;
  assert.ok(planId);

  // 低于已用预算：store 的预期拒绝必须映射为 400 + 可读消息，而不是 500
  await db.run('UPDATE incentive_budget SET used_micro = 2000000 WHERE plan_id = ?', planId);
  const low = await request(app)
    .post('/api/incentives/admin/actions/plan.budget')
    .set('Authorization', `Bearer ${ownerSession.token}`)
    .send({ fields: { planId, amount: '1' } });
  assert.equal(low.status, 400);
  assert.notEqual(low.body.code, 0);
  assert.match(String(low.body.message), /不能低于已使用金额/);

  // 非法地址：入口校验而不是把坏地址写进绑定
  const badAddr = await request(app)
    .post('/api/incentives/admin/actions/binding.rebind')
    .set('Authorization', `Bearer ${ownerSession.token}`)
    .send({ fields: { invitee: '0x123', inviter: '0x456', reason: '坏地址' } });
  assert.equal(badAddr.status, 400);
  assert.match(String(badAddr.body.message), /格式非法/);
});

test('健康读数（节点管理员完整模式）包含激励对账状态', async () => {
  const ownerSession = await login(ctx, owner);
  const res = await request(app)
    .get('/healthz?full=1')
    .set('Authorization', `Bearer ${ownerSession.token}`)
    .expect(200);
  assertOk(res);
  assert.ok(res.body.data.incentives, 'full 健康读数必须包含 incentives');
  assert.equal(typeof res.body.data.incentives.running, 'boolean');
});
