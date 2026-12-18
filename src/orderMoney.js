/**
 * 订单金额口径的**唯一实现**：买家退款 / 店主净得 / 标价币种净额。
 *
 * 为什么单独成模块：同一件事此前在订单 DTO、卖家流水、统计、导出里各写了一遍，
 * 而「累计受偿」在原生单里含保证金赔付、在 ERC20 单里含提货赔付——「退给买家的钱」
 * 与「店主净得」是两个不同的数。激励返佣要按**店主净得**计，若再抄一份公式，
 * 迟早出现「流水里的净额」与「返佣基数」对不上。
 *
 * 三态纪律：任一金额列读不到（视图缺行）返回 null，**不折成 0**；
 * 内部用 BigInt，出口按仓库惯例给十进制字符串。
 */

const NATIVE_TOKEN = '0x0000000000000000000000000000000000000000';
/** 1 微 BTY = 1e12 wei（BTY 定价单的金额/退款都按这个刻度） */
const BTY_WEI_PER_MICRO = 10n ** 12n;

/** 十进制/字符串金额 → BigInt；null/undefined/非法返回 null（读不到与 0 是两件事） */
export function readWei(v) {
  if (v === null || v === undefined || v === '') return null;
  try {
    const s = String(v);
    if (!/^-?\d+$/.test(s)) return null;
    return BigInt(s);
  } catch {
    return null;
  }
}

/** 本行支付资产（原生/ERC20） */
export function assetOf(row) {
  const token = String(row?.payment_token || NATIVE_TOKEN).toLowerCase();
  const native = token === NATIVE_TOKEN;
  return {
    token,
    native,
    symbol: native ? 'BTY' : String(row?.payment_symbol || 'TOKEN'),
    decimals: Number(row?.payment_decimals ?? 18),
  };
}

export function isNativePayment(row) {
  return assetOf(row).native;
}

/** 本行的标价币种；数据库 ENUM 非空，缺失/非法说明行形状坏了，直接抛错而不是猜 USDT */
export function priceCurrencyOfRow(row) {
  const c = row?.price_currency;
  if (c !== 'USDT' && c !== 'BTY') throw new Error(`订单缺少合法的 price_currency：${JSON.stringify(c)}`);
  return c;
}

/** 标价币种微单位总额（商品 + 运费，下单时冻结） */
export function grossPriceMicroOfRow(row) {
  return BigInt(row?.price_micro || '0');
}

/** 商品金额（不含运费） */
export function goodsPriceMicroOfRow(row) {
  const price = BigInt(row?.price_micro || '0');
  const shipping = BigInt(row?.shipping_fee_micro || '0');
  return price > shipping ? price - shipping : 0n;
}

/** 支付资产 wei → 微 USDT（原生按锁定汇率，ERC20 按锁定 token 报价；向下取整） */
function usdtMicroOfAssetWei(row, wei) {
  const units = readWei(wei);
  if (units === null || units <= 0n) return 0n;
  const a = assetOf(row);
  if (a.native) {
    const raw = String(row?.bty_usdt_rate || '0');
    const m = /^(\d+)(?:\.(\d+))?$/.exec(raw);
    if (!m) return 0n;
    const frac = (m[2] || '').padEnd(10, '0').slice(0, 10);
    const rateScaled = BigInt(m[1]) * 10_000_000_000n + BigInt(frac);
    // wei(18) × rateScaled(1e10) / (1e18 × 1e10) = micro USDT
    return (units * rateScaled) / 10n ** 22n;
  }
  const rate = BigInt(row?.token_usdt_micro_per_token || '0');
  if (rate <= 0n) return 0n;
  if (!Number.isInteger(a.decimals) || a.decimals < 0 || a.decimals > 36) return 0n;
  return (units * rate) / 10n ** BigInt(a.decimals);
}

/**
 * 本单**退给买家**的金额（wei）。
 * 原生单：累计受偿 − 保证金赔付（罚没/提货赔付从 Staking 出，不减少店主货款）；
 * ERC20 单：累计受偿 − 提货赔付（claimant 不一定是买家）。
 * 任一列读不到 ⇒ null。
 */
export function buyerRefundWeiOf(row) {
  const total = readWei(row?.refunded_amount_wei);
  const claim = readWei(row?.claim_paid_wei);
  const stake = readWei(row?.stake_paid_wei);
  if (total === null || claim === null || stake === null) return null;
  const buyer = assetOf(row).native ? total - stake : total - claim;
  return buyer >= 0n ? buyer.toString() : null;
}

/** 店主净得（wei）= amount − 买家退款；读不到任一列 ⇒ null */
export function sellerNetWeiOf(row) {
  const amount = readWei(row?.amount_wei);
  const buyer = buyerRefundWeiOf(row);
  if (amount === null || buyer === null) return null;
  const net = amount - BigInt(buyer);
  return net >= 0n ? net.toString() : null;
}

/** 累计受偿（含保证金/提货赔付）→ 微 USDT（既有统计口径，保持不变） */
export function refundUsdtMicroOfRow(row) {
  return usdtMicroOfAssetWei(row, row?.refunded_amount_wei);
}

/**
 * 累计受偿 → **标价币种微单位**（既有统计口径：含保证金/提货赔付）。
 *   · USDT 定价：按锁定的 bty_usdt_rate / token 报价折算；
 *   · BTY 定价：refundWei / 1e12（精确、无汇率）。
 * 一律向下取整：统计不以"多算一分"来乐观。
 */
export function refundPriceMicroOfRow(row) {
  if (priceCurrencyOfRow(row) === 'BTY') {
    return BigInt(readWei(row?.refunded_amount_wei) ?? 0n) / BTY_WEI_PER_MICRO;
  }
  return refundUsdtMicroOfRow(row);
}

/**
 * **退给买家**的金额 → 标价币种微单位（激励计佣用的退款口径）。
 * 与 refundPriceMicroOfRow 的差别只有一个：不把保证金赔付/提货赔付算成退款。
 */
export function buyerRefundPriceMicroOfRow(row) {
  const buyer = buyerRefundWeiOf(row);
  if (buyer === null) return null;
  if (priceCurrencyOfRow(row) === 'BTY') return BigInt(buyer) / BTY_WEI_PER_MICRO;
  return usdtMicroOfAssetWei(row, buyer);
}

/** 店主净得 → 标价币种微单位（激励计佣的唯一基数内核）；读不到 ⇒ null */
export function sellerNetPriceMicroOfRow(row) {
  const net = sellerNetWeiOf(row);
  if (net === null) return null;
  if (priceCurrencyOfRow(row) === 'BTY') return BigInt(net) / BTY_WEI_PER_MICRO;
  return usdtMicroOfAssetWei(row, net);
}
