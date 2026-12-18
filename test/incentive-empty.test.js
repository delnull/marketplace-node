/**
 * 没有计划的新节点：公开根 / /me / 管理面都必须仍然返回**合法协议形状**。
 * 特别是管理面的记录筛选不能声明空 options 的 select（协议要求 select 至少一个选项）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Wallet } from 'ethers';
import { assertOk, login, makeCtx } from './setup.mjs';

const ctx = await makeCtx();
const { app, request, owner } = ctx;
const { validateSubject } = await import('../src/incentives/protocol.js');

test('空计划节点：公开根合法、capabilities 无 invite', async () => {
  const res = await request(app).get('/api/incentives').expect(200);
  assertOk(res);
  assert.deepEqual(res.body.data.plans, []);
  assert.equal(res.body.data.capabilities.includes('invite'), false);
  assert.doesNotThrow(() => validateSubject('root', res.body.data));
});

test('空计划节点：/me 合法（无邀请码/动作/参与）', async () => {
  const user = Wallet.createRandom();
  const session = await login(ctx, user);
  const res = await request(app).get('/api/incentives/me').set('Authorization', `Bearer ${session.token}`).expect(200);
  assertOk(res);
  assert.deepEqual(res.body.data.participations, []);
  assert.deepEqual(res.body.data.inviteCodes, []);
  assert.doesNotThrow(() => validateSubject('me', res.body.data));
});

test('空计划节点：管理面必备且合法（无空 options 的筛选）', async () => {
  const session = await login(ctx, owner);
  const admin = await request(app)
    .get('/api/incentives/admin')
    .set('Authorization', `Bearer ${session.token}`)
    .expect(200);
  assertOk(admin);
  assert.doesNotThrow(() => validateSubject('admin', admin.body.data));
  assert.ok(admin.body.data.actions.some((a) => a.id.startsWith('plan.create.')));
  const plans = await request(app)
    .get('/api/incentives/admin/records/plans')
    .set('Authorization', `Bearer ${session.token}`)
    .expect(200);
  assertOk(plans);
  assert.equal(plans.body.data.rows.length, 0);
  assert.doesNotThrow(() => validateSubject('records', plans.body.data));
});

test('空计划节点：邀请预览/接受如实返回 unavailable，而不是 500', async () => {
  const preview = await request(app).get('/api/incentives/invite/preview?code=NOTREAL').expect(200);
  assertOk(preview);
  assert.equal(preview.body.data.acceptable, false);
  assert.doesNotThrow(() => validateSubject('preview', preview.body.data));
});
