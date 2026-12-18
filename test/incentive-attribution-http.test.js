/**
 * 归因接线（HTTP 路径）：草稿创建事务必须为有绑定的买家写入不可变归因快照；
 * 邀请预览支持可选 Bearer 个性化（登录后能看到"当前邀请人/自助改绑"后果）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Wallet } from 'ethers';
import { assertOk, login, makeCtx, productPayload, shopRef } from './setup.mjs';

const ctx = await makeCtx();
const { app, request, db, owner } = ctx;
const store = await import('../src/incentives/store.js');
const service = await import('../src/incentives/service.js');

const planFields = {
  currency: 'BTY',
  budgetMicro: '100',
  title: '归因接线计划',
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
};

async function mintCode(inviter) {
  await service.runUserAction({ user: inviter, id: 'invite.code.create', fields: {} });
  return String((await store.activeCodeOf(inviter)).code);
}

test('草稿创建：有绑定的买家写入 active 归因快照；归因与订单同事务落库', async () => {
  await service.runAdminAction({ actor: owner.address.toLowerCase(), id: 'plan.create.invite_rebate', fields: planFields });
  const inviter = Wallet.createRandom();
  const buyer = Wallet.createRandom();
  const code = await mintCode(inviter.address);
  await service.acceptInvite({ user: buyer.address, code });

  // 店主上架商品
  const ownerSession = await login(ctx, owner);
  const created = await request(app)
    .post('/api/products')
    .set('Authorization', `Bearer ${ownerSession.token}`)
    .set('X-Mk-Shop', shopRef.value)
    .send(productPayload({ kind: 'physical', priceCurrency: 'BTY', priceMicro: 1_000_000 }))
    .expect(200);
  assertOk(created);
  const slug = created.body.data.slug;

  // 买家建草稿
  const buyerSession = await login(ctx, buyer);
  const draft = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${buyerSession.token}`)
    .send({ productSlug: slug })
    .expect(200);
  assertOk(draft);
  const orderNo = draft.body.data.id;
  const order = await db.get('SELECT id FROM orders WHERE order_no = ?', orderNo);
  assert.ok(order, '订单行应存在');
  const attr = await db.get('SELECT * FROM incentive_order_attribution WHERE order_id = ?', order.id);
  assert.ok(attr, '有绑定的买家必须写归因快照');
  assert.equal(String(attr.state), 'active');
  assert.equal(String(attr.inviter), inviter.address.toLowerCase());
});

test('邀请预览：匿名可用；带登录 Bearer 时个性化当前邀请人与自助改绑后果', async () => {
  const inviterA = Wallet.createRandom();
  const inviterB = Wallet.createRandom();
  const buyer = Wallet.createRandom();
  const codeA = await mintCode(inviterA.address);
  const codeB = await mintCode(inviterB.address);
  await service.acceptInvite({ user: buyer.address, code: codeA });

  const anonymous = await request(app).get(`/api/incentives/invite/preview?code=${codeB}`).expect(200);
  assertOk(anonymous);
  assert.equal(anonymous.body.data.acceptable, true);

  const buyerSession = await login(ctx, buyer);
  const blocked = await request(app)
    .get(`/api/incentives/invite/preview?code=${codeB}`)
    .set('Authorization', `Bearer ${buyerSession.token}`)
    .expect(200);
  assertOk(blocked);
  assert.equal(blocked.body.data.acceptable, false, '默认关闭自助改绑：已绑定他人时不可接受');
  assert.equal(blocked.body.data.reason, 'bound_other');

  await service.runAdminAction({
    actor: owner.address.toLowerCase(),
    id: 'settings.save',
    fields: { allow_rebind: true, allow_self_rebind: true },
  });
  const personalized = await request(app)
    .get(`/api/incentives/invite/preview?code=${codeB}`)
    .set('Authorization', `Bearer ${buyerSession.token}`)
    .expect(200);
  assertOk(personalized);
  assert.equal(personalized.body.data.acceptable, true);
  assert.equal(personalized.body.data.reason, 'rebind');
  assert.ok(personalized.body.data.facts.some((f) => f.label === '当前邀请人'));
  assert.ok(personalized.body.data.confirmFacts.some((f) => f.label === '影响范围'));

  const accepted = await request(app)
    .post('/api/incentives/invite/accept')
    .set('Authorization', `Bearer ${buyerSession.token}`)
    .send({ code: codeB })
    .expect(200);
  assert.equal(accepted.body.data.accepted, true);
  assert.equal(accepted.body.data.reason, 'rebound');
  assert.equal(String((await store.bindingOf(buyer.address)).inviter), inviterB.address.toLowerCase());

  await service.runAdminAction({
    actor: owner.address.toLowerCase(),
    id: 'settings.save',
    fields: { allow_rebind: true, allow_self_rebind: false },
  });
});
