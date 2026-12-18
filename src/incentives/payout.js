/**
 * 结算单的链上核验（参考实现选择 operator 钱包手动出金 + 节点只读核验）。
 *
 * 通过条件（全部满足才允许置 paid）：
 *   · 交易成功、确认数 ≥ MK_ESCROW_FINALITY_BLOCKS；
 *   · from == node.owner；
 *   · 原生：to == 收款地址 且 value == 金额（微单位 × 1e12）；
 *   · ERC20：指定 token 的 Transfer 日志 from/to/value 精确匹配；
 *   · tx_hash 唯一由数据库约束兜底。
 */

import config from '../config.js';
import { rpcRequest } from '../chain.js';

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

function hexToBigInt(v) {
  const s = String(v || '0x0');
  if (!/^0x[0-9a-fA-F]+$/.test(s)) return null;
  try {
    return BigInt(s);
  } catch {
    return null;
  }
}

function topicAddress(topic) {
  const s = String(topic || '').toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(s)) return '';
  return `0x${s.slice(26)}`;
}

export async function verifyPayoutTx({ payout, plan, txHash, owner, rpc = rpcRequest }) {
  const hash = String(txHash).toLowerCase();
  const finality = Number(config.escrow.finalityBlocks || 0);
  let tx;
  let receipt;
  let head;
  try {
    [tx, receipt, head] = await Promise.all([
      rpc('eth_getTransactionByHash', [hash], { timeoutMs: 12_000 }),
      rpc('eth_getTransactionReceipt', [hash], { timeoutMs: 12_000 }),
      rpc('eth_blockNumber', [], { timeoutMs: 8_000 }),
    ]);
  } catch (e) {
    // 运维日志保留原始原因；给管理员的消息不内插 RPC 原文（可能是节点地址/内部错误）
    console.error('[incentive] 出金核验链上读取失败:', String(e?.message || e).slice(0, 300));
    return { ok: false, message: '链上读取失败，请稍后重试' };
  }
  if (!tx || !receipt) return { ok: false, message: '链上找不到这笔交易（或尚未上链）' };
  if (String(receipt.status) !== '0x1') return { ok: false, message: '交易执行失败' };
  const headN = hexToBigInt(head);
  const blockN = hexToBigInt(receipt.blockNumber);
  if (headN === null || blockN === null) return { ok: false, message: '链上区块号读取异常' };
  const confirmations = Number(headN - blockN) + 1;
  if (finality > 0 && confirmations < finality) {
    return { ok: false, message: `确认数不足（${confirmations}/${finality}），请稍后再确认` };
  }
  const from = String(tx.from || '').toLowerCase();
  if (from !== String(owner).toLowerCase()) {
      return { ok: false, message: '出金地址不是节点主的钱包' };
  }
  const beneficiary = String(payout.beneficiary).toLowerCase();
  const amountMicro = BigInt(payout.amount_micro);
  if (plan.currency === 'BTY') {
    const to = String(tx.to || '').toLowerCase();
    if (to !== beneficiary) return { ok: false, message: '收款地址与结算单不一致' };
    const value = hexToBigInt(tx.value);
    if (value === null || value !== amountMicro * 10n ** 12n) return { ok: false, message: '转账金额与结算单不一致' };
    return { ok: true };
  }
  const token = String(plan.payoutToken || '').toLowerCase();
  if (!token) return { ok: false, message: '计划缺少出金资产地址' };
  const logs = Array.isArray(receipt.logs) ? receipt.logs : [];
  let matched = false;
  let wrong = false;
  for (const log of logs) {
    if (String(log.address || '').toLowerCase() !== token) continue;
    const topics = Array.isArray(log.topics) ? log.topics : [];
    if (String(topics[0] || '').toLowerCase() !== TRANSFER_TOPIC) continue;
    const logFrom = topicAddress(topics[1]);
    const logTo = topicAddress(topics[2]);
    const value = hexToBigInt(log.data);
    if (logFrom === from && logTo === beneficiary && value === amountMicro) matched = true;
    else wrong = true;
  }
  if (!matched) return { ok: false, message: wrong ? '转账日志与结算单不一致（地址/金额/资产）' : '未找到匹配的 ERC20 转账日志' };
  return { ok: true };
}
