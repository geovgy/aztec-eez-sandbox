# Local Aztec <-> Ethereum EEZ Sandbox

Run an Aztec node and an Anvil Ethereum L1 on your machine. Deploy your own Noir and Solidity contracts, register application pairs, and use EEZ to compose calls in either direction. You can try public writes, static reads, and group calls into ordered batches that settle or roll back together.

Start with `make counter-demo` to see one call in each direction, or jump to [Test your own contracts](#test-your-own-contracts) to deploy an application pair. The sandbox uses a local attester and Aztec's development verifier, so it does not exercise production validity proofs.

## Quickstart on macOS or Linux

Clone this repository and open a terminal in its root directory. Use **Node.js 24.15.0 or newer** with npm.

<details>
<summary>First-time setup or a missing command</summary>

If you use nvm, run `nvm install && nvm use` here to select the version in `.nvmrc` (24.22.1). Check with `node --version` and `npm --version`. [Aztec 6.0.0 version requirements](https://install.aztec-labs.com/6.0.0/versions)

The first build also needs Git, Bash, make, Python 3, and a C/C++ compiler. Install any missing tools for your platform.

- **macOS.** Run `xcode-select --install` if the Command Line Tools are missing. With Homebrew, run `brew install bash coreutils python jq`, then `export PATH="$(brew --prefix bash)/bin:$(brew --prefix coreutils)/libexec/gnubin:$PATH"` in the shell where you run make. This puts modern Bash and GNU utilities on PATH. [Aztec macOS instructions](https://docs.aztec.network/developers/getting_started_on_local_network)
- **Linux (glibc).** On Debian or Ubuntu, run `sudo apt-get update && sudo apt-get install build-essential python3 git curl ca-certificates util-linux jq`. On Fedora, use `sudo dnf install make gcc gcc-c++ python3 git curl ca-certificates util-linux jq`. The request examples below and the upstream reference runner use `jq`.

The first run installs or reuses Aztec 6.0.0 (including Foundry), fetches the pinned EEZ submodule and its dependencies, builds the contracts, and starts Aztec and Anvil.

Clones share the toolchain in `${AZTEC_HOME:-$HOME/.aztec}/versions/6.0.0`. The demo can reuse it even when another version is active. Installing a missing release also selects 6.0.0 for the stock Aztec CLI. If `flock` is missing, bootstrap installs it with Homebrew on macOS or the system package manager on Linux.

</details>

Run the counter demo:

```sh
make counter-demo
```

**On a fresh network, look for two receipts with `"status": "settled"` and `"result": 8`, one in each direction.** Leave the network running to try more calls. Run `make network-down` when finished. The next start creates a fresh deployment.


## Available commands

Run `make` or `make help` for the built-in command summary.

| Command | What it does |
|---|---|
| `make bootstrap` | Install or reuse the toolchain and fetch the pinned dependencies. |
| `make build` | Bootstrap, compile the sandbox contracts, and generate the TypeScript ABIs. |
| `make network-up` | Start or reuse Aztec and Anvil and deploy the counter contracts. |
| `make network-down` | Stop the local network. |
| `make counter-demo` | Increment a counter on each chain. |
| `make pricebook-demo` | Deploy two price books and exercise writes, reads, and batches. |
| `make swap-demo` | Swap tokens on Anvil and shield the proceeds on Aztec. |
| `make eez-up` | Start or reuse the network and deploy the shared Noir router. |
| `make eez-register REQUEST=pair.json` | Register a deployed Noir/Solidity pair and print its proxy address. |
| `make eez-call REQUEST=request.json` | Submit a single call or an ordered batch to registered contracts. |
| `node src/recover.ts <operation-id>` | Look up a receipt on the running network. |
| `make typecheck` | Check TypeScript against the generated contract ABIs. |
| `make test-e2e` | Test settlement, rollback, replay, and recovery. Expected reverts print `PASS`. |
| `make eez-reference` | Run the upstream EVM-only `counter` and `counterL2` scenarios. |

## Demos

### Counter

Run `make counter-demo` to call the public Noir counter from Solidity and the Solidity counter from Noir. Each caller stores the returned value. The output includes before/after state, both transaction hashes, and the Aztec checkpoint. Running it again increments the existing counters.

### Price book

Run the demo, then use its saved requests to make EEZ calls in either direction.

```sh
make pricebook-demo
active="${EEZ_RUN_DIR:-.state}/active"
make eez-call REQUEST="$active/example-to-aztec.json"
make eez-call REQUEST="$active/example-to-ethereum.json"
make eez-call REQUEST="$active/example-read-aztec.json"
make eez-call REQUEST="$active/example-read-ethereum.json"
make eez-call REQUEST="$active/example-batch-to-aztec.json"
make eez-call REQUEST="$active/example-batch-to-ethereum.json"
```

The example deploys two price books. The Solidity buyer calls `proxy.price(quantity)`, checks the returned price against its ceiling, and stores it. In the reverse direction the Noir book calls Ethereum through the router and stores the Solidity price. The two contracts deliberately quote different prices. A failing ceiling rolls back both application writes. The example saves usable JSON requests with the actual deployment addresses. [Example driver](examples/custom/demo.ts) · [Solidity application](contracts/examples/PriceBook.sol) · [Noir application](examples/custom/noir/src/main.nr)

### Swap private Aztec tokens on Anvil

```sh
make swap-demo
make eez-call REQUEST="${EEZ_RUN_DIR:-.state}/active/swap-request.json"  # retrieve the same receipt
```

Each run deploys two reference tokens on Aztec 6.0.0. On Anvil it deploys the corresponding ERC-20s, a funded vault, and a fee-free constant-product pool. Alice starts with 100 private A backed by 100 ERC-20 A in the vault. All amounts are whole token units.

1. Alice unshields 30 A into her public balance. In the same wallet transaction she authorizes the Noir swap app to burn exactly 30 A for each of the two example operation IDs.
2. The pool initially quotes 58 B. An independent trader sells A after the quote, reducing the output to 48 B. The first swap requires 58, so settlement fails. The example checks that Alice still has 70 private A and 30 public A, that zero B was issued, and that the pool recorded only the independent trade.
3. Alice submits a fresh swap with a minimum of 48 B. Her Noir app burns the 30 public A and calls the vault through EEZ. On Anvil the vault exchanges 30 ERC-20 A for 48 ERC-20 B. The app mints the returned amount to Alice’s public B balance. The driver verifies both Aztec token supplies against the underlying vault balances.
4. Alice shields all 48 B, then sends 1 B privately to a second account to demonstrate spendability. She finishes with 70 private A, 47 private B, and zero public A or B.

The burn, L1 swap, and public mint settle together. Unshielding and shielding are separate Aztec wallet transactions. The swap amounts and ERC-20 transfers are public. This example uses the demo’s local attester and development proving settings. [Example driver](examples/swap/demo.ts) · [Noir swap app](examples/swap/noir/src/main.nr) · [Anvil vault and pool](contracts/examples/SwapVault.sol)

The active directory contains `swap-request.json` with the successful operation ID. A retry returns its original receipt. The driver also prints the name of the matching `swap-deployment-<id>.json` file with the token, vault, pool and application addresses.

## Test your own contracts

### Deploy and register your pair

```sh
make eez-up
active="${EEZ_RUN_DIR:-.state}/active"
cat "$active/network.json" "$active/deployment.json" "$active/custom.json"
```

1. Pick the call directions your application needs and implement the entry points below.
2. Compile and deploy your Solidity contract to the Anvil RPC (`l1` in `network.json`). Use `settlement` from `deployment.json` if its constructor takes the local settlement contract. Save the deployed address as `evmApp`.
3. Compile and **publicly deploy** your Noir instance to the Aztec RPC (`l2` in `network.json`). The PriceBook constructor takes `router` from `custom.json` and the Solidity peer address. For your own pair, adapt the artifacts and constructor arguments in `deployBooks()`, which deploys Solidity first, then Noir with the local Aztec wallet. Save the Noir address as `noirApp`. [Deployment example](examples/custom/demo.ts)

| Direction | Application interface |
|---|---|
| Ethereum → Aztec | The settlement contract invokes your Solidity application with `callback` calldata. Your application calls the returned EEZ proxy address using the remote function's Solidity ABI. In Noir implement the public method `eez_receive(sender: Field, selector: u32, args: [Field; 17]) -> [Field; 17]`. Check that the router is the immediate caller before using `sender` as the remote Solidity application's address. Dispatch on the four-byte Ethereum selector and return the ABI-encoded result. |
| Aztec → Ethereum | In Noir implement the public method `eez_start(id: Field, target: Field, selector: u32, args: [Field; 17], extra: [Field; 17])`. Authenticate the router. For a mutable call, consume the result once using `self.call(EEZRouter::at(router).call_ethereum(id, target, selector, args))`. Your function can use the returned bytes immediately. The Solidity destination receives normal calldata, sees the EEZ proxy for the Noir application as `msg.sender`, and can be an existing contract. |

The example's [Nargo.toml](examples/custom/noir/Nargo.toml) imports the typed router interface. A contract on the calling side can wrap an existing application. For access-controlled Solidity callbacks, check the settlement contract as the local caller.

Save the two deployed addresses in `pair.json`, replacing the placeholders with your 32-byte Noir address and 20-byte EVM address.

```json
{
  "noirApp": "<deployed Noir address>",
  "evmApp": "<deployed Solidity address>"
}
```

If you ran `make pricebook-demo`, you can use its deployed pair for the walkthrough with `cp "${EEZ_RUN_DIR:-.state}/active/example-pair.json" pair.json`. Register the pair and save its proxy address for the Ethereum callback. Registration is per network and safe to repeat.

```sh
proxy=$(make -s eez-register REQUEST=pair.json | jq -er '.proxy')
```

### Run EEZ calls

Use the same `pair.json` to build a request. Here the Noir caller invokes the Solidity PriceBook’s `price(7)` and receives 35. Substitute your destination function’s signature and arguments when calling your own contract.

```sh
cast_bin="${AZTEC_HOME:-$HOME/.aztec}/versions/6.0.0/bin/aztec-cast"
data=$("$cast_bin" calldata 'price(uint256)' 7)
jq --arg data "$data" '. + {direction: "aztec-to-ethereum", data: $data}' pair.json > request.json
make eez-call REQUEST=request.json
```

For the reverse direction, supply the Solidity caller’s `callback` as well as the remote `data`. Run this in the same shell to use the `proxy` and `data` from above. The Noir PriceBook returns 21, which meets the Solidity buyer’s ceiling.

```sh
callback=$("$cast_bin" calldata 'buy(address,uint256,uint256)' "$proxy" 7 21)
jq --arg data "$data" --arg callback "$callback" \
  '. + {direction: "ethereum-to-aztec", data: $data, callback: $callback}' pair.json > request.json
make eez-call REQUEST=request.json
```

A settled receipt includes the L1 transaction, the Aztec checkpoint, and the raw remote return bytes. Operations that submit an Aztec transaction also include its hash. Aztec-origin calls accept optional hex `extra` arguments for the Noir caller. To retry the same operation, supply a stable nonzero 32-byte lowercase hex `id` with its high 16 bits clear. Omitting it starts a new operation each time.

Use `node src/recover.ts <id>` to recover a successful settlement or a mined, reverted Ethereum-origin static read or static-only batch. The command prefers a successful settlement for the ID. A reverted read emits no settlement event, so recovery uses its recorded transaction hash or searches local Anvil block history. A proposal rejected before mining has no L1 receipt. Run `make network-down` to stop this network.

### Cross-chain static reads

Single static reads require network version 2 or later. Set the JSON boolean `"isStatic": true` in the request you pass to `make eez-call`. Omit it for a mutable call. Use a distinct operation ID when changing modes. The caller can use the return value in a local write.

| Direction | How the application reads |
|---|---|
| Ethereum → Aztec | Declare the remote function `view` in your Solidity proxy interface and invoke it from the supplied callback. Dispatch its selector inside the Noir contract’s existing `eez_receive`. The router simulates that handler in an AVM static frame. Getters that inspect block number or time see the Aztec simulator’s predicted next-block context. The composer posts the signed result as an EEZ static entry pinned to the native archive and invokes the callback in the same L1 transaction. |
| Aztec → Ethereum | In `eez_start`, call `self.call(EEZRouter::at(router).static_call_ethereum(id, target, selector, args))` once to request the read and obtain its bytes. A Noir view can inspect the same quote with `self.view(EEZRouter::at(router).read_ethereum(id, target, selector, args))` before dispatch. The router checks the calling app, operation, target and calldata. EEZ executes the Solidity getter through the app’s proxy under EVM `STATICCALL` and checks its return bytes before the caller’s checkpoint can settle. |

Ordinary Aztec transactions advance the native archive and its EEZ root together. A standalone Ethereum-origin lookup uses the current checkpoint without sending an Aztec transaction. If that checkpoint changes before the L1 transaction lands, settlement reverts. A fresh operation ID requests a new quote. The EEZ proxy resolves the prepared read for the registered caller, calldata, root and verification block. [EEZ static entry specification](lib/eez-core-protocol/docs/STATIC_ENTRY.md)

### Ordered batches

Ordered batches require network version 3. To keep an older network running, use `export EEZ_RUN_DIR="$PWD/.state/ordered"` before starting a separate network with `make eez-up`.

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

## How calls with an Aztec transaction settle

1. The composer simulates the target and records a signed user request for an Ethereum-origin call, or loads a one-use, operator-authorized return value for an Aztec-origin call. The Noir caller consumes that value through its dispatcher and uses it immediately. A successful Noir execution emits a public log containing the operation ID, direction, and actual result.
2. The local sequencer builds an actual Aztec checkpoint. The adapter reads the application’s log from the executed transaction, matches the intent, and signs the EEZ public-input digest. The signature binds the deployment, transition roots, Aztec transaction, and EEZ entry. A wrong simulation result either fails that match or fails EEZ’s rolling-hash check during Ethereum execution.
3. The publisher proposes the Aztec checkpoint, submits a mock epoch proof covering that checkpoint, and executes the EEZ settlement in one strict Multicall3 call with the native blob sidecar. The rollup verifies the epoch prefix’s headers and blob opening, calls its development verifier, and advances its proven checkpoint. A failure in any of the three calls reverts all three. The node discards its provisional Aztec state after a rejected proposal.
4. The Solidity settlement contract verifies the native checkpoint and archive, posts the batch through the pinned EEZ registry, and checks that the EEZ root advanced. For an Ethereum-origin operation, the posting hook calls the Solidity application and the application gets the Noir result through its EEZ proxy. For an Aztec-origin operation, the immediate EEZ entry executes the Solidity counter and checks its return.
5. On a fresh network, recovery requires the native `CheckpointProposed`, native `L2ProofVerified`, and EEZ settlement events for the same checkpoint in one successful L1 receipt. The receipt’s `mockProofLogIndex` identifies the proof event. Recovery also confirms the historical archive and checks the Aztec transaction’s execution and checkpoint status. Older networks keep their original receipt format. The journal records a signed Aztec transaction before broadcast so retries can use its original hash. Make serializes submissions while each batch retains its internal call order.

The Node module loader installs the integration hooks in memory for Aztec 6.0.0. It checks the expected upstream code before applying each hook. The installed package stays reusable across fresh demo networks.

## Verification and trust model

The GitHub Actions workflow runs the demos, failure tests, network reuse and shutdown checks, and EEZ reference scenarios on native Linux, Apple Silicon macOS, and Intel macOS. [CI workflow](.github/workflows/local-demo.yml)

The end-to-end suite reads both applications independently. It checks both call directions, both late caller reverts, an independently changed target that invalidates a quote, a rejected native checkpoint after an Ethereum write, and receipt recovery by a fresh composer process. It also checks that retrying an operation ID produces exactly one settlement.

The local operator controls sequencing and the ECDSA attester. Aztec’s development verifier accepts an empty validity proof. The same-block proof event demonstrates atomic submission and rollback under that verifier. Production validity proofs and their generation time are outside this demo. The custom application interface covers public, zero-value calls and static reads. Rollback assertions cover the target counter and caller’s stored result. The preparatory table load has its own transaction, and each chain accounts for its own fees. The native Aztec rollup, AVM execution, EEZ registry, ECDSA verification, cross-chain proxy, and Anvil receipts run as real components. All bundled identities are public development identities.

## Sources

- The reference contracts and both counter scenarios come from the EEZ demo’s pinned revision. [EEZ counter walkthrough](https://build.eez.io/dapp-developers/qs0-one-call-two-rollups.html) · [Reference run and core protocol pin](https://github.com/eez-association/eez-demos/blob/42f6baaf394768c24fd4118461f77ad38b9f078e/docs/quickstart-runs.md)
- EEZ defines the verification, entry consumption, protected L2 dispatch, and proof obligations. [Chain integration guide](https://docs.eez.io/integrate-a-chain)
- Aztec provides the local network, Foundry toolchain, and automine checkpoint path. [Local network guide](https://docs.aztec.network/developers/getting_started_on_local_network) · [Pinned automine sequencer](https://github.com/aztec-labs-eng/aztec-node/blob/1b6de149f4fe1cde3c5fb876d3822289f490cd2a/yarn-project/sequencer-client/src/sequencer/automine/automine_sequencer.ts)
