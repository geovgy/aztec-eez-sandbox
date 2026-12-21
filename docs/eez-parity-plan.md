# EEZ sandbox parity plan

The v22 sandbox supports public, zero-value nested calls between Ethereum and Aztec. The default profile runs one Aztec rollup, a local ECDSA attester, Aztec’s development verifier and an Anvil builder. The multi-node and native-proof profiles are opt-in. The optional ETH adapter remains outside this implementation. [Sandbox scope and trust model](../README.md#verification-and-trust-model) · [Remaining limitations and follow-up work](#remaining-limitations-and-follow-up-work)

## Implementation order

The original priorities are listed below. The [P0 conformance baseline](#conformance-baseline) and the separate integration tests provide different evidence.

| Priority | Goal |
|---|---|
| [P1](#p1-gas-aware-execution) | Enforce delivery limits and test gas shortages on both chains. |
| [P2](#p2-cross-chain-token-composability) | Compose standard Aztec token and Ethereum ERC-20 operations. |
| [P3](#p3-multiple-rollups-and-batch-lifecycle) | Coordinate multiple rollups and exercise the full batch lifecycle. |
| [P4](#p4-multiple-proof-systems-and-proof-backed-settlement) | Support multiple proof systems and verify settlement with real proofs. |
| [Optional](#optional-eth-adapter-for-payable-ethereum-calls) | Forward native ETH through an explicit adapter when an Ethereum destination requires `msg.value`. |

## Implementation and verification

| Area | Runnable checks and scope |
|---|---|
| Shared conformance | `./aztec-eez test reference` runs the pinned EVM reference. `./aztec-eez test parity` compares four equivalent rollback and revert fixtures with mined Ethereum/Aztec requests. |
| P1 | `./aztec-eez test parity` and `./aztec-eez test routes` exercise delivery limits in both VMs, the static candidate scan, gas-sensitive outcomes and the high-gas workload. [Gas settings](../README.md#delivery-gas) |
| P2 | `./aztec-eez demo swap` checks runtime asset registration, swaps in both directions on overlapping pairs, token supplies, backing, per-owner authorization, caught rollback, replay, recipient validation, third-party redemption and surplus collateral. [Token flows](../README.md#swap-private-aztec-tokens-on-anvil) |
| P3 | `./aztec-eez test multi multi-many batch` runs groups of two and three Aztec nodes, checks both origins, participant subsets, caught failures and retries, recovers the signed joint block after builder crashes and exercises the general EEZ and EEZL2 lifecycle on Anvil. [Joint calls](../README.md#multiple-aztec-rollups-on-one-l1) · [Batch API](../src/batch.ts) |
| P4 | `./aztec-eez test batch proof circuits prover-broker multi-sim` checks independent proof subsets, a real pinned Honk proof, simulated live checkpoints, stale broker responses and expiry during joint proving. `./aztec-eez test native-timing` measures one native EEZ call. `./aztec-eez test native` and `./aztec-eez test native-joint` exercise the longer native suites. [Verification domains, timing and trust assumptions](proof-backed-settlement.md) |

## Conformance baseline

Use the same [EEZ revision `f1535a3`](https://github.com/eez-association/eez-core-protocol/commit/f1535a3d60a249174bf0f3bd73e5b0d0fb10f581) for the sandbox and the reference. When upgrading, update the submodule and [Foundry lock](../foundry.lock) together. Restart any older sandbox with `./aztec-eez down` before testing so you deploy the new registry.

Run `./aztec-eez test reference` for 27 upstream unit tests and 15 [upstream scenarios](../lib/eez-core-protocol/script/e2e/scenarios) on two Anvil chains. The [runner](../scripts/reference.sh) checks the revision and requires all 4 L1 expressiveness tests, 7 L2 expressiveness tests, 16 pooled ETH tests and every selected scenario to pass. A missing or renamed suite, a changed test count or a skipped test fails the run. Review those counts when updating the pin.

Run `./aztec-eez demo counter` and `./aztec-eez test e2e call-tree routes` for the Ethereum/Aztec side, then `./aztec-eez down`. A reference pass alone says nothing about Aztec support. [The conformance driver](../tests/parity/test.ts) sends real Aztec transactions to the upstream Ethereum actor. [The comparison contracts](../test/ReferenceChecks.sol) import the upstream scenario builders and compare the full encoded L1 entries, including caller roles, order, calldata, amounts, success, return or revert data, rollback spans and rolling hashes. Only the scenario’s two root labels are substituted for this comparison. Independently, the driver checks the registry roots against the actual parent and new Aztec archives, actor state and balances. The remaining examples use their own application-specific assertions.

| Reference scenario | Sandbox coverage | What to compare |
|---|---|---|
| `counter`, `counterL2` | [Counter demo](../src/demo.ts) and [settlement tests](../src/e2e.ts) | Each destination increments once. The caller stores the returned value. Compare changes from the starting counters. |
| `nestedCounter`, `nestedCounterL2` | [Call tree](../tests/call-tree/test.ts): `step`, `start` | Both origins make callbacks and use the result. The sandbox exercises five crossings rather than the reference round trip. |
| `staticReadWrite`, `staticReadWriteL2` | [Route tests](../examples/custom/test-routes.ts): read/write/read batches | A repeated getter sees the new value after one write. The sandbox uses prices instead of counters. |
| `catchRemoteRevertAfterCallback`, `catchRemoteRevertAfterCallbackL2` | [Call tree](../tests/call-tree/test.ts): `catchFailure`, `start_catch` | Check exact fixture-specific revert bytes and discarded callback writes. The Aztec caller also commits a later call. |
| `localCounterRevertAndRetry` | [Call tree](../tests/call-tree/test.ts) with `forceIdenticalRetry` | Both attempts return the same value. Only the retry increments the destination counter, from 0 to 1 upstream and from 12 to 13 in the sandbox. See the settlement checks below. |
| `staticReadThenRollbackWriteL2` | [Call tree](../tests/call-tree/test.ts) with [`static_read_then_rollback_write`](../tests/call-tree/noir/src/main.nr) | Direct Ethereum calls `readChain(0)`, `bump(5)`, `readChain(0)` return 0, 5, 0 without callbacks. Only the write rolls back. Both counters finish at zero. The sandbox checks the mined `CallsReverted(0, 1, 1)` event. |
| `rollbackGroupWithStaticReadThenWriteL2` | [Mixed group](../tests/call-tree/noir/src/main.nr) | Roll back a read and a write together. Only the follow-up increment persists. |
| `nestedRollbackGroupsRestoreStateBeforeContinuationL2` | [Single rollup](../tests/parity/test.ts) and [two rollups](../tests/multi/rollback.ts) | Inner rollback restores 1 and outer rollback restores 0. The observed results are 1, 3, 7, 9, 1, 17. The retry reuses row 1. The joint test also checks spans of four and two in the mined batch and both destination counters. |
| `nestedBothValues`, `nestedBothValuesL2` | [Optional ETH adapter](#optional-eth-adapter-for-payable-ethereum-calls) pending | Send 10 wei each way with zero net delta. Ethereum-origin execution receives funds first. The reverse fixture requires prior backing. |
| `gas-burn-multi` | [P1 workload](../tests/parity/test.ts) | Two 14M-gas burns return 1 then 2 with zero delivery cap and a raised local block limit. The upstream burner runs on L2. Here it runs on Ethereum, the EVM destination. Nonzero caps are tested separately. |

For `localCounterRevertAndRetry`, the upstream Forge script checks queue cursor 1 during simulation. The shared verifier checks the committed root and the posted ETH delta of zero. The sandbox reads the registry at the mined settlement block and checks that the queue length and cursor both equal 1, the root matches the new Aztec archive and the rollup ETH balance is zero.

The sandbox also runs `retry_static_after_remote_write` with and without an earlier committed write. Those reads use callbacks into Aztec to check a changing rate inside the reverted frame.

[EEZExpressiveness](../lib/eez-core-protocol/test/EEZExpressiveness.t.sol) includes a positive control for `staticRateRetry` and `static_rate_retry` in which a callback distinguishes two quotes after a local write. It also tests three [upstream limits](../lib/eez-core-protocol/docs/CALL_PATTERN_LIMITS.md). An identical mutable retry at the same lookup position cannot select a different outcome after a local write. Gas-dependent static answers can have indistinguishable callback evidence. Trying earlier static candidates can exhaust a budget that would fit the matching candidate alone. Passing these tests confirms the limits.

**Open upstream case.** The parent-revert tests reproduce a top-level retry that reuses an old row and fails its callback hash check. Upstream separately describes a [successful nested mutable retry](https://github.com/eez-association/eez-core-protocol/blob/f1535a3d60a249174bf0f3bd73e5b0d0fb10f581/docs/CALL_PATTERN_LIMITS.md#L87-L96) that could reuse a stale answer after parent rollback and a local write at the same lookup position, even when the outer hash matches. The [characterization tests](https://github.com/eez-association/eez-core-protocol/blob/f1535a3d60a249174bf0f3bd73e5b0d0fb10f581/docs/CALL_PATTERN_LIMITS.md#L340-L345) and sandbox fixtures do not reproduce this case. Production proof acceptance and live settlement remain unverified.

## P1. Gas-aware execution

The default gas cap is zero. A [delivery schedule](../README.md#delivery-gas) can override Ethereum delivery, AVM execution and AVM data availability limits independently at each nesting depth or individual crossing. The composer resolves these caps on the full tree before it projects calls onto each chain. Set `gas.identity` to `observed` to include both remaining AVM gas dimensions in outgoing Aztec keys. The router samples execution gas, then DA gas after proxy and policy checks and before hashing. The default and every L1 lookup use zero. [Sandbox call builder](../contracts/LocalBatchBuilder.sol) · [EEZ gas and call identity](https://github.com/eez-association/eez-core-protocol/blob/f1535a3d60a249174bf0f3bd73e5b0d0fb10f581/docs/CORE_PROTOCOL_SPEC.md#c-action-hash-computation)

1. Carry the Ethereum delivery cap through simulation, assembly, and trace verification. Match the reference’s distinction between delivery gas and lookup-key gas, including zero-gas lookup modes.
2. Define how the AVM adapter expresses a destination budget in its native gas dimensions. Verify the observed-gas sampling point with static and mutable nested calls and reject a changed sample in either dimension.
3. Reproduce gas-shortage behavior for mutable calls and static candidate scans. Budget for rejected candidate callbacks as well as the selected candidate.

Verify zero and nonzero caps, shortages, and a static lookup whose candidate scan runs out of budget before the matching quote. Include the reference’s limits on gas-sensitive outcomes with identical lookup evidence. [Reference call-pattern limits](https://github.com/eez-association/eez-core-protocol/blob/f1535a3d60a249174bf0f3bd73e5b0d0fb10f581/docs/CALL_PATTERN_LIMITS.md)

## P2. Cross-chain token composability

The [wire test](../tests/parity/test.ts) uses the pinned [Bridge](../lib/eez-core-protocol/src/periphery/Bridge.sol) and a [Noir counterpart](../tests/parity/noir/src/main.nr). It locks ERC-20 funds, credits a wrapped balance and releases the original funds on redemption. Both directions pass the original 384-byte `receiveTokens` arguments.

[`./aztec-eez demo swap`](../README.md#swap-private-aztec-tokens-on-anvil) combines an Aztec token burn, an Ethereum ERC-20 swap and an Aztec mint in one settlement. It also swaps on Ethereum before crediting an Aztec recipient. The vault deployer registers assets and pools at runtime. Each Aztec swap burns and credits the calling account. The driver checks two owners with the same burn nonce, including rejection of a stale quote and retry with the original authorization. Shielding and unshielding happen separately.

1. Generalize the [Noir swap app](../examples/swap/noir/src/main.nr) and [Ethereum vault](../contracts/examples/SwapVault.sol) to support token operations initiated from either chain. Keep EEZ call value at zero and pass token identities and amounts as application arguments.
2. Extend the [demo checks](../examples/swap/demo.ts) to nested calls and caught rollbacks. Verify authorization, recipient balances and token supply against vault backing after settlement, rejection and retry. Replaying a settled operation must leave balances unchanged.

## P3. Multiple rollups and batch lifecycle

The default profile registers one rollup. The multi-rollup profile discovers one tree and posts a joint transition for exactly the participating checkpoints. Configure the number of nodes with `EEZ_ROLLUPS` at startup. Upstream supports joint root transitions and separate destination queues. [Sandbox deployment](../src/deploy.ts) · [EEZ queues and routing](https://github.com/eez-association/eez-core-protocol/blob/f1535a3d60a249174bf0f3bd73e5b0d0fb10f581/docs/MULTI_PROVER_SPEC.md#per-rollup-queue-model)

1. Replace the fixed rollup ID with per-rollup configuration for RPCs, address mappings, proxies, and roots. Keep Ethereum routing explicit.
2. Discover shared call trees on two or more local rollups attached to the same L1. Assemble joint root updates and coordinate their publication so a rejected result aborts the composed operation.
3. Exercise the general batch lifecycle, including immediate L2 transactions, the meta hook, deferred `executeL2Txs`, same-block queue replacement, and L2 table loading and consumption. Expose these as batch capabilities alongside the atomic `compose` path.

Verify direct L2-to-L2 calls, nested calls through Ethereum, stale roots on either rollup, and partial queue consumption and replacement. Include mismatched results and confirm that neither rollup keeps the composed changes. [Execution entry lifecycle](https://github.com/eez-association/eez-core-protocol/blob/f1535a3d60a249174bf0f3bd73e5b0d0fb10f581/docs/CORE_PROTOCOL_SPEC.md#g-execution-entry-lifecycle)

## P4. Multiple proof systems and proof-backed settlement

The default single-rollup profile uses one ECDSA attester and submits a mock Aztec epoch proof. Joint settlement selects a shared attester and one independently keyed attester per additional participant configured as a peer. Native joint settlement also requires one Honk proof system per rollup. Upstream lets each rollup choose its verifier set, verification keys, and threshold. [Sandbox publisher](../src/publisher.ts) · [EEZ multi-prover specification](https://github.com/eez-association/eez-core-protocol/blob/f1535a3d60a249174bf0f3bd73e5b0d0fb10f581/docs/MULTI_PROVER_SPEC.md#multi-prover-model)

1. Build batches with multiple proof systems and per-rollup verifier subsets. Compute the public inputs for each system, including the relevant rollup keys and commitments.
2. Check threshold failures, wrong keys, missing proofs, and atomic rejection if any proof fails. Separate test verifiers can exercise this batch behavior on localhost.
3. For proof-backed deployment, integrate real Aztec proofs and a cooperating builder or sequencer that can provide the required bundle inclusion. Check whether proof timing fits the target settlement flow. Establish verification domains and how the system handles rejected or interrupted publication.

The native joint test exercised two real Aztec epoch proofs and two local EEZ attestations under an exclusive Anvil builder. The [measured run](proof-backed-settlement.md#measured-native-publication) took about 49 min 47 s from wallet submission through publication on a two-vCPU VM with a shared worker. That host missed the 72-second target. The builder now pins the L1 parent before proving and enforces a separate 72-second limit on inclusion after all proofs are ready, even when the operator extends the total proof window. The timing record identifies end-to-end misses. A public deployment still needs a builder that guarantees ordered inclusion or complete rejection and enough prover capacity to meet its deadline. [EEZ integration boundaries](https://github.com/eez-association/eez-core-protocol/blob/f1535a3d60a249174bf0f3bd73e5b0d0fb10f581/docs/INTEGRATION_BOUNDARIES.md)

## Capacity and conformance across milestones

The sandbox allows up to 16 crossings. Each crossing allows up to 496 bytes of arguments after the selector and up to 496 bytes of return or revert data. The JSON list also caps the number of outer calls at five. The target scenarios fit these per-call limits. The reply table is also subject to a 63-write budget. [Boundary tests](../tests/parity/bounds.ts) cover 16 and 17 crossings, the format change at 257 bytes, the 496-byte limit, 5 and 6 outer calls, and 63 and 64 writes. These limits cannot always be reached simultaneously. [Sandbox wire format](../README.md#cross-chain-static-reads) · [JSON request limits](../src/compose-file.ts)

1. Close the [baseline](#conformance-baseline) fixture gaps, starting with mixed and nested rollback groups. Add gas-budget boundaries in P1 and token balance checks in P2.
2. Automate comparison of caller roles, call order, amounts, return or revert bytes, and balance changes for equivalent fixtures. Compare root transitions against each chain's own state commitments rather than comparing EVM roots to Aztec archives.
3. Expand the call table and cross-chain byte buffers where the target scenarios need more capacity. Add boundary tests for accepted sizes and for early rejection of work outside the chosen budgets.

## Remaining limitations and follow-up work

F17–F19 track three follow-ups from [PR #8](https://github.com/geovgy/aztec-eez-sandbox/pull/8). The original review listed five separate merge blockers.

### F17. Native proving exceeds the 72-second deadline

No tested host met the 72-second deadline for both a fresh native deployment and an application call. With an extended window, the [fastest measured pair](proof-backed-settlement.md#measured-native-publication) took 210.370 seconds for deployment and 167.893 seconds for an Ethereum → Aztec call. The [strict run](https://github.com/geovgy/aztec-eez-sandbox/actions/runs/50410557371) expired during deployment. Both the pending and proven checkpoint numbers stayed at zero.

**Follow-up.** Run `./aztec-eez test native-timing` on the intended prover hardware with `EEZ_PROOF_WINDOW_MS` unset. Confirm that both fresh checkpoints pass native verification and settle with `withinSlot` set to `true`. The deadline includes queueing, proving, inclusion and final checks.

### F18. Cross-VM execution still relies on local attesters

The [native proof](proof-backed-settlement.md#verification-domains) authenticates the Aztec state transition. Local signers still certify that the EEZ batch matches the calls, replies and rollback boundaries observed on both chains. The sandbox operator controls those signers and the [private Anvil builder](proof-backed-settlement.md#publication-and-recovery).

**Follow-up.** Define and verify evidence that binds the cross-chain execution to the batch independently of the local signers. Test that a valid Aztec proof paired with an inconsistent reply or rollback boundary causes the entire settlement to fail without advancing either chain’s application state.

### F19. Compatibility with newer EEZ revisions is unverified

Conformance tests target `f1535a3`. The upstream revision examined during review, `353a45e`, was [19 commits ahead of that pin](https://github.com/eez-association/eez-core-protocol/compare/f1535a3d60a249174bf0f3bd73e5b0d0fb10f581...353a45e98e82cc1d18183a6c1be0fe3346037d6a). It changed the batch interfaces and how EEZ retries matching calls.

**Follow-up.** Compare batch encoding, rolling hashes and retry behavior against the proposed upgrade. Update the adapters, submodule and [Foundry lock](../foundry.lock) together. Rerun `./aztec-eez test reference parity batch multi` and document any differences from the [conformance baseline](#conformance-baseline).

## Optional ETH adapter for payable Ethereum calls

Consider this adapter when a Solidity application requires native ETH. P1 through P4 can proceed without a custom ETH ledger on Aztec.

At `f1535a3`, an entry can spend the participating rollups' opening balances plus ETH received during that entry. The registry subtracts value before dispatch and restores it on failure. Other rollups' balances and unassigned surplus cannot fund a call, even if the final net delta would be zero. Use the [registry implementation](../lib/eez-core-protocol/src/EEZ.sol) and [pooled ETH tests](../lib/eez-core-protocol/test/EEZPooledEther.t.sol) in `./aztec-eez test reference` for these rules. The older net-flow pseudocode in the linked specs omits the pre-dispatch check.

### Proposed Aztec design

Mana meters Aztec execution and data availability. Fee Juice is the non-transferable balance that pays those fees. EEZ call value is a separate asset transfer measured in wei. Aztec v6 has no `msg.value` in its public call context, so an authenticated EEZ adapter would pass the amount to the receiving Noir application. [Aztec fees](https://docs.aztec.network/developers/docs/foundational-topics/fees) · [Aztec v6 public call context](https://docs.aztec.network/aztec-nr-api/v6.0.0/noir_aztec/context/struct.publiccontext)

One possible design uses a shared public balance ledger on Aztec. Each credited wei represents a claim on native ETH backed by the Ethereum EEZ settlement layer’s balance for the Aztec rollup. Authorized EEZ calls credit and debit the ledger as part of their existing call frames. Ethereum destinations receive native ETH as `msg.value`. Noir destinations receive a balance credit and an explicit amount from the router. Applications can spend the credited value in a nested call before the original call returns. Network fees follow each chain’s fee rules. [EEZ Ether accounting and L2 funding](https://github.com/eez-association/eez-core-protocol/blob/f1535a3d60a249174bf0f3bd73e5b0d0fb10f581/docs/CORE_PROTOCOL_SPEC.md#h2-ether-accounting-l1)

### Implementation steps

1. **Extend call discovery and identity.** Capture the value actually sent to an Ethereum proxy. Carry a wei amount on each discovered crossing. If the outer Ethereum application is payable, include its own value in the signed transaction. Bind cross-chain values into the EEZ lookup key, signed intent, and settlement trace checks. Preserve full EVM value encoding and reject amounts outside the supported range before conversion. Static calls require zero value. [Discovery code](../src/discovery.ts) · [Call tree and batch builder](../contracts/LocalBatchBuilder.sol) · [EEZ call identity](https://github.com/eez-association/eez-core-protocol/blob/f1535a3d60a249174bf0f3bd73e5b0d0fb10f581/docs/CORE_PROTOCOL_SPEC.md#c-action-hash-computation)
2. **Deliver Ethereum-to-Aztec value.** Use the payable Ethereum proxy and account for the accepted ETH in the rollup balance. During the corresponding Aztec execution, credit the destination’s public balance before dispatch. Pass the wei amount through the authenticated inbound adapter so the application can use it and observe it during callbacks. [Aztec router](../custom-router/src/main.nr)
3. **Deliver Aztec-to-Ethereum value.** Add a value-bearing method to the Noir proxy. Debit the authenticated Aztec application that makes the call, then deliver the amount through EEZ to the Solidity target. Keep the original wallet as the transaction signer and fee payer for wallet-originated calls. [Noir proxy](../ethereum-proxy/src/main.nr)
4. **Settle and reconcile both balances.** Calculate each rollup’s `etherDelta` from transfers that survive execution. Check that committed Aztec claims are backed by ETH attributed to that rollup. Track any separate protocol inventory or surplus explicitly. Bind the backing and balance transition to the same settlement as the call result. Apply debits and credits inside the existing rollback frames, including forced rollback spans. [Bundle posting](../contracts/LocalBundlePoster.sol) · [Aztec publisher](../src/publisher.ts) · [EEZ Ether accounting](https://github.com/eez-association/eez-core-protocol/blob/f1535a3d60a249174bf0f3bd73e5b0d0fb10f581/docs/EXECUTION_ENTRY_SPEC.md#ether-bridging-etherdelta)

The first implementation can start the ledger at zero and create balances through successful inbound calls. Decide whether applications also need ordinary on-Aztec transfers through a public token interface. Native ETH balances and a VM-level payable call interface would require Aztec protocol changes.

### Acceptance tests

- Send ETH to a Noir application through the Ethereum proxy. Check the application’s balance, observed call value, and the rollup’s Ethereum reserve.
- Spend the credited balance in a nested call back to Ethereum. Check the payable Solidity recipient’s `msg.value` and the net balance changes on both chains.
- Start from Aztec with a funded balance of ETH claims. Confirm that the calling application’s balance pays the forwarded value and that the transaction fee still uses Fee Juice.
- Cover a destination revert, a caught enclosing revert after successful value delivery, and a rejected settlement. Check that balance changes follow the call’s rollback boundary on both chains.
- Check insufficient balance, identical calldata with different values, rejection of nonzero value in a static entry, and repeated submission of a settled operation. Assert the balances and receipts in addition to the return data.
