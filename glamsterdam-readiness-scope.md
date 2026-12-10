# Glamsterdam Readiness Scope

Status checked against Plataberget / Glamsterdam Devnet-8 on 2026-09-03.

## Working branch

`feature/si-2499-wq-api-glamsterdam-hardfork-updates` (`#339`) is the canonical Glamsterdam branch. Rebase it onto current `develop` before merge.

## Done

- [x] **EIP-8061:** fork-gated exit/consolidation churn split and live CL-spec parameters with mainnet fallbacks.
- [x] **EIP-7732 / Gloas:** `GLOAS_FORK_EPOCH` detection; the pending-report EL block follows the accounting oracle anchor (bid `parent_block_hash` of the first block after the ref slot).
- [x] **EIP-7732 / Gloas:** payload-availability delay and `builder_pending_withdrawals` included in sweep ETA.
- [x] **EIP-8282:** include exited-builder withdrawals in `sweepMeanEpochs`.
- [x] Read `SLOTS_PER_EPOCH` from the CL spec and support `SLOT_DURATION_MS` when `SECONDS_PER_SLOT` is absent.
- [x] Remove **EIP-8080** code and todo: it was declined for Glamsterdam.

## To do

- [x] Re-measure the two WithdrawalQueue request fallback gas limits after `EIP-2780`, `EIP-7708`, `EIP-7976`, `EIP-8037`, and `EIP-8038`.
  - Measured 2026-12-10 with `eth_estimateGas` + state overrides on Sepolia block 12309514 (Amsterdam active since 2026-10-06): the paused, unused Sepolia `WithdrawalQueue` was resumed and a fresh holder funded via overrides; permits were signed for that holder.
  - Cost is linear in `requestCount` but has a large fixed part: stETH 1,037,466 for the first request + 477,737 per further request, wstETH 1,081,999 + 503,759. The same calls on pre-Amsterdam state: stETH 327,411 + 119,459, wstETH 367,271 + 154,929.
  - A flat per-request fallback cannot fit both ends (1 request needs >1M; 256 × 1M would exceed the block gas limit), so the fallback is now `first + next * (requestCount - 1)`: stETH 1,200,000 + 550,000, wstETH 1,250,000 + 580,000 (~15% headroom, pinned by a test).
  - Re-measure if EIP-8037 changes before mainnet (unmerged repair branches in execution-specs).

## Out of scope

- [x] No application changes are required for the remaining Devnet-8 EL/P2P/opcode EIPs: `7610`, `7688`, `7778`, `7843`, `7928`, `7954`, `7975`, `7981`, `7997`, `8024`, `8045`, `8070`, `8136`, `8159`, `8189`, `8246`, `8261`.
