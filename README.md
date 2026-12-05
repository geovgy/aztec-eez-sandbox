# Local Aztec <-> Ethereum EEZ Sandbox

Run an Aztec node and an Anvil Ethereum L1 on your machine. Deploy your own Noir and Solidity contracts, register application pairs, and use EEZ to compose calls in either direction. You can try public writes, static reads, and group calls into ordered batches that settle or roll back together.

Start with `make counter-demo` to see one call in each direction, or jump to [Test your own contracts](#test-your-own-contracts) to deploy an application pair. The sandbox uses a local attester and Aztec's development verifier, so it does not exercise production validity proofs.

## Quickstart on macOS or Linux

Run `make` to list commands without starting the network.

Use Node.js **24.15.0 or newer** with npm. If you want the exact version used in CI, `nvm install && nvm use` in the clone selects 24.22.1. [Aztec 6.0.0 version requirements](https://install.aztec-labs.com/6.0.0/versions)

`make counter-demo` reuses Aztec 6.0.0 from `~/.aztec/versions/6.0.0` (or from your `AZTEC_HOME`), including its bundled Foundry tools and compilers. If the release is missing, bootstrap installs it using Aztec’s installer, which selects 6.0.0 for your stock CLI. If it’s already installed, the demo can use it even when another version is active. Clones share the same toolchain.

EEZ is a Foundry dependency pinned as a Git submodule at `lib/eez-core-protocol`. A plain `git clone` is enough. Bootstrap initializes the submodule and its nested dependencies at their recorded commits.

```sh
make counter-demo  # build, start the local network, deploy, run both directions
make test-e2e      # exercise success, rollback, replay, and recovery on this network
make network-down  # stop the Aztec node and the Anvil it owns
```

The counter demo runs a public Noir counter on Aztec and a Solidity counter on Anvil. Each caller increments the counter on the other chain and stores the return value in the originating transaction. On a fresh deployment, both counters start at 7. Look for two receipts with `"status": "settled"` and `"result": 8`, one for each direction. The end-to-end tests deliberately submit transactions that revert and print `PASS` when the rollback matches the expected state.

<details>
<summary>First-time setup or a missing command</summary>

The first install uses Python 3, make, and a C/C++ compiler to build a native npm dependency. Bootstrap reuses `flock` from your PATH. If it is missing, bootstrap installs it with Homebrew on macOS or with APT, DNF, YUM, Zypper, or Pacman on Linux. The Linux install uses `sudo` when run as a regular user.

- **macOS.** Xcode Command Line Tools provide Git, make, and the compiler (`xcode-select --install` if missing). Check `bash --version`. If you have Apple’s Bash 3.2, install `bash` with Homebrew and put it on PATH. If `realpath` or `sort -V` is unavailable, install `coreutils` and add `$(brew --prefix coreutils)/libexec/gnubin` to PATH. [Aztec macOS instructions](https://docs.aztec.network/developers/getting_started_on_local_network)
- **Linux (glibc).** Developer workstations usually have Bash, Git, curl, tar, ps, and system certificates. If you're missing the compiler or Python, the relevant packages are `build-essential` and `python3` on Debian or Ubuntu, or `make gcc gcc-c++ python3` on Fedora. The `util-linux` package supplies `flock`.

The optional `make eez-reference` runner uses `jq`. If needed, install it with your package manager.

</details>

`make network-up` starts and deploys without running either counter. Calling it again reuses the running instance. `make counter-demo` prints before/after state, both transaction hashes, the EVM block, and the Aztec checkpoint number and archive root. Subsequent demos increment the current counters. Starting after shutdown creates a fresh network with its own deployment directory.

Both RPCs listen on loopback. `.state/active/network.json` contains the ports. `deployment.json` records the contract addresses. Each successful receipt can be reconstructed while that network is running with `node src/recover.ts <operation-id>`.

`make typecheck` checks the TypeScript against contract ABIs generated from the build. `make eez-reference` runs the two upstream EVM-only scenarios, `counter` and `counterL2`, sequentially. It builds just the reference scripts and their dependencies and uses the upstream runner unmodified.

The GitHub Actions workflow tests native Linux, Apple Silicon macOS, and Intel macOS. Each job builds the contracts, runs both directions and the failure tests, checks reuse and shutdown of the node, and runs the EEZ reference scenarios. [CI workflow](.github/workflows/local-demo.yml)

## Test your own contracts

`make eez-up` starts or reuses the local network and deploys a shared Noir router. Leave it running while you deploy and register additional application pairs. The custom workflow shares the counter demo’s Anvil instance, Aztec node, publisher, settlement contract, and EEZ registry. Use `make eez-call REQUEST=batch.json` to submit a batch to registered application pairs. Single static reads require network version 2 or later, and ordered batches require version 3. To keep an older deployment running, use `export EEZ_RUN_DIR="$PWD/.state/ordered"` before the commands below to start a separate network. Its RPC URLs, addresses and receipts live in `$EEZ_RUN_DIR/active`.

Try a complete example from the repository root:

```sh
make pricebook-demo
active="${EEZ_RUN_DIR:-.state}/active"
make eez-register REQUEST="$active/example-pair.json"
make eez-call REQUEST="$active/example-to-aztec.json"
make eez-call REQUEST="$active/example-to-ethereum.json"
make eez-call REQUEST="$active/example-read-aztec.json"
make eez-call REQUEST="$active/example-read-ethereum.json"
make eez-call REQUEST="$active/example-batch-to-aztec.json"
make eez-call REQUEST="$active/example-batch-to-ethereum.json"
```

The example deploys two price books. The Solidity buyer calls `proxy.price(quantity)`, checks the returned price against its ceiling, and stores it. In the reverse direction the Noir book calls Ethereum through the router and stores the Solidity price. The two contracts deliberately quote different prices. A failing ceiling rolls back both application writes. The example saves usable JSON requests with the actual deployment addresses. [Example driver](examples/custom/demo.ts) · [Solidity application](contracts/examples/PriceBook.sol) · [Noir application](examples/custom/noir/src/main.nr)

**Bring your own pair.** Run `make eez-up`. Use `network.json` in the active directory for the Anvil (`l1`) and Aztec (`l2`) endpoints, `custom.json` for the router, and `deployment.json` for the L1 settlement contract. Deploy your EVM contract and publicly deploy your Noir instance using their usual tools. Implement the entry points for the directions you want:

| Direction | Application interface |
|---|---|
| Ethereum → Aztec | The settlement contract invokes your Solidity application with `callback` calldata. Your application calls the returned EEZ proxy address using the remote function's Solidity ABI. In Noir implement the public method `eez_receive(sender: Field, selector: u32, args: [Field; 17]) -> [Field; 17]`. Check that the router is the immediate caller before using `sender` as the remote Solidity application's address. Dispatch on the four-byte Ethereum selector and return the ABI-encoded result. |
| Aztec → Ethereum | In Noir implement the public method `eez_start(id: Field, target: Field, selector: u32, args: [Field; 17], extra: [Field; 17])`. Authenticate the router. For a mutable call, consume the result once using `self.call(EEZRouter::at(router).call_ethereum(id, target, selector, args))`. Your function can use the returned bytes immediately. The Solidity destination receives normal calldata, sees the EEZ proxy for the Noir application as `msg.sender`, and can be an existing contract. |

The example's [Nargo.toml](examples/custom/noir/Nargo.toml) imports the typed router interface. A contract on the calling side can wrap an existing application. For access-controlled Solidity callbacks, check the settlement contract as the local caller.

1. Put the deployed addresses in a JSON file with keys `noirApp` (32-byte hex) and `evmApp` (20-byte hex). Run `make eez-register REQUEST=pair.json`. Registration is per network, is safe to repeat, and prints the proxy for this Noir address. Multiple pairs can share the same router, registry and rollup.
2. Create a request JSON with the same addresses, `direction` (`ethereum-to-aztec` or `aztec-to-ethereum`) and `data` (the destination function selector and encoded arguments). For Ethereum → Aztec also provide `callback`. For Aztec → Ethereum an optional hex `extra` passes local arguments to the Noir caller. Set the shell variable `proxy` to the address printed by registration before encoding the example callback. These commands encode both fields with the bundled Foundry tool.

   ```sh
   cast_bin="${AZTEC_HOME:-$HOME/.aztec}/versions/6.0.0/bin/aztec-cast"
   "$cast_bin" calldata 'price(uint256)' 7                        # data
   "$cast_bin" calldata 'buy(address,uint256,uint256)' "$proxy" 7 21  # callback
   ```

3. Run `make eez-call REQUEST=request.json`. A settled receipt includes the L1 transaction, the Aztec checkpoint and the raw remote return bytes. Operations that submit an Aztec transaction also include its hash. Supply a stable nonzero 32-byte lowercase hex `id` with its high 16 bits clear to retry the same operation. Omitting it starts a new operation each time.

Use `node src/recover.ts <id>` to recover a successful settlement or a mined, reverted Ethereum-origin static read or static-only batch. The command prefers a successful settlement for the ID. A reverted read emits no settlement event, so recovery uses its recorded transaction hash or searches local Anvil block history. A proposal rejected before mining has no L1 receipt. Run `make network-down` to stop this network.

### Cross-chain static reads

Set the JSON boolean `"isStatic": true` in the request you pass to `make eez-call`. Omit it for a mutable call. Use a distinct operation ID when changing modes. The caller can use the return value in a local write.

| Direction | How the application reads |
|---|---|
| Ethereum → Aztec | Declare the remote function `view` in your Solidity proxy interface and invoke it from the supplied callback. Dispatch its selector inside the Noir contract’s existing `eez_receive`. The router simulates that handler in an AVM static frame. Getters that inspect block number or time see the Aztec simulator’s predicted next-block context. The composer posts the signed result as an EEZ static entry pinned to the native archive and invokes the callback in the same L1 transaction. |
| Aztec → Ethereum | In `eez_start`, call `self.call(EEZRouter::at(router).static_call_ethereum(id, target, selector, args))` once to request the read and obtain its bytes. A Noir view can inspect the same quote with `self.view(EEZRouter::at(router).read_ethereum(id, target, selector, args))` before dispatch. The router checks the calling app, operation, target and calldata. EEZ executes the Solidity getter through the app’s proxy under EVM `STATICCALL` and checks its return bytes before the caller’s checkpoint can settle. |

Ordinary Aztec transactions advance the native archive and its EEZ root together. A standalone Ethereum-origin lookup uses the current checkpoint without sending an Aztec transaction. If that checkpoint changes before the L1 transaction lands, settlement reverts. A fresh operation ID requests a new quote. The EEZ proxy resolves the prepared read for the registered caller, calldata, root and verification block. [EEZ static entry specification](lib/eez-core-protocol/docs/STATIC_ENTRY.md)

### Ordered batches

Pass a JSON object with a `calls` array and an optional batch-level `id` to `make eez-call REQUEST=batch.json`. Each element uses the single-call fields above and can address any registered pair. Choose one originating chain for the batch. Set `isStatic` on individual reads and list the calls in execution order. For example, this creates a read → write → read on Ethereum from the example's saved requests.

```sh
active="${EEZ_RUN_DIR:-.state}/active"
jq -s '{calls: [.[0], .[1], .[0]]}' \
  "$active/example-read-ethereum.json" "$active/example-to-ethereum.json" > batch.json
make eez-call REQUEST=batch.json
```

The receipt contains an ordered `results` array and one Ethereum transaction hash. A later getter sees an earlier write. An application revert or a return-value mismatch aborts the entire batch.

After settlement, a retry with the same ID and the same ordered requests returns the original receipt. If the intent file is missing, the SDK compares the request with the mined settlement before submitting anything. Reusing an ID for a different request, including through the counter SDK, raises an operation ID conflict. New Aztec-origin settlements include a hash of the source-only `extra` bytes. For older settlements, a retry with a missing intent needs the original signed Aztec transaction to verify those bytes. Receipt lookup with `node src/recover.ts <id>` needs only `network.json` and `deployment.json` on a running network.

- **Ethereum origin.** Provide a callback on the first row. A callback on a later row starts another application invocation. Omit it when the preceding callback makes that proxy call itself. A single Solidity function can issue a view call, a mutable call, and another view call. Each remote read executes in an AVM static frame. A batch made entirely of remote reads pins the existing native archive. A batch containing writes executes one Aztec transaction. Reads between writes are pinned to the local attester's commitment to that executed prefix. The first and last EEZ roots correspond to the native parent and final archive. A static entry supplies reusable return bytes at its pinned root. The Solidity callback determines which lookups it issues.
- **Aztec origin.** The wallet invokes `eez_start` once per listed row in one Aztec transaction. The composer quotes the ordered EVM calls in one reversible execution through the real proxies. At settlement EEZ performs the calls in that order and verifies their return bytes against the rolling hash. Each static row enters the EVM destination under `STATICCALL`.

The pinned Aztec account entrypoint accepts up to five application calls per transaction. Both chains' normal execution and gas limits apply. Every accepted batch posts once to the registry.

**Wire format and scope.** Each Noir buffer is a byte length followed by sixteen big-endian 128-bit chunks. The last chunk is padded on the right with zeros, and unused chunks are zero. For example an ABI-encoded `uint256(7)` is `[32, 0, 7, 0, …]`. This preserves all 256 bits of an EVM word. The call arguments (after the four-byte selector), return data and optional local arguments each support up to 256 bytes. The caller chooses their ABI. A void return is an all-zero buffer.

The local composer supports public, zero-ETH calls. The Make entry points serialize submissions to the network. A rejected settlement or application revert aborts the composed action. Private cross-chain calls, nested cross-chain calls, cross-chain ETH accounting and catching a remote revert as return data are outside this profile. Each application pair uses the same local ECDSA attester and development proving configuration as the counter demo.

## Swap private Aztec tokens on Anvil

```sh
make swap-demo
make eez-call REQUEST="${EEZ_RUN_DIR:-.state}/active/swap-request.json"  # retrieve the same receipt
make network-down
```

Each run deploys two reference tokens on Aztec 6.0.0. On Anvil it deploys the corresponding ERC-20s, a funded vault, and a fee-free constant-product pool. Alice starts with 100 private A backed by 100 ERC-20 A in the vault. All amounts are whole token units.

1. Alice unshields 30 A into her public balance. In the same wallet transaction she authorizes the Noir swap app to burn exactly 30 A for each of the two example operation IDs.
2. The pool initially quotes 58 B. An independent trader sells A after the quote, reducing the output to 48 B. The first swap requires 58, so settlement fails. The example checks that Alice still has 70 private A and 30 public A, that zero B was issued, and that the pool recorded only the independent trade.
3. Alice submits a fresh swap with a minimum of 48 B. Her Noir app burns the 30 public A and calls the vault through EEZ. On Anvil the vault exchanges 30 ERC-20 A for 48 ERC-20 B. The app mints the returned amount to Alice’s public B balance. The driver verifies both Aztec token supplies against the underlying vault balances.
4. Alice shields all 48 B, then sends 1 B privately to a second account to demonstrate spendability. She finishes with 70 private A, 47 private B, and zero public A or B.

The burn, L1 swap, and public mint settle together. Unshielding and shielding are separate Aztec wallet transactions. The swap amounts and ERC-20 transfers are public. This example uses the demo’s local attester and development proving settings. [Example driver](examples/swap/demo.ts) · [Noir swap app](examples/swap/noir/src/main.nr) · [Anvil vault and pool](contracts/examples/SwapVault.sol)

The active directory contains `swap-request.json` with the successful operation ID. A retry returns its original receipt. The driver also prints the name of the matching `swap-deployment-<id>.json` file with the token, vault, pool and application addresses.

## Hardware measured

The demo and end-to-end tests passed on a **2-vCPU Linux VM with 7.7 GiB RAM**, using the CPU for all execution. With tools and compiler outputs cached, the final run took **106 seconds** to start a fresh network, deploy, run both demos and all end-to-end tests, and shut down. Peak combined resident memory for the command and its child processes was **1.85 GiB**, sampled every half second. The OS and unrelated processes need additional memory.

On disk, the pinned Aztec toolchain occupied 1.46 GiB and the Noir dependency cache occupied 496 MiB. Allow additional room for compiler downloads, EEZ sources and build outputs, and the retained deployment data for each run. The two-counter reference build peaked at 421 MiB maximum process RSS. Separately compiling all 247 upstream Solidity files took about 16½ minutes and peaked at 4.65 GiB maximum process RSS.

## How calls with an Aztec transaction settle

1. The composer simulates the target and records a signed user request for an Ethereum-origin call, or loads a one-use, operator-authorized return value for an Aztec-origin call. The Noir caller consumes that value through its dispatcher and uses it immediately. A successful Noir execution emits a public log containing the operation ID, direction, and actual result.
2. The local sequencer builds an actual Aztec checkpoint. The adapter reads the application’s log from the executed transaction, matches the intent, and signs the EEZ public-input digest. The signature binds the deployment, transition roots, Aztec transaction, and EEZ entry. A wrong simulation result either fails that match or fails EEZ’s rolling-hash check during Ethereum execution.
3. The publisher proposes the Aztec checkpoint, submits a mock epoch proof covering that checkpoint, and executes the EEZ settlement in one strict Multicall3 call with the native blob sidecar. The rollup verifies the epoch prefix’s headers and blob opening, calls its development verifier, and advances its proven checkpoint. A failure in any of the three calls reverts all three. The node discards its provisional Aztec state after a rejected proposal.
4. The Solidity settlement contract verifies the native checkpoint and archive, posts the batch through the pinned EEZ registry, and checks that the EEZ root advanced. For an Ethereum-origin operation, the posting hook calls the Solidity application and the application gets the Noir result through its EEZ proxy. For an Aztec-origin operation, the immediate EEZ entry executes the Solidity counter and checks its return.
5. On a fresh network, recovery requires the native `CheckpointProposed`, native `L2ProofVerified`, and EEZ settlement events for the same checkpoint in one successful L1 receipt. The receipt’s `mockProofLogIndex` identifies the proof event. Recovery also confirms the historical archive and checks the Aztec transaction’s execution and checkpoint status. Older networks keep their original receipt format. The journal records a signed Aztec transaction before broadcast so retries can use its original hash. Make serializes submissions while each batch retains its internal call order.

The Node module loader installs the integration hooks in memory for Aztec 6.0.0. It checks the expected upstream code before applying each hook. The installed package stays reusable across fresh demo networks.

## Verification and trust model

The end-to-end suite reads both applications independently. It checks both call directions, both late caller reverts, an independently changed target that invalidates a quote, a rejected native checkpoint after an Ethereum write, and receipt recovery by a fresh composer process. It also checks that retrying an operation ID produces exactly one settlement.

The local operator controls sequencing and the ECDSA attester. Aztec’s development verifier accepts an empty validity proof. The same-block proof event demonstrates atomic submission and rollback under that verifier. Production validity proofs and their generation time are outside this demo. The custom application interface covers public, zero-value calls and static reads. Rollback assertions cover the target counter and caller’s stored result. The preparatory table load has its own transaction, and each chain accounts for its own fees. The native Aztec rollup, AVM execution, EEZ registry, ECDSA verification, cross-chain proxy, and Anvil receipts run as real components. All bundled identities are public development identities.

## Sources

- The reference contracts and both counter scenarios come from the EEZ demo’s pinned revision. [EEZ counter walkthrough](https://build.eez.io/dapp-developers/qs0-one-call-two-rollups.html) · [Reference run and core protocol pin](https://github.com/eez-association/eez-demos/blob/42f6baaf394768c24fd4118461f77ad38b9f078e/docs/quickstart-runs.md)
- EEZ defines the verification, entry consumption, protected L2 dispatch, and proof obligations. [Chain integration guide](https://docs.eez.io/integrate-a-chain)
- Aztec provides the local network, Foundry toolchain, and automine checkpoint path. [Local network guide](https://docs.aztec.network/developers/getting_started_on_local_network) · [Pinned automine sequencer](https://github.com/aztec-labs-eng/aztec-node/blob/1b6de149f4fe1cde3c5fb876d3822289f490cd2a/yarn-project/sequencer-client/src/sequencer/automine/automine_sequencer.ts)
