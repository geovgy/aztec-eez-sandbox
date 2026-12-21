# Proving and publishing a checkpoint

The sandbox uses the Aztec v6.0.0 automine sequencer and a private Anvil builder. Choose the profile **before** starting a fresh network. The network records its mode, verifier, domain and proof budget in `active/network.json`. A running node cannot switch proving modes.

| Check | Input | What verifies it |
|---|---|---|
| `./aztec-eez test batch` | Live EEZ batches with independently configured signers, manager keys and thresholds | The pinned registry, two ECDSA systems and the rollup managers on Anvil |
| `./aztec-eez test proof` | A checksummed v6 [epoch proof](https://github.com/aztec-labs-eng/aztec-node/blob/d2e67c1d938f06a6476dd7d4bd01e73771923dd1/yarn-project/end-to-end/src/fixtures/dumps/epoch_proof_result.json) and an independent EEZ signature | The deployed v6 Honk verifier and EEZ in one posting |
| `./aztec-eez test circuits` | Checkpoints built from fresh wallet transactions, including an idle peer across a fee change and a deliberately missed deadline | The v6 rollup circuit simulator, then the native development verifier and EEZ |
| `./aztec-eez test multi-sim` | Two serial circuit simulations, including a deadline after one signed proposal | Both sequencers, the shared worker lock and the joint publication guard |
| `./aztec-eez test prover-broker` | Interrupted and retried jobs, a mismatched root result, application expiry and a successful new checkpoint | The v6 broker, three agents with simulated circuits, a separate sequencer and Anvil |
| `EEZ_PROOF_MODE=native ./aztec-eez test prover-broker` | A native sequencer receives simulated circuit outputs for its actual candidate | The native proof preflight rejects deployment with no proposal, proof or tip advance |
| `./aztec-eez test native-workers` | Interrupted bb processes and fresh inbox proofs, directly and through a broker | Process exit checks and the v6 native verifier |
| `./aztec-eez test native-timing` | Fresh deployment and one Ethereum → Aztec request | The native verifier, EEZ and the builder's timing record for each block |
| `./aztec-eez test native` | Fresh wallet, AVM, recursive rollup and epoch proofs | The real verifier in the native propose, prove and settle transaction |
| `./aztec-eez test native-joint` | Two fresh checkpoints and one joint EEZ entry through Ethereum | Each native verifier, two EEZ epoch adapters and two local attesters on the shared L1 |

## Profiles and timing

- `mock` is the default. The sequencer builds the checkpoint and epoch-prefix inputs, including blob openings. The native development verifier accepts an empty proof.
- `simulate` collects proofs and AVM hints from the sealed transaction. It runs the checkpoint and top-tree orchestrators with Aztec’s test circuit prover. It checks the computed roots, inbox hashes, out hash and prover ID before submitting an empty validity proof. This exercises the witness and publication path. Its duration measures circuit simulation only.
- `native` enables real wallet proofs and requires the exact deployed Honk verifier code hash. The publisher uses the v6 native prover with `bb-avm` and `noir-execute`. It checks the resulting public inputs against the sealed checkpoint and verifies the proof with the L1 verifier before publication. Missing evidence, a failed proof or a deadline miss aborts the operation. The publisher never substitutes a mock proof.

The last two profiles use one transaction, one block and one checkpoint per epoch. The private builder keeps the candidate unpublished while proving. The default **72,000 ms** budget matches one configured Aztec slot. Each rollup starts its own clock on its sealed checkpoint, before reading the L1 parent and waiting for a worker. The budget covers queueing, proving, proof preflight, waiting for the builder, inclusion and trace checks. Discovery and that rollup’s wallet proving happen earlier.

On a private network, an idle rollup's clock can advance several slots while its peer proves a checkpoint. The wallet may then project a lower gas price for a future slot. Before signing, it also checks the fee the rollup contract quotes for the slot Anvil will mine. It uses the later of Anvil's pending slot and the slot after the last checkpoint. The wallet retains the SDK forecasts and the same padding. The [idle wallet test](../tests/proof/fees.ts) waits through the two-slot fee change between calls, verifies that the padded forecast alone would be too low and checks the signed fee cap and mined checkpoint.

The sequencers prepare proofs against one L1 parent. The builder rejects a changed parent, even if the registry roots are unchanged. After the last participating proof passes preflight, the builder has at most one slot to include and check the bundle. Each checkpoint’s original deadline still applies. Extending `EEZ_PROOF_WINDOW_MS` for a private experiment gives a slower prover time to prepare a proof while keeping the 72-second limit on ready bundles. Resubmitting, replacing a fee or waiting for the builder lock cannot reset either clock. A deadline miss after mining rolls back the entire tentative block.

Joint publication also has an overall deadline. It starts before the first wallet submits. By default it allows the greater of 120 seconds or the checkpoint window plus 70 seconds. All proofs must fit the overall deadline and their respective checkpoint budgets. A deadline miss cancels pending proof work. A joint rejection also cancels the other publisher’s unfinished proof. Inspect `active/proof-<archive>.json` and `active/peer/proof-<archive>.json` for each checkpoint’s proving duration, window and archive roots. A proof record by itself does not establish inclusion. Rejected proof attempts write `rejected-<archive>.json` in the same directory. Extending the wall-clock budget on a private chain does not establish that a proof would meet a public slot deadline.

For each accepted non-mock proof block, the builder writes `active/publication-<block-hash>.json` alongside the per-rollup proof records. It checks the canonical block, parent and ordered transaction hashes before writing. Recovery uses the original decision time even if the response was lost. These local timestamps measure the builder's decision, with no claim of public-chain finality.

| Measurement | Definition |
|---|---|
| `preparationMs` | First checkpoint start through final proof preflight, including any worker queue. |
| `inclusionMs` | Final preflight through the last inclusion, receipt and trace checks. Must be less than 72,000 ms. |
| `totalMs` | Sum of preparation and inclusion. A successful extended run can still miss a single-slot target. |
| `withinSlot` | True only if the entire measured interval is less than 72,000 ms. |

Run `./aztec-eez test native-timing` on the target prover host with the default budget to test the single-slot requirement. It reports the run directory. A slow host can hit the cutoff during the deployment checkpoint, before any application request is sent. If that proof expires, the test checks for zero pending and proven tips, no proposal or verification event and no accepted publication record before stopping the network. The timing test still exits with a failure. Use a longer private budget to measure the full interval in that case.

For a clean Linux runner, choose **Local composer** in GitHub Actions and start a manual run. Select `strict` under `native_timing` for the 72-second check, or `measure` for a 20-minute preparation and publication budget per checkpoint. A measured run reports `withinSlot` for each accepted block. Choose an x64 or Arm64 Linux runner. The small-host option selects the legacy MSM implementation in bb. Clearing it uses the native binary's default. The standard runner can still run out of time or memory. For longer native verification, `single` runs the two directions, rejection and recovery suite with a 20-minute checkpoint budget. The `joint` option runs the nested two-rollup settlement and recovery suite with a serial prover and a 40-minute budget for each checkpoint. The default `off` runs the ordinary test suites. A passing extended run does not establish that a checkpoint met the single-slot target.

The opt-in native setup downloads the Linux x64 or arm64 [AVM prover and Noir executor](../scripts/prover-tools.sh) with pinned SHA-256 checks. To reuse installed tools, set `BB_BINARY_PATH` to an AVM-enabled v6.0.0 binary and `NOIR_EXECUTE_BINARY_PATH` to noir-execute 1.0.0-rc.3. The ordinary wallet build of bb lacks AVM proving. Allow disk for the proving data and CRS. See [Aztec’s prover hardware guidance](https://docs.aztec.network/operate/operators/concepts/hardware).

To run on a private network with a longer experiment window, use, for example,

```sh
EEZ_PROOF_WINDOW_MS=3600000 ./aztec-eez test native-timing
EEZ_PROOF_WINDOW_MS=3600000 ./aztec-eez test native
EEZ_PROOF_WINDOW_MS=7200000 EEZ_SERIAL_PROVER=1 ./aztec-eez test native-joint
```

The joint check proves every setup transaction and one nested transfer of a counter value. It verifies both proof events, compares the exact proof bytes in each native submission and EEZ adapter, checks both resulting states and reruns the signed block on an isolated fork after builder interruptions. For the complete direct and nested test matrix, including multiple deliberately rejected candidates, run `EEZ_PROOF_MODE=native ./aztec-eez test multi` with an appropriate window. Each new candidate requires fresh proofs.

For reusable networks, export `EEZ_PROOF_MODE=native` and `EEZ_PROOF_WINDOW_MS` before `./aztec-eez up` or `./aztec-eez multi-up`. Set `EEZ_FILE_BACKED=1` to run large recursive circuits (log size 22 and above) through the same binary’s `prove --slow_low_memory` command. The SDK still generates the witnesses and verifies the proofs with the original keys. `BB_STORAGE_BUDGET` controls the file budget per prover process and defaults to `4g` in this mode. The option can increase runtime and still requires RAM. The file-backed path uses the bundled [legacy MSM implementation](https://github.com/AztecProtocol/aztec-packages/blob/0219f11d8133970df3974fe5ae65e006bf8c193a/barretenberg/cpp/src/barretenberg/ecc/scalar_multiplication/README.md) by default. The v6 round-parallel allocator hit an assertion at one and two threads with the single-block checkpoint witness. Both implementations use the same verification keys.

On a shared prover machine, set `EEZ_SERIAL_PROVER=1` when starting the network. The joint client submits the wallet proofs in sequence under the same lock as the epoch provers. Each rollup then runs one circuit job at a time, including AVM, Chonk and parity jobs. Both checkpoint clocks continue running while the provers wait. The worker lock is released after the tracked native processes exit and before the publishers wait for each other. Give the joint proof window enough time for both rollups. Run `./aztec-eez down` before changing profiles.

Use the prover binaries directly. Cancellation waits for processes launched by the prover integration. A shell wrapper that forks other workers can leave those descendants running if the shell is forcibly killed. Such wrappers need their own process supervision and cleanup.

The `native`, `native-timing` and `native-joint` suites first run `./aztec-eez test native-workers`. The first inbox proof is deliberately interrupted, so a closed-backend error is expected in that check. The test checks the process IDs and requires a second proof to verify successfully.

The [single-rollup test](../tests/proof/publication.ts) checks a stale L1 parent and expiry under lock contention. The [joint replay](../tests/multi/replay.ts) mines the complete signed block on an isolated fork, advances the builder's test clock to the deadline and checks that neither the block nor a timing record survives. The [journal test](../tests/batch/recovery.ts) separately verifies the recovered decision time of an accepted block.

The [broker test](../tests/proof/broker-settlement.ts) stalls the application's final root proof after a successful deployment. The checkpoint keeps its original 72-second deadline. The test checks that the sequencer cancels the broker job before the worker’s own timeout, replay returns the same rejection, the L1 head and both tips stay unchanged, and both applications keep their starting values. A new request then settles on the same network. This test uses simulated circuits and a real wall clock.

The [joint deadline test](../tests/multi/deadline.ts) delays the second wallet send until the first sequencer has simulated its proof and signed its proposal. It waits until the peer holds the worker lock, then expires the saved joint deadline. It requires the peer to stop without staging, the lock to become available, both states to stay unchanged and a repeat request to return the same rejection. The suite then settles the same direct call with a fresh ID, followed by a nested call through Ethereum.

## Dedicated prover workers

A sequencer can send individual circuit jobs to an [Aztec v6 broker](https://docs.aztec.network/operate/operators/prover/overview). Use a dedicated instance for each rollup and start fresh brokers for a cold timing test. The included server binds to `127.0.0.1` and runs one agent by default. It exposes only the job submission, status, completion and cancellation methods. The broker holds unpublished circuit inputs in memory. Only use trusted workers and a private tunnel to another host. No service is contacted unless you supply a broker URL.

For example, on the prover machine with this checkout and the pinned tools, run

```sh
EEZ_PROVER_PORT=8079 ./aztec-eez prover-broker
```

On the sequencer machine with a local forwarding address for that service, run

```sh
EEZ_PROVER_BROKERS=http://127.0.0.1:8079 ./aztec-eez test native-timing
```

The two processes can also run on the same machine. For two rollups, run a second broker with another port and supply both addresses in rollup slot order, separated by a comma. This isolates jobs with identical inputs across rollups. For example, with two dedicated brokers,

```sh
EEZ_PROVER_BROKERS=http://127.0.0.1:8079,http://127.0.0.1:8080 ./aztec-eez test native-joint
```

The pinned v6 socket backend ordinarily caps each instance at 16 threads. The native rollup prover passes the host’s available CPU count to bb explicitly. A broker divides the CPUs among its agents for concurrent jobs. Once the broker is idle, a transaction base, block root, checkpoint root or epoch root proof can use the full CPU allocation. Other requests wait for that proof’s workers to exit. Their deadlines continue to run while they wait.

Set `EEZ_PROVER_THREADS` to fix the thread count per instance, for example when multiple sequencers share hardware. Both the socket and file-backed paths honor it, including exclusive jobs. An existing `HARDWARE_CONCURRENCY` setting is used if `EEZ_PROVER_THREADS` is unset. The setting must fit the host's CPU allocation.

Set `EEZ_PROVER_AGENTS` on the broker to run independent jobs concurrently when its machine has sufficient resources. [Aztec’s hardware guidance](https://docs.aztec.network/operate/operators/concepts/hardware#prover) lists 32 cores and 128 GB of RAM per agent. Agents can run parity, AVM and Chonk jobs concurrently. The final root circuit still depends on the earlier proofs and runs on one agent. A broker on the same small machine does not remove that bottleneck. Avoid `EEZ_SERIAL_PROVER=1` when testing parallel workers. It serializes submissions.

The sequencer keeps wallet proving local. It builds the proof tree, checks the sealed archive and runs the same native verifier preflight. Transfer and queueing count against the original checkpoint deadline. An unavailable broker, a mismatched result or an expired checkpoint cannot trigger a fallback to a local prover. The sequencer sends cancellation to the broker on failure. If the connection drops, the worker may continue until its independent per-job timeout. Both processes default to 72 seconds. For a longer private experiment set `EEZ_PROOF_WINDOW_MS` on both machines. For a dry run set `EEZ_PROOF_MODE=simulate` on both and use `./aztec-eez test circuits` on the sequencer.

For a local test, `./aztec-eez test prover-pool` starts a fresh broker on an ephemeral port for each participating rollup and shuts down the brokers after the test. Choose `--suite native-timing` (the default), `--suite native`, `--suite native-joint` or `--suite multi-sim`. The last option uses simulated circuits. For example, to run the strict native test with two agents on the same host, use

```sh
EEZ_PROVER_AGENTS=2 ./aztec-eez test prover-pool --suite native-timing
```

The manual GitHub Actions run offers the same choice under `broker_agents`. Leave it off to prove inside the sequencer. The hosted joint suite serializes work across its two rollups to fit the machine's memory.

## Measured native publication

**The native prover missed the 72-second deadline on a two-vCPU Linux VM with 7.7 GiB RAM.** The strict timing test stopped during the deployment checkpoint. Both pending and proven tips stayed at zero. A fresh timing run with a one-hour private budget kept the original L1 parent unchanged until inclusion. The real verifier accepted both proofs. A second offline check with v6.0.0 bb-avm verified both and rejected a one-bit change to each.

| Native checkpoint | L1 block | Preparation | Inclusion | Total | Within 72 seconds end to end |
|---|---:|---:|---:|---:|---|
| Deployment | 6 | 550,544 ms | 2,021 ms | 552,565 ms | No |
| Ethereum → Aztec | 15 | 586,863 ms | 356 ms | 587,219 ms | No |

The second transaction used 1,844,090 gas. The receipt, proven tip and EEZ registry all agreed on checkpoint 2. The application test recovered the original result without another increment. The root rollup circuit alone took 401 seconds on that checkpoint. This host can include an already prepared bundle within a slot. It cannot generate a fresh native proof within that slot. The default local experience uses mock proving.

The [strict x64 test](https://github.com/geovgy/aztec-eez-sandbox/actions/runs/50387373148) and the [strict Arm64 test](https://github.com/geovgy/aztec-eez-sandbox/actions/runs/50395697575) both stopped before publishing the deployment. A [second Arm64 check](https://github.com/geovgy/aztec-eez-sandbox/actions/runs/50405065607) confirmed that expiry left both tips at zero with no L1 proposal or proof event. The table shows fresh runs on standard four-CPU, 16 GB GitHub-hosted Linux runners with a 20-minute checkpoint budget and stock binaries. Each row is a single run on shared hardware. The deployment and application totals include preparation and inclusion.

| Host and bb setting | Deployment total | Application total | Application inclusion | Application epoch root |
|---|---:|---:|---:|---:|
| [Arm64, default MSM](https://github.com/geovgy/aztec-eez-sandbox/actions/runs/50394016223) | 210,370 ms | 167,893 ms | 533 ms | 60,643 ms |
| [Arm64, default MSM, two broker agents](https://github.com/geovgy/aztec-eez-sandbox/actions/runs/50397554485) | 270,757 ms | 225,434 ms | 434 ms | 79,603 ms |
| [Arm64, legacy MSM](https://github.com/geovgy/aztec-eez-sandbox/actions/runs/50391958680) | 269,550 ms | 229,246 ms | 663 ms | 83,450 ms |
| [x64, legacy MSM](https://github.com/geovgy/aztec-eez-sandbox/actions/runs/50388174483) | 373,087 ms | 304,294 ms | 731 ms | 112,382 ms |
| [x64, default MSM](https://github.com/geovgy/aztec-eez-sandbox/actions/runs/50391982663) | 419,236 ms | 352,158 ms | 875 ms | 130,248 ms |

The application’s transaction base, block root, checkpoint root and epoch root depend on one another. In the Arm64 run with bb's default MSM, those four proofs took 39,781 ms, 5,989 ms, 35,463 ms and 60,643 ms. They consumed 141,876 ms before counting the initial proofs, witness generation, verification and inclusion. The [strict two-agent run](https://github.com/geovgy/aztec-eez-sandbox/actions/runs/50397604971) also expired during deployment. The broker scheduled concurrent jobs with two threads each and reserved four threads for an exclusive job. This did not establish an end-to-end speedup on four CPUs.

The two-vCPU VM also ran both checkpoints through one dedicated local broker agent. Preparation took 643,129 ms and 777,336 ms. Inclusion took 2,070 ms and 401 ms. Other tests shared the VM during that run. A further test of the in-process prover with a different scratch allocator took 549,619 ms and 616,017 ms end to end. All four proofs passed independent verification with the pinned keys and all four one-bit mutations failed verification.

A two-agent trial on the same VM ran out of memory during the second checkpoint. Compressing temporary data for both the checkpoint and epoch roots allowed a fresh run to finish. The two checkpoints took 710,028 ms and 796,971 ms end to end. The broker used one thread per concurrent proof and two per exclusive rollup proof. Offline verification accepted both signed blocks and their proofs and rejected a one-bit change to each proof.

### Full native suites

Two four-CPU Arm64 runs exercised both directions, late reverts, stale results and receipt recovery. Each generated ten epoch proofs and published eight blocks. The [in-process run](https://github.com/geovgy/aztec-eez-sandbox/actions/runs/50394070466) took 176,860 ms for the Ethereum → Aztec checkpoint and 181,048 ms for Aztec → Ethereum. The [two-agent broker run](https://github.com/geovgy/aztec-eez-sandbox/actions/runs/50399659247) took 223,638 ms and 223,843 ms. These totals cover the settlement checkpoints. Aztec-origin calls also need an earlier transaction to load the reply table.

### Earlier joint and full single-rollup runs

A separate experiment on a private Anvil chain used a 7,200,000 ms budget, two prover threads, `EEZ_SERIAL_PROVER=1` and `EEZ_FILE_BACKED=1`. The host also needed a temporary allocator with disk-backed scratch space and compressed pages for the largest circuits. The timing run above used the same serial worker and memory helpers. Those VM-specific helpers are outside this repository. The prover binary, witnesses, keys, circuits and deployed verifier were unchanged. The file-backed option alone does not establish that this workload fits in 8 GiB.

After 14 setup checkpoints, the focused Aztec → Ethereum → Aztec call returned 5. The first proof took 23 min 45 s. While the second was running, the first signed proposal remained off-chain, both proven tips stayed at their parents and the Ethereum transaction pool stayed empty. The second checkpoint clock measured 49 min 20 s including the wait for the worker. Both clocks ran concurrently.

Publication took **about 49 min 47 s**, measured from the joint deadline record before the wallet submissions to the sequencers’ publication logs. L1 block 48 contained exactly two EIP-4844 proposals and one EEZ posting, using 5,363,897 gas in total. Each native submission carried a 10,592-byte proof. The posting verified both ECDSA attestations and both epoch adapters, each of which checked the same proof and 113 public fields with its rollup’s Honk verifier.

The same deployment then settled direct calls in both directions at blocks 55 and 56 and another nested call at block 57. The builder rejected a stale root on each rollup, a mismatched Ethereum result and a mismatched direct result. Interrupting one or both submissions or letting the deadline expire left both applications unchanged. A new nested call settled at block 64. Across the five successful postings, the two proven tips reached checkpoints 15 and 13.

On a separate single-rollup deployment, the native suite generated ten epoch proofs in about three hours. The Ethereum → Aztec and Aztec → Ethereum settlement checkpoints took 18 min 22 s and 18 min 1 s to prove. Each call returned 8. Aztec-origin calls also needed an earlier checkpoint to load the reply table. Eight proofs made it onto L1. In the late Solidity revert and stale quote tests, the sequencer discarded two valid proofs before publication. Both application states reflected only the independent Ethereum write. The Noir caller’s revert was recorded on Aztec without authorizing an EEZ application call. A fresh process recovered the last settlement and a duplicate request returned its saved receipt.

The native run recorded a generic Multicall3 simulation failure for each discarded proposal. No transaction was mined from which to recover the inner revert. Separately, `./aztec-eez test circuits` [replays the simulated candidates](../tests/proof/observe.ts) with per-call results. In each preview the proposal and development proof succeed. The Solidity caller reports `caller reverted after return`. In the stale case EEZ reports `AllImmediateL2TxsFailed`. Updating only the quoted value and its local attestation makes that same strict bundle pass simulation. These read-only checks explain the failures in the circuit simulation profile. They cannot establish the inner revert data of the earlier native run.

The private builder advances L1 time separately from wall time. The Aztec archiver can report an old L1 timestamp during long pauses. Check the mined receipts, proof events, proven tips and EEZ roots to determine whether publication succeeded. These measurements provide no evidence that a public slot deadline can be met.

## Verification domains

[Batch assembly](../src/batch.ts) sorts rollup IDs, proof systems and per-rollup indexes. Each manager checks its selected subset and supplies its verification keys and block-context data. The registry checks the shared digest over the execution entries, static entries, ordered blob hashes, calldata hash, per-rollup custom data and optional posting address. Each verifier’s input also commits to its own ordered accumulator of rollup IDs and keys. EEZ checks every provided proof. A threshold does not permit a failing proof in the selected set.

The [epoch adapter](../contracts/AztecEpochProofSystem.sol) is scoped to one rollup. Its key binds the L1 chain, EEZ registry, native rollup, assigned ID, adapter, Honk contract and code hash, domain and posting address. The circuit domain covers chain ID, rollup version, VK tree root and protocol contracts hash. The adapter reconstructs the registry input and checks both archive roots against the verified epoch public inputs. It accepts either one immediate L2 entry or a deferred joint queue, including the queue’s static lookups. For deferred calls the adapter checks the complete transition in the posting calldata against the first roots, a successful entry reaching the final archives and the epoch proof. Intermediate labels distinguish successive calls in the same batch. Both formats use sender binding, zero ETH, empty block context and no EEZ blob commitments. Each native proposal transaction carries and verifies its own blob data.

The release-vector test intentionally uses the fixture’s zero chain ID and version in a separate registry. It cannot stand in for evidence for a live candidate. The deployment rejects the development verifier in native mode. The native proof authenticates an Aztec state transition. Local signers remain responsible for relating the observed cross-chain calls, replies and rollback boundaries to the EEZ batch.

Standalone sync and single-rollup composition select the primary ECDSA signer. Each native transition also requires the rollup’s epoch proof in the same strict multicall. The [joint posting contract](../contracts/JointSettlement.sol) additionally requires the primary signer on each participating rollup and a distinct second signer for each participating peer. A native joint transition requires each rollup’s own epoch adapter in its subset. An Ethereum-origin request with no surviving write checks the existing proven archives without an additional epoch. This applies to static lookups, caught failures and enclosing rollbacks. The managers keep a default threshold of one for ordinary single-rollup operations. The joint tests raise the peer threshold and the isolated batch tests exercise independent threshold failures and invalid proofs.

## Publication and recovery

The sequencers stage signed proposals before acquiring the shared L1 lock. The private builder requires an idle Anvil transaction pool and FIFO inclusion. It includes the native blob transactions in rollup order followed by a joint posting. The joint contract checks the prepared anchors in that block, the native proven and pending tips, parent and new archives, request commitment, selected systems and consumed EEZ roots. For an Ethereum-origin joint call, the batch queues entries for the selected wallet’s application transaction. A same-block confirmation records completion after the application consumes them. The builder checks the receipts, signed sender, target, calldata, exact order, batch public input and Ethereum trace. Aztec trace checks happen before publication.

A non-mock proposal must be followed by exactly one epoch submission for the sealed archive. The publisher checks the initial send and any fee replacement. It also checks for a matching proposal and proof event because an outer multicall can succeed while its inner action fails. The single-rollup and joint contracts independently check the native proven tip and archive before consuming a root. The archivers wait for the builder’s decision before reading the L1 head.

The [builder journal](../src/candidate-block.ts) records the parent, mining mode, snapshot and signed hashes before submission. An unconfirmed block is reversible. The next lock holder restores the parent and clears staged transactions after an interrupted insertion or mine. A confirmed candidate survives a lost response. The next lock holder checks its canonical block hash, parent and ordered transaction hashes before clearing the journal. If the RPC is unavailable or any check fails, the journal remains and the outcome stays unknown. Reconcile with the same operation ID. The joint coordinator can recover an accepted posting from the on-chain event and the Aztec receipts for the participating rollups. A new ID means a new action.

The [two-node](../tests/multi/test.ts) and [larger group](../tests/multi/many.ts) tests check the registration roots, the historical transition and [the actual verifier calls](../tests/multi/proofs.ts) for every successful posting. The [fork test](../tests/multi/replay.ts) replays all signed proposals from the parent block and re-signs the EEZ posting after flipping one proof bit. In native mode the trace must show the changed proof reaching the pinned Honk verifier with the original public fields. The failed posting leaves all EEZ roots unchanged. Recovery discards the whole candidate, including the verified proposals. The test then interrupts a fresh builder after staging the original transactions and another after mining. A third process recovers and commits the original ordered block exactly once.

These guarantees require exclusive control of the builder and RPC access. Independent observers of Anvil can see a tentative block. Restarting the ephemeral network creates new chains. No external production builder, public-chain finality guarantee, or cryptographic proof of cross-VM correspondence is assumed.
