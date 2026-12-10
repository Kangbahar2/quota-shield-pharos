#!/usr/bin/env node
// Quota Shield — a zero-dependency preflight guard for Pharos Atlantic 0x53
// sponsored transactions (Track 2). It never signs and never broadcasts:
// it answers one question before a wallet signs — "will this sponsored call
// waste quota, get declined, or go through cleanly?" — with reasons.
//
// Why: on Atlantic, willPay approval reserves gasLimit * maxFeePerGas from
// the sender's quota upfront, and an application revert after approval still
// burns that reservation. Blocking revert-prone or over-padded calls before
// signing is the only point where the quota can still be saved.

export const ATLANTIC = {
  chainId: 688689,
  rpc: process.env.PHAROS_RPC_URL || 'https://atlantic.dplabs-internal.com',
  challengeSponsor: '0xfa219F1493D5ee63cEbC266327E40F0A299D431B',
  sponsorRegistry: '0x6971878d08a820dcd2ac83a879752788ade4f6c5',
  referenceApp: '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983',
};

const SEL = {
  remainingBudgetWei: '0x41c354d9',
  granted: '0x85aa6e09',
  paused: '0x5c975abb',
  allowedTarget: '0x73a8c682',
  allowedSelector: '0xe0615b01',
  maxGasLimitPerTx: '0xac42f2d4',
  checkPayment: '0xba6e0dc6',
  lockedBalanceOf: '0x59355736',
  run: '0xa444f5e9',
};
export const QUOTA_RESERVED_TOPIC =
  '0x4efe7c07b1c032b2c32c584cfba83ea44201aebdfc312825258a9961cceba599';
export const DECISIONS = [
  'Approved', 'Paused', 'WrongChain', 'SenderMismatch', 'NotSingleCall',
  'WrongTarget', 'NonZeroValue', 'WrongSelector', 'GasLimitTooHigh',
  'InsufficientBudget',
];

// ---------- tiny ABI helpers (only the shapes this tool needs) ----------
const word = (v) => BigInt(v).toString(16).padStart(64, '0');
const addrWord = (a) => a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const bytesTail = (hex) => {
  const h = hex.replace(/^0x/, '');
  const pad = (64 - (h.length % 64)) % 64;
  return word(h.length / 2) + h + '0'.repeat(pad);
};
export const encodeRun = (n) => SEL.run + word(n);

// PaymentContext tuple encoding for checkPayment:
// (chainId, sender, nonce, gasLimit, maxFeePerGas, priorityFee, calls[], payerData)
export function encodeCheckPayment({ sender, nonce, gasLimit, maxFeePerGas, to, data, value = 0n, payerData = '0x' }) {
  const callTail = addrWord(to) + word(value) + word(96) + bytesTail(data);
  const callsTail = word(1) + word(32) + callTail;
  const headSize = 8 * 32;
  const head = [
    word(ATLANTIC.chainId), addrWord(sender), word(nonce), word(gasLimit),
    word(maxFeePerGas), word(0), word(headSize), word(headSize + callsTail.length / 2),
  ].join('');
  return SEL.checkPayment + word(32) + head + callsTail + bytesTail(payerData);
}

const decodeWords = (hex) => {
  const h = hex.replace(/^0x/, '');
  const out = [];
  for (let i = 0; i + 64 <= h.length; i += 64) out.push(BigInt('0x' + h.slice(i, i + 64)));
  return out;
};
export const fmtPros = (wei) => {
  const s = (Number(BigInt(wei)) / 1e18).toFixed(8).replace(/0+$/, '').replace(/\.$/, '.0');
  return s;
};

// ---------- pure decision logic (unit-tested offline) ----------
export function reserveWei(gasLimit, maxFeePerGas) {
  return BigInt(gasLimit) * BigInt(maxFeePerGas);
}
export function tightGasLimit(estimate, bufferBps = 12000n) {
  // ceil(estimate * bufferBps / 10000); default +20%, matching Atlantic practice
  return (BigInt(estimate) * bufferBps + 9999n) / 10000n;
}
export function judge({ activated, paused, granted, remainingWei, reserve, sponsorDecision, simOk, gasLimit, maxGasLimit }) {
  const blocks = [];
  if (!activated) blocks.push('SENDER_NOT_ACTIVATED: fund the sender once so the account exists on-chain');
  if (paused) blocks.push('SPONSOR_PAUSED');
  if (!granted || remainingWei === 0n) blocks.push('NO_QUOTA: sender has no ChallengeSponsor budget (decline would be included on-chain)');
  else if (remainingWei < reserve) blocks.push(`INSUFFICIENT_QUOTA: reserve ${fmtPros(reserve)} PROS > remaining ${fmtPros(remainingWei)} PROS`);
  if (gasLimit > maxGasLimit) blocks.push(`GAS_LIMIT_TOO_HIGH: ${gasLimit} > sponsor cap ${maxGasLimit}`);
  if (sponsorDecision && sponsorDecision !== 'Approved') blocks.push(`SPONSOR_WOULD_DECLINE: checkPayment=${sponsorDecision}`);
  if (!simOk) blocks.push('TARGET_WOULD_REVERT: simulation failed; approving this would burn quota on an application revert');
  return { allow: blocks.length === 0, blocks };
}

// ---------- JSON-RPC ----------
let rpcId = 0;
export async function rpc(method, params, url = ATLANTIC.rpc) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  const j = await res.json();
  if (j.error) throw new Error(`${method}: ${j.error.message || JSON.stringify(j.error)}`);
  return j.result;
}
const ethCall = (to, data, from) =>
  rpc('eth_call', [{ ...(from ? { from } : {}), to, data }, 'latest']);

// ---------- live preflight ----------
export async function preflight({ sender, input, maxFeeGwei = 10 }) {
  const data = encodeRun(input);
  const [nonceHex, balanceHex, budgetHex, grantedHex, pausedHex, capHex, poolHex] = await Promise.all([
    rpc('eth_getTransactionCount', [sender, 'pending']),
    rpc('eth_getBalance', [sender, 'latest']),
    ethCall(ATLANTIC.challengeSponsor, SEL.remainingBudgetWei + addrWord(sender)),
    ethCall(ATLANTIC.challengeSponsor, SEL.granted + addrWord(sender)),
    ethCall(ATLANTIC.challengeSponsor, SEL.paused),
    ethCall(ATLANTIC.challengeSponsor, SEL.maxGasLimitPerTx),
    ethCall(ATLANTIC.sponsorRegistry, SEL.lockedBalanceOf + addrWord(ATLANTIC.challengeSponsor)),
  ]);
  const nonce = BigInt(nonceHex);
  const remainingWei = decodeWords(budgetHex)[0] ?? 0n;
  const maxGasLimit = decodeWords(capHex)[0] ?? 0n;
  const maxFeePerGas = BigInt(maxFeeGwei) * 10n ** 9n;

  // Simulate the target call first: a revert here is free; after willPay it is not.
  let simOk = true, simDetail = 'ok';
  try {
    await ethCall(ATLANTIC.referenceApp, data, sender);
  } catch (e) {
    simOk = false; simDetail = String(e.message).slice(0, 160);
  }
  let estimate = null;
  try {
    estimate = BigInt(await rpc('eth_estimateGas', [{ from: sender, to: ATLANTIC.referenceApp, data }]));
  } catch { /* reverting calls often refuse estimation; guard already blocks on sim */ }
  const gasLimit = estimate ? tightGasLimit(estimate) : 150000n;
  const reserve = reserveWei(gasLimit, maxFeePerGas);

  let sponsorDecision = null;
  try {
    const out = await ethCall(
      ATLANTIC.challengeSponsor,
      encodeCheckPayment({ sender, nonce, gasLimit, maxFeePerGas, to: ATLANTIC.referenceApp, data }),
      sender,
    );
    sponsorDecision = DECISIONS[Number(decodeWords(out)[0])] ?? 'Unknown';
  } catch (e) {
    sponsorDecision = `checkPayment-error: ${String(e.message).slice(0, 120)}`;
  }

  const verdict = judge({
    activated: nonce > 0n || BigInt(balanceHex) > 0n,
    paused: (decodeWords(pausedHex)[0] ?? 0n) !== 0n,
    granted: (decodeWords(grantedHex)[0] ?? 0n) !== 0n,
    remainingWei, reserve, sponsorDecision, simOk, gasLimit, maxGasLimit,
  });
  return {
    sender, input: String(input), allow: verdict.allow, blocks: verdict.blocks,
    nonce: nonce.toString(), balancePros: fmtPros(BigInt(balanceHex)),
    remainingQuotaPros: fmtPros(remainingWei),
    estimateGas: estimate?.toString() ?? null,
    suggestedGasLimit: gasLimit.toString(),
    reservePros: fmtPros(reserve),
    sponsorDecision, simulation: simDetail,
    sponsorPoolLockedPros: fmtPros(decodeWords(poolHex)[0] ?? 0n),
  };
}

// ---------- receipt forensics ----------
export async function inspect(txHash) {
  const [tx, receipt] = await Promise.all([
    rpc('eth_getTransactionByHash', [txHash]),
    rpc('eth_getTransactionReceipt', [txHash]),
  ]);
  if (!tx || !receipt) return { txHash, found: false };
  const quotaLog = (receipt.logs || []).find(
    (l) => l.topics?.[0]?.toLowerCase() === QUOTA_RESERVED_TOPIC,
  );
  const gasUsed = BigInt(receipt.gasUsed);
  const effPrice = BigInt(receipt.effectiveGasPrice ?? tx.gasPrice ?? 0);
  const status = receipt.status === '0x1' ? 'SUCCESS' : 'REVERTED';
  const type = tx.type;
  let classification;
  if (type !== '0x53') classification = 'SELF_PAID_STANDARD_TX';
  else if (quotaLog && status === 'SUCCESS') classification = 'SPONSORED_EXECUTION_SUCCESS';
  else if (quotaLog) classification = 'SPONSORED_EXECUTION_REVERTED_QUOTA_BURNED';
  else classification = 'SPONSOR_DECLINED_AT_EXECUTION';
  return {
    txHash, found: true, type, status, classification,
    from: tx.from, to: tx.to, payer: tx.payer ?? null,
    gasUsed: gasUsed.toString(),
    actualFeePros: fmtPros(gasUsed * effPrice),
    quotaReservedPros: quotaLog ? fmtPros(decodeWords(quotaLog.data)[0]) : null,
    quotaRemainingAfterPros: quotaLog ? fmtPros(decodeWords(quotaLog.data)[1]) : null,
    explorer: `https://atlantic.pharosscan.xyz/tx/${txHash}`,
  };
}

// ---------- CLI ----------
const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const [cmd, ...args] = process.argv.slice(2);
  const opt = (name, dflt) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : dflt;
  };
  try {
    if (cmd === 'preflight') {
      const sender = opt('--sender');
      if (!sender) throw new Error('usage: guard preflight --sender 0x... [--input 1] [--max-fee-gwei 10]');
      console.log(JSON.stringify(await preflight({
        sender, input: BigInt(opt('--input', '1')), maxFeeGwei: Number(opt('--max-fee-gwei', '10')),
      }), null, 2));
    } else if (cmd === 'inspect') {
      if (!args[0]) throw new Error('usage: guard inspect 0x<txHash>');
      console.log(JSON.stringify(await inspect(args[0]), null, 2));
    } else {
      console.log('Quota Shield — Pharos Atlantic sponsored-tx preflight guard\n' +
        '  node src/guard.mjs preflight --sender 0x... [--input 1]\n' +
        '  node src/guard.mjs inspect 0x<txHash>');
    }
  } catch (e) {
    console.error('error:', e.message);
    process.exit(1);
  }
}
