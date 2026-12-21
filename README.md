# Local Aztec <-> Ethereum EEZ Sandbox

Run an Aztec node and an Anvil Ethereum L1 on your machine. Deploy your own Noir and Solidity contracts, register the remote contract’s address, and submit your application's outer call. The composer discovers the proxy calls in either direction. You can try public writes, static reads, and group calls into ordered batches that settle or roll back together. The default network uses a local attester and Aztec’s development verifier. You can also [run multiple Aztec rollups](#multiple-aztec-rollups-on-one-l1), [work with EEZ batches](#eez-batches), or [generate native Aztec proofs](docs/proof-backed-settlement.md).

Deploy the example price books and try a call from your terminal, or register your own contracts on the same network. [Price book](#price-book) · [Test your own contracts](#test-your-own-contracts)

## Quickstart on macOS or Linux

Clone this repository and open a terminal in its root directory. Use **Node.js 24.15.0 or newer** with npm.

<details>
<summary>First-time setup or a missing command</summary>

If you use nvm, run `nvm install && nvm use` here to select the version in `.nvmrc` (24.22.1). Check with `node --version` and `npm --version`. [Aztec 6.0.0 version requirements](https://install.aztec-labs.com/6.0.0/versions)

The first build also needs Git, Bash, Python 3, and a C/C++ build toolchain including Make for native dependencies. Install any missing tools for your platform.

- **macOS.** Run `xcode-select --install` if the Command Line Tools are missing. With Homebrew, run `brew install bash coreutils python jq`, then `export PATH="$(brew --prefix bash)/bin:$(brew --prefix coreutils)/libexec/gnubin:$PATH"` in the shell where you run `./aztec-eez`. This puts modern Bash and GNU utilities on PATH. [Aztec macOS instructions](https://docs.aztec.network/developers/getting_started_on_local_network)
- **Linux (glibc).** On Debian or Ubuntu, run `sudo apt-get update && sudo apt-get install build-essential python3 git curl ca-certificates util-linux jq`. On Fedora, use `sudo dnf install make gcc gcc-c++ python3 git curl ca-certificates util-linux jq`. The upstream reference runner and CLI tests use `jq`.

The first run installs or reuses Aztec 6.0.0 (including Foundry), fetches the pinned EEZ submodule and its dependencies, builds the contracts, and starts Aztec and Anvil.

Clones share the toolchain in `${AZTEC_HOME:-$HOME/.aztec}/versions/6.0.0`. The demo can reuse it even when another version is active. Installing a missing release also selects 6.0.0 for the stock Aztec CLI. If `flock` is missing, bootstrap installs it with Homebrew on macOS or the system package manager on Linux.

</details>

Deploy the example and submit a Solidity purchase. The application calls its registered proxy to obtain the price from Aztec.

```sh
./aztec-eez deploy pricebook
./aztec-eez compose --chain ethereum books 'buy(uint256,uint256)' 7 21
```

The receipt contains `"status": "settled"` and the ABI-encoded price of 21 in `results`. Leave the network running to try the data-dependent purchase below. Run `./aztec-eez down` when finished. The next start creates a fresh deployment.

If setup stops while the nodes are running, keep the active state directory and repeat the original `./aztec-eez up` or `./aztec-eez multi-up` command with the same `EEZ_RUN_DIR`. Setup checks outstanding Aztec transactions, reuses signed Ethereum transactions and rebuilds the routing files. On a matching installation that predates the deployment journal, it can recover the original contract addresses from the first Aztec checkpoint and the subsequent Anvil transactions. `./aztec-eez test multi` interrupts registration and joint deployment, then checks that the same contracts handle new requests.

### Run `aztec-eez` from any directory

Run `make install` once from the repository root. It links `~/.local/bin/aztec-eez` to this checkout. Any shell with that directory on `PATH` can use `aztec-eez` in place of `./aztec-eez`.

If the installer prints a PATH hint, add `export PATH="$HOME/.local/bin:$PATH"` to your Bash or Zsh startup file and open a new terminal. In Fish, run `fish_add_path "$HOME/.local/bin"` once. To choose a different directory, use `make install PREFIX=/path/to/prefix`. The link goes in `/path/to/prefix/bin`.

```sh
aztec-eez --help
aztec-eez up
aztec-eez compose --file request.json
```

Keep the checkout in place. The CLI uses its sandbox and reads `request.json` from your current directory. Run `make uninstall` from the checkout to remove the link. Use the same `PREFIX` if you changed it.

## Available commands

Run `./aztec-eez` or `./aztec-eez --help` for the command summary. Help works before the first build. Deployment, demo and sandbox test commands start or reuse the network automatically. Registration, composition, simulation, submission and recovery use an existing deployment. Run `./aztec-eez up` first when bringing your own contracts.

User-supplied file paths and `--app` paths are relative to the directory where you invoke the CLI. The default starter and `.state` directory live in this checkout. Set `EEZ_RUN_DIR` to use a separate network directory. Use `EEZ_STATE` to point a recovery command at a specific directory of saved metadata.

Existing scripts can keep using the [Make targets for sandbox commands](docs/cli-proposal.md#command-mapping).

| Command | What it does |
|---|---|
| `make install` / `make uninstall` | [Add or remove the `aztec-eez` command](#run-aztec-eez-from-any-directory) for this checkout. |
| `./aztec-eez bootstrap` | Install or reuse the toolchain and fetch the pinned dependencies. |
| `./aztec-eez build` | Bootstrap, compile the sandbox contracts, and generate the TypeScript ABIs. |
| `./aztec-eez network up [--rollups N]` | Start or reuse Aztec and Anvil and deploy the counter contracts. |
| `./aztec-eez down` | Stop the local network. |
| `./aztec-eez demo counter` | Increment a counter on each chain. |
| `./aztec-eez build pricebook` | Start or reuse EEZ and compile the price books without deploying them. |
| `./aztec-eez deploy pricebook` | Deploy both price books, bind their EEZ proxies and save the CLI alias `books`. |
| `./aztec-eez register REMOTE_ADDRESS` | Get or create the local proxy for a contract on the other chain. |
| `./aztec-eez compose --chain CHAIN TARGET 'fn(types)' [ARGS...]` | Start on `ethereum` or `aztec` and discover the application's proxy calls. |
| `./aztec-eez demo pricebook` | Run purchases on both chains, including a purchase whose quantity depends on a remote read. |
| `./aztec-eez demo swap` | Swap tokens on Anvil and shield the proceeds on Aztec. |
| `./aztec-eez up [--rollups N]` | Start or reuse the network and deploy the Noir router on each Aztec node. |
| `./aztec-eez deploy` | Start or reuse the sandbox, deploy the starter on both chains, register the pair, and write two requests. Pass `--app examples/my-app` to use your copy. |
| `./aztec-eez register --file pair.json` | Register an explicit Noir/Solidity pair from JSON. |
| `./aztec-eez compose --file request.json` | Submit a saved outer call or ordered batch using native addresses. |
| `./aztec-eez simulate --file request.json` | Preview explicit routes and print return bytes and optional ABI-decoded values without submitting. |
| `./aztec-eez call request.json` | Submit an explicit-route request, such as a starter request you have previewed. |
| `./aztec-eez recover <operation-id>` | Look up a receipt on the running network. |
| `./aztec-eez typecheck` | Check TypeScript against the generated contract ABIs. |
| `./aztec-eez test e2e` | Test settlement, rollback, replay, and recovery. Expected reverts print `PASS`. |
| `./aztec-eez test call-tree` | Test nested public calls in both directions, including read-only trees and rollback. |
| `./aztec-eez test routes` | Check discovery and explicit routes, including rollback and receipt recovery. Generate the compatibility fixtures. |
| `./aztec-eez test parity` | Compare rollback traces with the pinned EEZ fixtures. Check gas shortages, high-gas calls and encoding limits. |
| `./aztec-eez multi-up` | Deploy independent Aztec nodes on one Anvil with a shared EEZ registry. The default is two nodes. |
| `./aztec-eez test multi` | Test Ethereum and Aztec origins, direct and nested joint settlement and failure recovery on a fresh two-node network. |
| `./aztec-eez test multi-many` | Settle three-rollup chains and two-rollup subsets. Verify failed publication, proof selection and crash recovery. |
| `./aztec-eez test multi-sim` | Run the two-node suite with simulated circuits and expire a request while the second prover is running. |
| `./aztec-eez test batch` | Exercise verifier subsets, lifecycle, L2 tables and builder interruption on Anvil. |
| `./aztec-eez test proof` | Verify a pinned Aztec v6 epoch proof and an ECDSA proof in one EEZ batch. |
| `./aztec-eez test circuits` | Evaluate the rollup circuits on fresh checkpoints with simulated proofs and test deadline rejection. |
| `./aztec-eez test prover-broker` | Check broker cancellation, stale output rejection and a fresh settlement through separate v6 proving agents. |
| `./aztec-eez test prover-pool --suite multi-sim` | Run the joint test through two dedicated brokers. [Native suites](docs/proof-backed-settlement.md#dedicated-prover-workers) can use the same harness. |
| `./aztec-eez prover-broker` | Serve the [dedicated native prover](docs/proof-backed-settlement.md#dedicated-prover-workers) on loopback. |
| `./aztec-eez test native-workers` | Cancel an active native proof, check that the worker exits, then generate and verify a fresh inbox proof. |
| `./aztec-eez test native-timing` | Measure two fresh checkpoints on a prover host, including one Ethereum → Aztec settlement. Report proving, inclusion and total time separately. |
| `./aztec-eez test native` | Generate fresh native proofs and verify them in the same transaction as EEZ settlement. See [requirements and timing](docs/proof-backed-settlement.md). |
| `./aztec-eez test native-joint` | Generate both rollups’ proofs for one Aztec → Ethereum → Aztec call, reject a corrupted proof on a fork and recover the original signed block after interruptions. [Measured timing](docs/proof-backed-settlement.md#measured-native-publication) |
| `./aztec-eez test reference` | Run the pinned EEZ accounting and call-pattern tests plus 15 EVM-only scenarios. [Compare with the sandbox tests](docs/eez-parity-plan.md#conformance-baseline). |

Run suites in order with `./aztec-eez test e2e call-tree routes` to share the build and network setup. Suites that create their own networks, such as `./aztec-eez test parity multi`, use separate directories under `.state` and shut down each network after its suite. The first failing step stops the run. To test the CLI without installing Aztec, run `node --test tests/cli.test.mjs`.

The bundled deployers and call commands write JSON to stdout. Setup and compiler output goes to stderr. A reverted submission returns a receipt with a nonzero exit status. Command syntax errors exit with status 2.

## Demos

All three demos bind their proxies during deployment. `--chain` selects where the outer function runs. `TARGET` can be its deployed address or a saved pair name such as `books`. With a name, `--chain ethereum` selects the Solidity contract and `--chain aztec` selects the Noir contract. With an address, the CLI checks it against the selected chain. If you omit the flag, a 20-byte address or a name starts on Ethereum and a 32-byte address starts on Aztec.

For your own contracts, use their addresses directly after proxy setup. The price-book deployer saves `books` locally when it deploys the two contracts.

### Counter

Run `./aztec-eez demo counter` to increment each counter once and verify that the caller stored the returned value. The demo prints before and after values, settlement receipts, and these commands with the actual application addresses filled in.

```sh
./aztec-eez compose --chain ethereum "$evmApp" 'incrementAztec()'              # Ethereum calls the Aztec counter
./aztec-eez compose --chain aztec "$noirApp" 'increment_ethereum_and_store()' # Aztec calls the Ethereum counter
```

Running `./aztec-eez demo counter` again reuses those contracts and continues from their current values.

### Price book

Deployment stores each remote book’s proxy in the contract that calls it. `./aztec-eez deploy pricebook` saves both addresses under the name `books`. Its `buy` method takes a quantity and a ceiling. The composer discovers the call to `remoteBook.price(quantity)` when the buyer executes.

```sh
./aztec-eez deploy pricebook
./aztec-eez compose --chain ethereum books 'buy(uint256,uint256)' 7 21
./aztec-eez compose --chain ethereum books 'buyFromLastPrice()'
```

Look for `"status": "settled"` on each receipt. The first contains one ABI-encoded result, 21. The second buyer method uses the same stored proxy. It reads the current price of 21, adds one, and asks the Noir book to price 22 units. The receipt contains 21 and 66, in order, under one Ethereum transaction hash.

To start on Aztec, select the Noir book with the same alias. Its constructor stored the Aztec proxy for the Solidity book. Starting from the price of 66 above, it reads 66 from Solidity, orders 67 units, and stores the returned price of 335.

```sh
./aztec-eez compose --chain aztec books 'buy_on_ethereum(Field)' 400
```

`./aztec-eez demo pricebook` deploys fresh books, runs all three purchases above, checks that a low ceiling rejects a purchase, and retrieves the successful Aztec-origin receipt by operation ID. [Deployment script](examples/custom/deploy.ts) · [Demo assertions](examples/custom/demo.ts) · [Solidity application](contracts/examples/PriceBook.sol) · [Noir application](examples/custom/noir/src/main.nr)

### Swap private Aztec tokens on Anvil

```sh
./aztec-eez demo swap
```

Each run deploys a vault on Anvil and a swap app on Aztec 6.0.0. The vault deployer registers standard, exact-transfer ERC-20s and creates fee-free constant-product pools. Each registration pairs one ERC-20 with one empty Aztec token controlled by the app. The EEZ call installs the same mapping on both chains. A token can belong to several pools, and either member of a pair can be sold. Amounts use the underlying token’s smallest unit. The example assets have zero decimals.

The driver starts by registering A and B, funding the A/B pool and depositing 100 A for Alice. She shields the 100 A on Aztec. The vault holds the underlying 100 ERC-20 A.

1. Alice unshields 30 A into her public balance. In the same wallet transaction she authorizes the Noir swap app to burn exactly 30 A once, using the app’s current burn nonce.
2. The pool initially quotes 58 B. An independent trader sells A after the quote, reducing the output to 48 B. The first swap requires 58, so settlement fails. The example checks that Alice still has 70 private A and 30 public A, that zero B was issued, and that the pool recorded only the independent trade.
3. Alice calls the Noir app’s `swap(Field,Field,u128,u128)` with the underlying A and B addresses, 30 A and a new minimum of 48 B. The failed settlement rolled back the burn and nonce, so the same approval is still valid. The Noir app calls its stored vault proxy. On Anvil the vault exchanges 30 ERC-20 A for 48 ERC-20 B. The app mints that amount to Alice’s public B balance. The driver verifies both Aztec token supplies against the underlying vault balances.
4. Alice shields all 48 B, then sends 1 B privately to a second account to demonstrate spendability. At this point she holds 70 private A, 47 private B, and zero public A or B.

The burn, L1 swap, and public mint settle together. Unshielding and shielding are separate Aztec wallet transactions. The swap amounts and ERC-20 transfers are public. This example uses the demo’s local attester and development proving settings. [Example driver](examples/swap/demo.ts) · [Noir swap app](examples/swap/noir/src/main.nr) · [Anvil vault and pool](contracts/examples/SwapVault.sol)

Any Aztec caller can trade a supported pair. The swap app burns the caller’s input tokens and mints the output to that same account. Each owner has a separate nonce. Bob can deposit and redeem 3 A while Alice’s 30 A approval remains pending.

After the swap, an Ethereum trader approves 19 B for the vault and deposits them for Bob on Aztec. Revoking the allowance before settlement rejects the deposit. On retry the caller catches a forced rollback around a transfer, mint and nested backing read. Only one transfer and mint survive.

Bob authorizes one burn to withdraw 7 B to a separate Ethereum recipient. After discovery, the demo temporarily sets a stale registry root to force rejection. It restores the root and checks that the burn approval, nonce, backing and balances survived. Bob retries with the same approval. The vault calls back to check the reduced Aztec supply. The driver replays the deposit and withdrawal, then checks that neither changes the balances again. It also checks that out-of-range recipients leave allowances, approvals and balances intact.

Next the trader sends 1 B directly to the vault and Bob voluntarily burns 1 B on Aztec. The next deposit reconciles the vault’s accounted backing with the lower supply. After another withdrawal the vault holds two extra ERC-20 units. Neither the donation nor the unrelated burn creates a redeemable claim.

With A and B still in circulation, the deployer registers C and creates a B/C pool on the same vault. The driver checks that invalid registrations, duplicate pairs and a failed remote credit leave balances intact. An Ethereum trader calls `swapAndDeposit` to sell 30 C and credit Alice with 9 B. Alice swaps those 9 B for 29 C and sells 15 C back for 4 B. Each Aztec-origin swap reads the two live token supplies through nested calls before minting. The checks cover the pool reserves, surplus collateral, token approvals, balances and replay of each operation.

Finally Alice and Bob both authorize a swap of 4 B with the same nonce. The driver checks that Bob cannot use Alice’s approval. An independent trade makes Bob’s quote stale before publication. He retries with his own approval, receives 8 C, and Alice then receives 7 C using hers. Replaying either swap with the original ID and sender leaves both wallets unchanged.

The demo prints a command with the actual operation ID, app and ERC-20 addresses. Run it to retrieve the original receipt without spending again. Use `--sender` for an account other than the default wallet.

```sh
./aztec-eez compose --chain aztec --id "$swapId" "$noirApp" 'swap(Field,Field,u128,u128)' "$ercA" "$ercB" 30 48
./aztec-eez compose --chain aztec --sender "$bob" --id "$bobsSwapId" "$noirApp" 'swap(Field,Field,u128,u128)' "$ercB" "$ercC" 4 8
```

## Test your own contracts

### Deploy, preview, and call the starter

The starter uses explicit routes. It quotes 3 per unit on Aztec and 5 per unit on Ethereum. Run these commands in the repository root.

```sh
./aztec-eez deploy
pair=.state/active/latest-pair

./aztec-eez simulate --file "$pair/to-aztec.json"     # price(7) returns 21
./aztec-eez call "$pair/to-aztec.json"                 # Solidity stores the accepted price
./aztec-eez simulate --file "$pair/to-ethereum.json"  # price(7) returns 35
./aztec-eez call "$pair/to-ethereum.json"              # Noir stores the returned price
```

`./aztec-eez deploy` runs a Foundry script on Anvil, passes the new Solidity address to the Noir constructor, waits for its Aztec checkpoint, then registers the two addresses with EEZ. The command prints the addresses, proxy and deployment directory. That directory contains `pair.json`, the example requests and the Forge broadcast record. Each run creates a fresh pair. The `latest-pair` link points to the most recent successful deployment on this network. [Foundry script](examples/starter/Deploy.s.sol) · [Deployment configuration](examples/starter/deploy.ts)

To try your own code, copy the starter to a sibling directory.

```sh
cp -R examples/starter examples/my-app
# Edit the contracts and deploy.ts before deploying your copy.
./aztec-eez deploy --app examples/my-app
```

Edit `Quote.sol` and `noir/src/main.nr` in your copy. In `Deploy.s.sol`, deploy your Solidity contract and return its address as the named output `address evmApp`. In `deploy.ts`, set the Forge script path, signature and arguments, the compiled Noir artifact path and constructor arguments, and the calldata for each direction you support. The request builder receives the registered proxy address for use in Solidity callbacks. [Solidity starter](examples/starter/Quote.sol) · [Noir starter](examples/starter/noir/src/main.nr)

### What a preview executes

`./aztec-eez simulate` accepts the explicit-route single-call and ordered-batch JSON supported by `./aztec-eez call`. It runs the destination against current state and discards its writes. In a batch, later destination calls observe earlier writes within the simulation. The output contains `status: "simulated"`, `scope: "destination-only"`, and one row per call with the destination address, selector, static flag and raw return bytes. Add `"returns": "uint256"` or a comma-separated ABI output list on a row to include the decoded values. The starter’s decoded `uint256` values are printed as decimal strings. This field only describes the output and can also be supplied to `./aztec-eez call`.

For an Ethereum-origin request the preview executes the Noir handler. For an Aztec-origin request it quotes the Solidity destination through the EEZ proxy on the current sandbox. Origin-side checks run during submission. For example, lowering the Solidity buyer’s ceiling to 20 still previews a Noir price of 21. Submitting that callback reverts. A preview leaves both chains and the operation journal untouched. Supplying an existing ID previews current state. Use `./aztec-eez call` or receipt recovery to retrieve a past settlement.

### Deploy your contracts

```sh
./aztec-eez up
```

The sandbox writes the RPC URLs, settlement address and router address under `${EEZ_RUN_DIR:-.state}/active`. The deployment example reads them automatically.

1. Pick the call directions your application needs and implement the entry points below.
2. Compile and deploy your Solidity contract to the Anvil RPC (`l1` in `network.json`). Use `settlement` from `deployment.json` if its constructor takes the local settlement contract. Save the deployed address as `evmApp`.
3. Compile and **publicly deploy** your Noir instance to the Aztec RPC (`l2` in `network.json`). In the demo, the script first registers the Solidity book to obtain its Aztec proxy. It passes that proxy, the Solidity peer address, and the shared router to the Noir constructor. After deploying the Noir book, the script registers it to obtain its Ethereum proxy and calls `bindProxy` once on the Solidity book. Substitute your compiled artifacts and constructor arguments if you use it as a template. Save the Noir address as `noirApp`. [Deployment example](examples/custom/deploy.ts)

| Direction | Application interface |
|---|---|
| Ethereum → Aztec | The user’s signed transaction invokes the Solidity application, which calls the returned EEZ proxy using the remote function’s Solidity ABI. In Noir implement `eez_receive(sender: Field, selector: u32, args: [Field; 17]) -> [Field; 17]`. Check that the router is the immediate caller before using `sender` as the calling Solidity application's address. Dispatch on the four-byte Ethereum selector and return the ABI-encoded result. |
| Aztec → Ethereum | Call the registered Aztec proxy from a public Noir method. Pass the Ethereum selector and packed ABI arguments to `EthereumProxy::at(proxy).call_ethereum(selector, args)`. Use `static_call_ethereum` for a Solidity getter. Both return the packed bytes synchronously. On Ethereum, the destination receives ordinary ABI calldata and sees the EEZ proxy representing the calling Noir contract as `msg.sender`. |

The example imports both Noir interfaces in its [Nargo.toml](examples/custom/noir/Nargo.toml). A Solidity caller can use the target's ordinary typed interface. A Noir caller uses the adapter to encode EVM calldata across the two VMs. For local access control, directly targeted applications on both chains see the selected source wallet as their immediate caller. Discovery uses that wallet for simulation, but block context can differ at settlement.

### Compose an Ethereum transaction

During setup, `./aztec-eez register "$noirApp"` returns the Ethereum proxy for a remote Noir contract. Store that address in the Solidity caller. For the price books, `./aztec-eez deploy pricebook` handles registration and binding, so the purchase takes only its business arguments.

```sh
./aztec-eez compose --chain ethereum "$evmApp" 'buy(uint256,uint256)' 7 21
```

Use the method and arguments of your **outer Ethereum transaction**. Scripts can save `{ "origin": "ethereum", "to": "...", "data": "0x..." }` and submit it with `./aztec-eez compose --file request.json`. To retry the same transaction even if the price has since changed, add `"id"` to the file or pass `--id ID` before the positional target.

Composition requires a version 22 network. Stop an older one with `./aztec-eez down`, or set `export EEZ_RUN_DIR="$PWD/.state/v22"` before running `./aztec-eez up` and the subsequent commands. The composer runs the outer call on a disposable fork of Anvil and simulates the discovered proxy calls on Aztec. If discovery succeeds, it stages an ordered bundle on Anvil with the batch posting first and the user's signed application transaction second. The strict local builder keeps the block only if both receipts succeed and the application executes the discovered proxy calls. Otherwise it restores the Anvil snapshot and the Aztec sequencer discards any provisional checkpoint. The receipt’s `ethereumTx` identifies the posting and `applicationTx` identifies the user's call.

### Compose an Aztec transaction

During setup, `./aztec-eez register "$evmApp"` returns the Aztec proxy for a remote Ethereum contract. With the proxy stored in the Noir book, submit its public entry point with the purchase ceiling.

```sh
./aztec-eez compose --chain aztec "$noirApp" 'buy_on_ethereum(Field)' 400
```

The composer runs the outer Noir method in AVM simulation. Each time a registered proxy requests another result, it quotes the entire Ethereum call sequence at a pinned Anvil block. This lets a returned price determine the next call. In one signed Aztec transaction, the wallet loads the reply table, calls the application directly, and checks that the table was consumed. The application sees the wallet as `msg_sender`. The router answers its proxy calls but does not call the application. The publisher rejects a checkpoint if the bracketed calls fail or the Ethereum results do not match.

Use a version 22 sandbox for direct Aztec composition as well.
If your existing Noir entry point authorizes only the source router, update it to authorize the wallet instead. Leave the inbound `eez_receive` router check in place.

Identical static reads can return different values when their callbacks see local writes between the reads. Discovery preserves each occurrence. During settlement, the source tries the same-key replies in order against live read-only callback outcomes, without advancing the mutable lookup window. A caught revert undoes writes in the frame and restores the previous lookup window. Unmatched attempts do not count as additional remote calls or appear in `results`.

This also applies inside a reentrant write. If the selected static reply reverts, the application can catch its revert data, change local state, and retry the same read. The retry checks the callback outcomes at the new state.

Both directions accept an encoded outer call as `./aztec-eez compose --chain CHAIN TARGET 0xCALLDATA`. For Noir, encode the four-byte native selector followed by up to 64 serialized 32-byte fields. The TypeScript entry points are `compose(az, {to, data})` for Ethereum and `composeAztec(az, to, data)` for Aztec.

To retry, include the original `--id ID`, target and calldata. If an RPC interruption leaves a static bundle's outcome unknown, use the ID in the error with the same sender and request. The builder reconciles its journal before the composer checks the mined receipts. For a mined Ethereum-origin static read, the CLI can recover the original success or revert even if the local operation journal is missing. Use a fresh ID to obtain a new quote.

The local CLI plays the role of the composer endpoint in EEZ’s transaction flow. Direct submissions to the ordinary Anvil or Aztec RPC bypass discovery. This sandbox uses local signers, public Noir adapters, and a development verifier. [EEZ application guide](https://eez.io/use-cases/apps) · [Composer execution model](https://docs.gnosis.io/eez/how-it-works)

### Submit a JSON call list

Set `origin` to the chain that executes the transaction. For a single call, omit `chain` if the target is on `origin`. To call a remote destination directly, set `chain` to its native chain and use its native address in `to`.

```json
{
  "origin": "ethereum",
  "chain": "aztec",
  "to": "<native Aztec contract address>",
  "data": "0xd09de08a"
}
```

For a batch, put one to five calls in `calls` and specify `chain`, `to`, and `data` on every row. The first row can be remote. This example calls an Aztec counter through its Ethereum proxy, then calls the Ethereum counter locally.

```json
{
  "origin": "ethereum",
  "calls": [
    { "chain": "aztec", "to": "<native Aztec contract address>", "data": "0xd09de08a" },
    { "chain": "ethereum", "to": "<native Ethereum contract address>", "data": "0xd09de08a" }
  ]
}
```

Replace the placeholders with deployed addresses. Register each remote target first with `./aztec-eez register NATIVE_ADDRESS`. The CLI looks up its origin-side proxy and uses the same composer to discover the resulting calls. Use Ethereum ABI calldata for calls through an EEZ proxy in either direction. For an Aztec target reached from Ethereum, the selector and arguments must be supported by its `eez_receive` handler. Use native Noir calldata for a local Aztec row.

The batch is ordered and atomic. In an Ethereum call list, Multicall3 calls each target. In an Aztec call list, the wallet calls each local target or origin-side proxy directly. Remote shorthand calls are ordinary calls, not static calls. Use an outer application call if the application itself must call the remote proxy, choose static mode, or use a remote result to decide what to call next. The receipt lists discovered EEZ results, not local return values. As with other composed transactions, at least one EEZ proxy call must occur.

A single `{to, data}` file without `origin` or `chain` still infers the origin from the target address. An optional top-level `id` retries the same operation for either form.

### Delivery gas

Add an optional top-level `gas` object to a compose file. Its ceilings apply to each delivery, including nested callbacks and static attempts. Use `byDepth` to give inner frames smaller allowances, or `byCall` to override an individual crossing.

```json
{
  "origin": "ethereum",
  "to": "<deployed Solidity caller>",
  "data": "0x12345678",
  "gas": {
    "ethereum": 1600000, "aztecL2": 3500000, "aztecDa": 100000,
    "byDepth": { "3": { "ethereum": 350000, "aztecL2": 1000000 } },
    "byCall": { "3": { "aztecDa": 0 } }
  }
}
```

Replace the address and calldata with the outer application call. Each gas ceiling is an unsigned 32-bit integer. Omitted and zero fields forward the available gas in that dimension. `ethereum` limits the EVM destination frame. `aztecL2` and `aztecDa` set the AVM execution and data availability allowances separately. The caller still pays for dispatch, its own work and rejected static candidates. Execution can run out of transaction gas even if the final matching candidate would fit in isolation.

Both maps use one-based indices. Direct crossings have depth 1. Each callback increases depth by one. Call numbers follow discovery order, visiting each subtree before its next sibling. Joint requests use the full tree across all chains. Overrides inherit omitted dimensions from the defaults, then the depth and finally the individual call. An explicit zero removes a limit. For example, the configuration above expects at least three nested crossings and uncaps DA on the third call. An unused index or a different budget on a physically reused reply stops the request before publication. A nested EVM cap must fit within its parent’s remaining allowance after dispatch costs and the reference preflight.

Lookup gas defaults to zero. Set `"identity": "observed"` inside `gas` to key each outgoing Aztec call by its remaining gas. This setting applies to mutable calls, static reads and retries across the entire request. It requires at least one Aztec-originating crossing. Ethereum lookups always use zero. Delivery limits remain independent of the sample.

The Aztec source router validates the proxy, reads the program policy, then samples remaining execution gas followed by remaining data availability gas just before computing the lookup key. The unsigned 64-bit `callGas` value holds DA in the upper 32 bits and L2 in the lower 32 bits. The composer replays the complete table with the same wallet gas limits used for signing. A changed key, an unstable replay, or a mismatch with the executed AVM trace stops settlement. Ethereum-origin reads without a new checkpoint use the complete simulated trace. The L1 bundle or joint plan commits to the samples.

Use a new operation ID when changing the identity mode or a budget. Identical static evidence cannot distinguish every gas-dependent outcome. [Upstream call-pattern limits](lib/eez-core-protocol/docs/CALL_PATTERN_LIMITS.md)

### Choose the signing wallet

Use `./aztec-eez compose --sender ADDRESS ...`, or `./aztec-eez compose --file request.json --sender ADDRESS`. In a JSON file, put `sender` at the top level, alongside `origin` or `calls`. Leave it out to use the sandbox defaults. The CLI uses the funded Anvil development wallets and the funded Aztec test accounts. An address outside those wallets is rejected. Do not put private keys in request files.

- For Ethereum-origin `compose`, the selected Anvil wallet signs the application transaction and pays its gas. The publisher separately signs and pays for the batch posting. This applies to static-only calls and writes.
- For Aztec-origin `compose`, the selected Aztec wallet calls the application, signs the transaction, and pays the L2 fee. The sequencer still signs and pays for the Ethereum publication.
- The older explicit-route `./aztec-eez call` path still uses a settlement callback. It only supports an Ethereum sender override for static-only requests.

To preview an explicit-route request, use `./aztec-eez simulate --file request.json --sender ADDRESS`. The preview validates and reports the selected wallet. It only runs the destination, so it neither changes the contracts’ caller identities nor signs or charges a transaction. Sender selection requires a version 6 sandbox. Use a fresh `EEZ_RUN_DIR` if you are running an older deployment.

### Multicalls with EEZ proxies

Pass the outer function once. For example, `buyFromLastPrice()` on Ethereum reads the Aztec price and uses that result to make its next proxy call. On Aztec, `buy_on_ethereum(Field)` does the same against Ethereum. The receipt's `results` array contains the remote return values in execution order. Local-only subcalls can take part in the transaction and do not add entries to that array.

For a caller-supplied batch, use the batching entry point your contract exposes. The Solidity price book supports `multicall(bytes[])`. After `./aztec-eez deploy pricebook`, encode two ordinary purchases and submit them together.

```sh
cast_bin="${AZTEC_HOME:-$HOME/.aztec}/versions/6.0.0/bin/aztec-cast"
buy=$("$cast_bin" calldata 'buy(uint256,uint256)' 7 21)
next=$("$cast_bin" calldata 'buyFromLastPrice()')
./aztec-eez compose --chain ethereum books 'multicall(bytes[])' "[$buy,$next]"
```

The first purchase writes 21 on Aztec. The next purchase reads 21 and writes 66. All three remote results appear in one receipt. A rejected purchase aborts the batch. A sandbox call tree can contain up to sixteen crossings.

For a separate aggregator such as Ethereum's Multicall3, pass the aggregator address as `TARGET` with its normal `aggregate3((address,bool,bytes)[])` arguments or its encoded calldata. Each subcall sees the aggregator as its immediate caller. The price book exposes `lastRemotePrice()` to such callers. Its own `multicall` preserves the original caller for guarded purchases.

For example, with `evmApp` set to the price book's Ethereum address, this reads one local price and one Aztec price. Only the Aztec price appears in the EEZ receipt.

```sh
multicall=0xcA11bde05977b3631167028862bE2a173976CA11
evmApp=$(jq -er .evmApp "${EEZ_RUN_DIR:-.state}/active/pair-books.json")
local_price=$("$cast_bin" calldata 'lastPrice()')
remote_price=$("$cast_bin" calldata 'lastRemotePrice()')
./aztec-eez compose --chain ethereum "$multicall" 'aggregate3((address,bool,bytes)[])' \
  "[($evmApp,false,$local_price),($evmApp,false,$remote_price)]"
```

Use `allowFailure=false` for required Multicall3 subcalls. A caught revert from the EEZ destination can return the revert bytes and let the application continue. If a separate local frame calls a proxy successfully and later reverts, the remote effects of that frame are rolled back too.

With `compose`, a remote handler can call another proxy before returning, regardless of which chain originated the transaction. Each node can have its own children. A callback observes state changes made earlier in the same operation, and its caller can use the return value before it continues. The Ethereum contract sees the EEZ proxy for the actual Noir caller as `msg.sender`. The receipt's `results` array reports the originating application's proxy results, not the intermediate callbacks.

### Cross-chain static reads

With `compose`, the composer detects static reads from the proxy execution. The caller can use the return value in a local write. Both directions are exercised by `./aztec-eez demo pricebook`.

The first Anvil account is the default Ethereum user. It signs and pays for the Ethereum application transaction unless you select a different funded Anvil wallet. The authorized accounts are set at deployment.

| Direction | How the application reads |
|---|---|
| Ethereum → Aztec | Declare the remote getter `view` in the Solidity interface and call it through the stored proxy, as in `remoteBook.lastPrice()`. The Noir contract dispatches the getter in `eez_receive`. The router simulates it in an AVM static frame. Getters that inspect block number or time see the simulator’s predicted next-block context. |
| Aztec → Ethereum | Call `self.call(EthereumProxy::at(proxy).static_call_ethereum(selector, args))` from the public Noir method. EEZ executes the Solidity getter through the app’s proxy under EVM `STATICCALL` and checks its return bytes before the caller’s checkpoint can settle. |

For explicit routes on version 2 or later, place `--static` before the pair name or set `"isStatic": true` in the request. The explicit Noir adapter `eez_start` can inspect the quote with `EEZRouter.read_ethereum` before dispatching it with `EEZRouter.static_call_ethereum`. Use a distinct operation ID when changing modes.

Ordinary Aztec transactions advance the native archive and its EEZ root together. A standalone Ethereum-origin lookup uses the current checkpoint without sending an Aztec transaction. If that checkpoint changes before the L1 transaction lands, settlement reverts. A fresh operation ID requests a new quote. The EEZ proxy resolves the prepared read for the registered caller, calldata, root and verification block. [EEZ static entry specification](lib/eez-core-protocol/docs/STATIC_ENTRY.md)

**Wire format and scope.** Each 17-field buffer starts with its byte length. The 16 remaining fields contain big-endian chunks, padded with zeros on the right. The length determines the only valid encoding.

| Byte length | Bytes per chunk | Example |
|---|---|---|
| 0–256 | 16 | An ABI-encoded `uint256(7)` is `[32, 0, 7, 0, …]`. A void return is all zeros. |
| 257–496 | 31 | The pinned bridge’s `receiveTokens` call with short token metadata needs 384 argument bytes. |

All bits of each EVM word survive the round trip. Use [`abi_word`](ethereum-proxy/src/buffer.nr) to read a complete word as two unsigned 128-bit limbs in Noir, including words split across 31-byte chunks. The [bridge fixture](tests/parity/noir/src/main.nr) checks the addresses, amount, string offsets and both metadata strings. Each remote call can carry up to 496 bytes of arguments after its four-byte selector and up to 496 bytes of return or revert data. Optional local arguments on an explicit route have the same limit. The outer Ethereum multicall can carry a larger payload.

The router accepts at most 16 crossings and five outer JSON calls. Its preflight counts nine control slots, two slots per reply, three per inbound call, one per pinned inbound outcome and one per nonzero chunk. Each pair of AVM gas limits shares the 160-bit sender’s slot. For example, 16 inbound calls with six nonzero chunks and no pinned outcomes fit the 63 public writes available to the table and application together. One additional application write leaves room for five chunks. Start a fresh sandbox to deploy the updated router. [Boundary tests](tests/parity/bounds.ts) and [live capacity checks](tests/parity/test.ts)

The local composer supports public, zero-ETH call trees initiated on either chain. The CLI and Make entry points share the network’s submission lock. An uncaught application revert or a rejected settlement aborts the composed action. Calls in a read-only subtree must all be static, and an Aztec sender used by a static Ethereum callback needs its Ethereum proxy deployed before composition. Private cross-chain calls and forwarding native ETH are outside this profile. Each application pair uses the same verification profile as the counter demo.

### Cross-chain revert data

An Ethereum application can catch a failed EEZ call with `catch (bytes memory data)` or a low-level call. For exact Solidity ABI error bytes, the Noir receiver can call `avm::revert([0x45455a08].concat(packed_error))`, using the same 17-field packing as return data. Untagged Noir reverts are encoded as `AztecRevert(uint256[])` with the original AVM fields, provided the encoded error fits the 496-byte limit.

On Aztec, `EthereumProxy.try_call_ethereum` and `try_static_call_ethereum` return `(success, data)`. A false result carries the original Ethereum revert bytes in the data buffer. The ordinary `call_ethereum` and `static_call_ethereum` methods propagate failure as an AVM revert prefixed by the same tag. A caught destination revert discards writes made by that call and its callbacks, while a later successful call can still commit.

Forced rollback is distinct from a destination revert. Several remote calls can return successfully and see each other's writes inside a local frame. If that local frame then reverts and its caller catches the revert, the composer discards the corresponding remote writes and keeps the original success payloads in the receipt. The Ethereum registry uses EEZ `revertNextNCalls` for these spans and the Aztec router uses isolated AVM frames. The local publisher checks both chains' actual execution before committing the bundle, since frame reverts can erase logs. An identical mutable retry can reuse the same quote after a rollback. As with upstream, a retry whose inputs match but whose required result differs cannot select a different mutable outcome at the same execution position.

### Explicit-route compatibility

<details>
<summary>Named routes, request files and manually ordered batches</summary>

For older networks and scripts that specify the remote calls, the three-argument `register` command registers the pair on Ethereum if needed and saves its CLI name locally. That name also works with `compose --chain` on either chain. Named explicit calls also register the pair on first use. The explicit Aztec-origin interface uses the Noir application's `eez_start(id, target, selector, args, extra)` adapter.

```sh
./aztec-eez register myapp "$noirApp" "$evmApp"
./aztec-eez to-ethereum myapp 'price(uint256)' 7
```

Place `--extra HEX` before the pair name to pass additional bytes to the Noir caller. To retry a specific operation, place `--id ID` immediately after the direction. Omitting it starts a new operation. IDs are nonzero 32-byte lowercase hex values with the high 16 bits clear.

For scripts that already produce JSON, use `./aztec-eez register --file pair.json` with a `{ "noirApp": "...", "evmApp": "..." }` object. Submit a call with `./aztec-eez call request.json`. Include those addresses, `direction` (`aztec-to-ethereum` or `ethereum-to-aztec`), hex calldata in `data`, and `callback` calldata for Ethereum-origin calls. The optional fields are `id`, `extra` and `isStatic`. For a working file, run `./aztec-eez test routes` and try `./aztec-eez call "${EEZ_RUN_DIR:-.state}/active/example-to-ethereum.json"`.

A settled receipt includes the L1 transaction, the Aztec checkpoint, and the raw remote return bytes. Operations that submit an Aztec transaction also include its hash.

Use `./aztec-eez recover <id>` to recover a successful settlement or a mined, reverted Ethereum-origin static read or static-only batch. The command prefers a successful settlement for the ID. A reverted read emits no settlement event, so recovery uses its recorded transaction hash or searches local Anvil block history. A proposal rejected before mining has no L1 receipt. Run `./aztec-eez down` to stop this network.

#### Explicit ordered batches

Explicit ordered batches require network version 3 or later. For explicit routes, use `--then` to combine calls into one settlement in the order listed. The direction applies to the whole batch. Each call names its own pair and can carry its own `--static` flag or callback. With the pair from `./aztec-eez deploy pricebook`, this reads the Ethereum price, updates it to 45, then reads the new price in the same transaction.

```sh
./aztec-eez to-ethereum --static books 'lastPrice()' \
  --then books 'price(uint256)' 9 \
  --then --static books 'lastPrice()'
```

The equivalent file form is `./aztec-eez call batch.json` with a `calls` array of single-call objects and an optional batch-level `id`. For a CLI batch, use `--id ID` immediately after the direction.

The receipt contains an ordered `results` array and one Ethereum transaction hash. A later getter sees an earlier write. An application revert or a return-value mismatch aborts the entire batch.

After settlement, a retry with the same ID and the same ordered requests returns the original receipt. If the intent file is missing, the SDK compares the request with the mined settlement before submitting anything. Reusing an ID for a different request, including through the counter SDK, raises an operation ID conflict. New Aztec-origin settlements include a hash of the source-only `extra` bytes. For older settlements, a retry with a missing intent needs the original signed Aztec transaction to verify those bytes. Receipt lookup with `./aztec-eez recover <id>` needs only `network.json` and `deployment.json` on a running network.

- **Explicit Ethereum origin.** Provide a callback on the first row. A callback on a later row starts another application invocation. Omit it when the preceding callback makes that proxy call itself. A single Solidity function can issue a view call, a mutable call, and another view call. Each remote read executes in an AVM static frame. A batch made entirely of remote reads pins the existing native archive. A batch containing writes executes one Aztec transaction. Reads between writes are pinned to the local attester's commitment to that executed prefix. The first and last EEZ roots correspond to the native parent and final archive. A static entry supplies reusable return bytes at its pinned root. The Solidity callback determines which lookups it issues.
- **Explicit Aztec origin.** The wallet invokes `eez_start` once per listed row in one Aztec transaction. The composer quotes the ordered EVM calls in one reversible execution through the real proxies. At settlement EEZ performs the calls in that order and verifies their return bytes against the rolling hash. Each static row enters the EVM destination under `STATICCALL`.

The pinned Aztec account entrypoint accepts up to five application calls per transaction. Both chains' normal execution and gas limits apply. Every accepted batch posts once to the registry.

</details>

## Multiple Aztec rollups on one L1

```sh
./aztec-eez test multi
./aztec-eez test multi-many
```

Each test creates a disposable network. For a reusable network, run `./aztec-eez multi-up` in a fresh `EEZ_RUN_DIR` for two nodes or `./aztec-eez up --rollups 3` for three. The `--rollups` option overrides `EEZ_ROLLUPS`. Stop the whole group with `./aztec-eez down` before changing its size. Each additional sequencer needs its own funded Anvil account and memory for a node and wallet. The supplied account allocation fits up to 14 nodes. A single joint block is also subject to Anvil’s gas and blob limits.

The registry assigns each rollup an ID. `active/rollups.json` lists the native rollup contracts, endpoints and per-rollup state paths. Each node has its own genesis archive, wallet store, registrations, proxies, signed outbox and sequencer. Ethereum has route ID 0.

Use the TypeScript [joint composer](src/joint.ts) for a tree involving at least two Aztec rollups. The [runnable example](tests/multi/test.ts) deploys two Noir counters and an Ethereum relay. It registers the destination with `registerRollupProxy` and binds the proxy to the source application. Inside `withRollups`, use `onRollup(id, fn)` for local deployment calls. Supply the source rollup ID, native Noir application address and native calldata to `composeJoint`. Use `prepareJoint` and `publishJoint` to inspect the shared tree before signing. Use `jointOutcome` with the original ID to recover a lost response.

The [larger example](tests/multi/many.ts) chains calls across every node, first directly and then through an Ethereum relay. It also settles a request between two peers without including the primary node, and another between the highest and lowest IDs. Only participating nodes sign proposals or change roots. The settled receipt lists their IDs in `rollupIds`, in the same order as the `transactions` and `proposals` arrays.

For an [Ethereum-origin request](tests/multi/ethereum.ts), set `origin` to `0`, `sender` to a funded sandbox wallet, `to` to your Solidity application and `data` to its ABI-encoded outer call. For example, if `app` exposes `run(address,address[],uint256[])`, call both counters with

```ts
const data = encodeFunctionData({
  abi: abis.JointOrigin,
  functionName: 'run',
  args: [sender, [proxyA, proxyB], [3n, 4n]],
});
const receipt = await withRollups(sessions =>
  composeJoint(sessions, { id: newId(), origin: 0, sender, to: app, data }));
```

The joint publisher queues the mutable calls and static lookups. The selected wallet then signs its own application transaction. Its address is both `msg.sender` and `tx.origin` at the outer application. A final publisher transaction confirms that the participating roots reached their expected archives in that same block. The receipt includes `applicationSender`, `applicationTx` and `confirmation`. A request that keeps no mutable top-level call can use the proven archives without any Aztec transaction or proposal. This includes pure reads and calls discarded by an enclosing Ethereum revert.

Joint requests can also start on any configured Aztec rollup. They support direct Aztec calls and calls through Ethereum. The source adapter identifies a direct peer by its canonical Ethereum EEZ proxy, bound to the rollup and native address. The direct path makes no Ethereum application call. The application can catch a remote failure, retry, and continue on either origin. An uncaught outer revert still aborts the request.

The [rollback tests](tests/multi/rollback.ts) show how to inspect a joint receipt. `outcomes` follows the same preorder as `results`. Each row includes `success`, the return or revert bytes in `result`, and `discarded`. A successful call can have `discarded: true` when a later revert undoes the enclosing scope. `rollback` records that scope on the source, and `retryOf` identifies a reused quote by its one-based position. A failed Noir delivery also carries its native `aztecRevert` fields. Each rollup applies the rollback to the calls it sees, including descendants of a failed call between two other chains. A retry counts toward the 16-crossing limit and keeps the original quote’s gas caps.

The nested example sends six calls from the first Aztec rollup to an Ethereum counter. Each also calls the second rollup. The first three return 1, 3 and 7. Reverting the inner pair restores 1, so adding 8 returns 9. Reverting all four restores 0. Retrying the first call and adding 16 leaves both destination counters at 17. The mined EEZ table records a four-call rollback containing a two-call rollback.

Ethereum contracts called from an Aztec-origin joint request see the joint publisher as `tx.origin` and the calling proxy as `msg.sender`. Discovery and publication both check the configured publisher against the settlement contract.

When the operation writes to Aztec, each participating sequencer stages a signed blob transaction. Anvil includes the proposals in ascending rollup ID order followed by one EEZ batch. An Aztec-origin batch executes immediately. An Ethereum-origin batch lets the signed application call consume the queue. The coordinator checks the order, proofs, parent archives, call evidence and resulting roots. A failed check restores the candidate block and discards the provisional checkpoints. See [publication and recovery](docs/proof-backed-settlement.md#publication-and-recovery).

## EEZ batches

The [batch API](src/batch.ts) also works independently of the atomic composer. `proveBatch` accepts entries, static entries, expected roots and a verifier subset per rollup. It reads the managers’ keys and custom data, builds the shared commitment, and calls each selected proof provider with its own public input. For a blob transaction supply the versioned hashes in index order and send the corresponding sidecars.

Set `blockNumber` to a mined L1 height to bind that block, including the current head for next-block posting. The API queries each manager in Anvil’s pending block. The pinned managers accept the preceding 256 blocks at inclusion. Zero omits the context. Use `latestContext` with the candidate timestamp and parent hash to bind the posting block’s context instead.

`postBatch`, `postMeta`, `executeL2Txs`, `loadTable` and `executeIncoming` return transaction calldata. The caller controls signing and same-block inclusion. [The batch tests](tests/batch/test.ts) show immediate execution, static and mutable meta calls, deferred L2 transactions, partial queue replacement and block expiry. They use the pinned Solidity EEZ and EEZL2 contracts on Anvil. The Aztec adapter loads and consumes its own Noir reply table in the wallet transaction.

For an incoming EEZL2 delivery, call `incomingHashes(destinationId, incomingCalls[0])`. Use its `proxyEntryHash` for the entry and `entrySeed([], proxyEntryHash)`. Use its `callHash` for the `CALL_BEGIN` step. The entry includes the delivery cap. The rolling step always uses zero gas. Both hashes agree when the cap is zero.

## How calls with an Aztec transaction settle

1. The composer simulates the outer application call and discovers its proxy calls in execution order. For an Ethereum-origin call it obtains the remote results from Aztec and records the intended wallet, target and calldata. For an Aztec-origin call it quotes the remote calls on Anvil and supplies those replies to the Noir caller in its outer transaction. The native router logs the executed calls for settlement.
2. The local sequencer builds an actual Aztec checkpoint. The adapter reads the logs from the executed transaction, matches the intent, and, for direct Aztec calls, checks that the signed wallet both opened and finished the reply table. It signs the EEZ public-input digest only if the logs match. The signature binds the deployment, transition roots, Aztec transaction, and EEZ entry. A wrong simulation result either fails that match or fails EEZ’s rolling-hash check during Ethereum execution.
3. The publisher proposes the Aztec checkpoint, submits the configured epoch proof covering that checkpoint, and executes the EEZ settlement in one strict Multicall3 call with the native blob sidecar. The rollup verifies the epoch prefix’s headers and blob opening, calls its selected verifier, and advances its proven checkpoint. A failure in any of the three calls reverts all three. The node discards its provisional Aztec state after a rejected proposal.
4. For Ethereum-origin `compose`, the posting queues the EEZ entries. The user's signed Ethereum call follows it in the same block and consumes those entries. The local builder verifies both receipts, the observed proxy calls and the final EEZ root before keeping the block. For an Aztec-origin operation, EEZ executes the discovered Solidity calls and verifies their return data in the posting transaction. Explicit routes still use the settlement callback path.
5. Recovery checks the native `CheckpointProposed`, `L2ProofVerified`, and EEZ settlement events in the posting receipt, as well as the historical archive and Aztec transaction status. For a strict bundle it also verifies the successful user transaction immediately following the posting. The journal records a signed Aztec transaction before broadcast so retries can use its original hash.

The Node module loader installs the integration hooks in memory for Aztec 6.0.0. It checks the expected upstream code before applying each hook. The installed package stays reusable across fresh demo networks.

## Verification and trust model

The GitHub Actions workflow runs the demos, failure tests, network reuse and shutdown checks, and EEZ reference scenarios on Linux and Apple Silicon macOS. Separate Linux jobs run the gas and rollback comparisons, two- and three-rollup joint settlement, batch lifecycle, proof policy, release proof and simulated circuit checks. Generating fresh native epochs requires a separate run on a prover host. [CI workflow](.github/workflows/local-demo.yml)

The end-to-end suite reads both applications independently. It checks both call directions, both late caller reverts, an independently changed target that invalidates a quote, a rejected native checkpoint after an Ethereum write, and receipt recovery by a fresh composer process. It also checks that retrying an operation ID produces exactly one settlement.

Native proving is opt-in. Start a fresh network with `EEZ_PROOF_MODE=native ./aztec-eez up` for real proofs or `EEZ_PROOF_MODE=simulate ./aztec-eez up` to simulate the circuits. Omit the setting for the default mock profile. Run `./aztec-eez down` before switching modes. The default native deadline is 72 seconds from the sealed checkpoint. For a slower private prover, `EEZ_PROOF_WINDOW_MS` can extend the total budget. The builder still has at most 72 seconds after the last proof is ready, and the L1 parent must stay unchanged. [Measurements and limits](docs/proof-backed-settlement.md#profiles-and-timing)

The operator controls sequencing, the Anvil builder and the ECDSA signers. By default Aztec’s development verifier accepts an empty validity proof. [Native mode](docs/proof-backed-settlement.md) requires real transaction proofs and the pinned Honk verifier. Aztec proofs authenticate the archive transition. The EEZ attester still certifies the cross-VM execution correspondence. Strict bundles rely on exclusive control of Anvil and reversible candidate blocks. Public Ethereum gives no equivalent guarantee across separate transactions. The custom application interface covers public, zero-value calls and static reads. Each chain accounts for its own fees. The native Aztec rollup, AVM execution, EEZ registry, ECDSA verification, cross-chain proxy, and Anvil receipts run as real components. All bundled identities are public development identities.

## Sources

- The sandbox and reference tests use [EEZ core protocol `f1535a3`](https://github.com/eez-association/eez-core-protocol/commit/f1535a3d60a249174bf0f3bd73e5b0d0fb10f581). [EEZ counter walkthrough](https://build.eez.io/dapp-developers/qs0-one-call-two-rollups.html) · [Conformance plan and coverage](docs/eez-parity-plan.md#conformance-baseline)
- EEZ defines the verification, entry consumption, protected L2 dispatch, and proof obligations. [Chain integration guide](https://docs.eez.io/integrate-a-chain)
- Aztec provides the local network, Foundry toolchain, and automine checkpoint path. [Local network guide](https://docs.aztec.network/developers/getting_started_on_local_network) · [Pinned automine sequencer](https://github.com/aztec-labs-eng/aztec-node/blob/1b6de149f4fe1cde3c5fb876d3822289f490cd2a/yarn-project/sequencer-client/src/sequencer/automine/automine_sequencer.ts)
