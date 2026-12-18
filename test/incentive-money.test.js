/**
 * 订单金额内核（src/orderMoney.js）：买家退款/店主净得/标价币种净额的唯一实现。
 * 这些值同时驱动订单 DTO、卖家流水、统计与激励计佣；公式分叉会让返佣基数与流水对不上。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
// 只为副作用：本进程库名必须先于任何 src 模块生效（orderMoney/stats 会 import db/config）
import './setup.mjs';
import {
  buyerRefundWeiOf,
  buyerRefundPriceMicroOfRow,
  readWei,
  refundPriceMicroOfRow,
  sellerNetPriceMicroOfRow,
  sellerNetWeiOf,
} from '../src/orderMoney.js';
import { refundPriceMicroOfRow as refundFromStats } from '../src/stats.js';

const NATIVE = '0x0000000000000000000000000000000000000000';
const TOKEN = '0x4444444444444444444444444444444444444444';

function row(over = {}) {
  return {
    amount_wei: '100',
    refunded_amount_wei: '0',
    claim_paid_wei: '0',
    stake_paid_wei: '0',
    price_currency: 'USDT',
    price_micro: '1000000',
    shipping_fee_micro: '0',
    payment_token: NATIVE,
    payment_symbol: 'BTY',
    payment_decimals: 18,
    bty_usdt_rate: '1.0000000000',
    token_usdt_micro_per_token: '0',
    ...over,
  };
}

test('原生单：买家退款 = 累计受偿 − 保证金赔付；店主净得 = 毛额 − 买家退款', () => {
  const r = row({
    amount_wei: '1000000000000000000',
    refunded_amount_wei: '300000000000000000',
    stake_paid_wei: '100000000000000000',
  });
  assert.equal(buyerRefundWeiOf(r), '200000000000000000');
  assert.equal(sellerNetWeiOf(r), '800000000000000000');
  // USDT 定价、原生支付、锁定汇率 1 ⇒ 微 USDT 与 wei 的关系是 /1e12
  assert.equal(buyerRefundPriceMicroOfRow(r), 200_000n);
  assert.equal(sellerNetPriceMicroOfRow(r), 800_000n);
});

test('ERC20 单：买家退款 = 累计受偿 − 提货赔付；读不到任一列 ⇒ null（不是 0）', () => {
  const r = row({
    amount_wei: '100000000',
    payment_token: TOKEN,
    payment_decimals: 6,
    token_usdt_micro_per_token: '1000000',
    refunded_amount_wei: '30000000',
    claim_paid_wei: '5000000',
  });
  assert.equal(buyerRefundWeiOf(r), '25000000');
  assert.equal(sellerNetWeiOf(r), '75000000');
  assert.equal(buyerRefundPriceMicroOfRow(r), 25000000n);
  assert.equal(sellerNetPriceMicroOfRow(r), 75000000n);
  assert.equal(buyerRefundWeiOf(row({ refunded_amount_wei: null })), null);
});

test('BTY 定价：店主净得按 1 微 = 1e12 wei 精确折算（无汇率腿）', () => {
  const r = row({
    price_currency: 'BTY',
    amount_wei: (1_000_000n * 10n ** 12n).toString(),
    refunded_amount_wei: (200_000n * 10n ** 12n).toString(),
    payment_token: NATIVE,
    bty_usdt_rate: '0',
  });
  assert.equal(sellerNetPriceMicroOfRow(r), 800000n);
  assert.equal(buyerRefundPriceMicroOfRow(r), 200000n);
});

test('退给买家的金额只扣买家退款：保证金赔付不计入返佣基数', () => {
  const r = row({ amount_wei: (1_000_000n * 10n ** 12n).toString(), price_currency: 'BTY', bty_usdt_rate: '0', refunded_amount_wei: (300_000n * 10n ** 12n).toString(), stake_paid_wei: (100_000n * 10n ** 12n).toString() });
  assert.equal(sellerNetPriceMicroOfRow(r), 800000n);
  // 既有统计口径（含保证金赔付）仍用 refundPriceMicroOfRow；两者刻意不同
  assert.equal(refundPriceMicroOfRow(r), 300_000n);
  assert.equal(refundFromStats(r), refundPriceMicroOfRow(r), 'stats 必须复用同一实现');
});

test('readWei：空/非法/十进制小数 ⇒ null；整数字符串 ⇒ BigInt', () => {
  assert.equal(readWei(null), null);
  assert.equal(readWei(''), null);
  assert.equal(readWei('1.5'), null);
  assert.equal(readWei('0'), 0n);
  assert.equal(readWei('1000000000000000000'), 10n ** 18n);
});
