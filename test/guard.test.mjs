import assert from 'node:assert';
import { reserveWei, tightGasLimit, judge, encodeRun, encodeCheckPayment } from '../src/guard.mjs';

// reserve = gasLimit * maxFeePerGas (the upfront quota deduction)
assert.equal(reserveWei(53477n, 10n ** 10n), 534770000000000n);
// +20% tight sizing, ceiling
assert.equal(tightGasLimit(44564n), 53477n);
assert.equal(tightGasLimit(100n), 120n);
// run(1) calldata
assert.equal(encodeRun(1n), '0xa444f5e9' + '0'.repeat(63) + '1');
// checkPayment encoding starts with its selector and a tuple offset
const enc = encodeCheckPayment({
  sender: '0xf4DC15c05FeFa96108e105076bC8c14e0F5118a0', nonce: 1n,
  gasLimit: 53477n, maxFeePerGas: 10n ** 10n,
  to: '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983', data: encodeRun(1n),
});
assert.ok(enc.startsWith('0xba6e0dc6' + '0'.repeat(62) + '20'));

const base = {
  activated: true, paused: false, granted: true,
  remainingWei: 10n ** 16n, reserve: 534770000000000n,
  sponsorDecision: 'Approved', simOk: true, gasLimit: 53477n, maxGasLimit: 300000n,
};
assert.equal(judge(base).allow, true);
// zero-quota sender (Account C shape) is blocked before signing
assert.equal(judge({ ...base, granted: false, remainingWei: 0n }).allow, false);
// reverting target (run(0) shape) is blocked: quota would burn after approval
const revert = judge({ ...base, simOk: false });
assert.equal(revert.allow, false);
assert.ok(revert.blocks.some((b) => b.startsWith('TARGET_WOULD_REVERT')));
// over-padded gas limit above sponsor cap is blocked
assert.equal(judge({ ...base, gasLimit: 300001n }).allow, false);
// reserve larger than remaining quota is blocked
assert.equal(judge({ ...base, remainingWei: 1n }).allow, false);

console.log('all guard unit tests passed');
