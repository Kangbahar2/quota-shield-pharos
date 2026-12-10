# Quota Shield — Pharos Atlantic Sponsored-Tx Preflight Guard

Track 2 submission for **Build Gasless on Pharos** (Atlantic Testnet, chain 688689).

## The problem

On Pharos Atlantic, a sponsored (`0x53`) transaction is approved by the sponsor's
`willPay` *before* the target call runs. Approval reserves
`gasLimit * maxFeePerGas` from the sender's quota upfront. Two traps follow:

1. **Application revert still burns quota.** If the target reverts after approval
   (e.g. `ReferenceApp.run(0)`), the reservation is gone. We proved this on-chain:
   Account A's quota fell 0.02 → 0.0185 PROS on a reverted sponsored call.
2. **Over-padded gas silently over-reserves.** Quota is charged on the signed
   `gasLimit`, not on `gasUsed`, so lazy gas sizing drains a small budget fast.
3. **Declines are included on-chain.** A zero-quota sender's sponsored tx is not
   dropped for free; it lands, reverts, and the sender pays.

The only point where all three can still be prevented is **before signing**.
Quota Shield is that checkpoint.

## What it does

Zero-dependency Node CLI/SDK (`src/guard.mjs`, Node ≥ 18, no install step).
It never signs and never broadcasts. For a proposed sponsored call it checks:

- sender activation (account exists on-chain),
- sponsor paused state, sender grant and remaining quota
  (`remainingBudgetWei`), sponsor pool locked balance,
- tight gas sizing: `ceil(estimateGas * 1.20)` and the resulting reserve,
- sponsor policy preview via `checkPayment(PaymentContext)` (read-only),
- **target simulation via `eth_call`** — the check that catches the
  quota-burning revert while it is still free to avoid.

Output is a single `allow` boolean plus machine-readable block reasons
(`NO_QUOTA`, `TARGET_WOULD_REVERT`, `INSUFFICIENT_QUOTA`,
`GAS_LIMIT_TOO_HIGH`, `SPONSOR_WOULD_DECLINE`, …), so a wallet or relayer can
gate signing on it.

A second command, `inspect`, classifies any Atlantic receipt for fee
attribution: tx type, status, payer, `gasUsed * effectiveGasPrice`, and the
`QuotaReserved` log (reserved + remaining), distinguishing
`SPONSORED_EXECUTION_SUCCESS`, `SPONSORED_EXECUTION_REVERTED_QUOTA_BURNED`,
`SPONSOR_DECLINED_AT_EXECUTION`, and `SELF_PAID_STANDARD_TX` — without relying
on shared vault balance deltas.

## Run it

```bash
node test/guard.test.mjs                     # offline unit tests
node src/guard.mjs preflight --sender 0xf4DC15c05FeFa96108e105076bC8c14e0F5118a0 --input 1
node src/guard.mjs preflight --sender 0x5655F09fBF5e2cFf2b3E25213f1B22C5F8E26812 --input 0
node src/guard.mjs preflight --sender 0x64D0909cF72051c2aDbA4C632343EA73890555e8 --input 1
node src/guard.mjs inspect 0xcf0e6e83a1ed0b5b648de967c84c207f1c039dab919ae11b5135cebe7b59229e
```

Optional: `PHAROS_RPC_URL` overrides the public Atlantic RPC
(500 req / 5 min limit). No keys are needed for any command; there is no
`.env` and no secret anywhere in this repo.

Expected live results (captured in `evidence/guard-live.json`):

| Case | Guard verdict | Why |
| --- | --- | --- |
| B `run(1)` | **allow** | quota 0.00946523 PROS, `checkPayment=Approved`, simulation ok, reserve ≈0.00034827 PROS |
| A `run(0)` | **block** `TARGET_WOULD_REVERT` | sponsor would *approve* (quota 0.0185 PROS) — exactly the quota-burn trap |
| C `run(1)` | **block** `NO_QUOTA` + `SPONSOR_WOULD_DECLINE` | zero budget, `checkPayment=InsufficientBudget` |

## On-chain boundary evidence (assigned accounts, ChallengeSponsor)

Sponsor: `0xfa219F1493D5ee63cEbC266327E40F0A299D431B` ·
ReferenceApp: `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983`

| Boundary | Result | Tx |
| --- | --- | --- |
| C (zero quota) spoofs payerData naming A | declined at execution, no `QuotaReserved` log | [`0xe31edc…77d8e`](https://atlantic.pharosscan.xyz/tx/0xe31edc5997b5119eaaa4dfc24a0bea274324ab1a2eb1d2eebd18ca9db4477d8e) |
| A tampers call target | declined at execution, A budget intact | [`0x7dea8a…e7f9`](https://atlantic.pharosscan.xyz/tx/0x7dea8a6de22aee1dc39e61645fbd3ad9223b7a3e85f069ac0fc7348f3b59e7f9) |
| A approved, then `run(0)` reverts | quota burned 0.02 → 0.0185 PROS, payer charged | [`0xcf0e6e…29e`](https://atlantic.pharosscan.xyz/tx/0xcf0e6e83a1ed0b5b648de967c84c207f1c039dab919ae11b5135cebe7b59229e) |
| A calls `willPay` directly (standard tx) | self-paid, sponsor budget untouched | [`0xc9664b…74d`](https://atlantic.pharosscan.xyz/tx/0xc9664b3791e84ecd07cbedf377e0820366061995c17dab67681067003276d74d) |
| B clean control `run(1)` | sponsored success, sender delta 0, quota 0.01 → 0.00946523 PROS | [`0x8b81ee…77b`](https://atlantic.pharosscan.xyz/tx/0x8b81ee510a646c55291f236f3a45c5d60a7b52d53d38ecd19652c286f96a777b) |

Full receipts/forensics: `evidence/challenge-01-isolation.json`,
`evidence/challenge-02-ledger-forensics.json`, `evidence/b-control.json`
(produced with the official starter kit exercises), plus
`evidence/guard-live.json` from this tool. Every hash above can be re-checked
with `node src/guard.mjs inspect <hash>`.

## Design notes & limits

- **Read-only by construction.** No signing code exists in this repo, so it is
  safe to run in a relayer, wallet backend, or CI gate.
- **Simulation is a snapshot.** `eth_call`/`checkPayment` read latest state; a
  same-block state change can still flip the outcome. The guard removes the
  deterministic failures (bad input, no quota, wrong target/selector, padded
  gas), which are the ones that burn quota in practice.
- **Reserve honesty.** The guard reports the exact upfront reserve the sponsor
  will deduct, not the smaller expected `gasUsed` fee, so budget planning uses
  the number that actually leaves the quota.
- Built from scratch for this challenge (zero dependencies, hand-rolled ABI
  encoding for the five calls it needs); the starter kit was used only to run
  the official boundary exercises that produced the evidence above.
