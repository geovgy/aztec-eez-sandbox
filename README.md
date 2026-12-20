# Local Aztec <-> Ethereum EEZ Sandbox

Run an Aztec node and an Anvil Ethereum L1 on your machine. Deploy your own Noir and Solidity contracts, register the remote contract’s address, and submit your application's outer call. The composer discovers the proxy calls in either direction. You can try public writes, static reads, and group calls into ordered batches that settle or roll back together. The sandbox uses a local attester and Aztec's development verifier.

Deploy the example price books and try a call from your terminal, or register your own contracts on the same network. [Price book](#price-book) · [Test your own contracts](#test-your-own-contracts)

## Quickstart on macOS or Linux

Clone this repository and open a terminal in its root directory. Use **Node.js 24.15.0 or newer** with npm.

<details>
<summary>First-time setup or a missing command</summary>

If you use nvm, run `nvm install && nvm use` here to select the version in `.nvmrc` (24.22.1). Check with `node --version` and `npm --version`. [Aztec 6.0.0 version requirements](https://install.aztec-labs.com/6.0.0/versions)

The first build also needs Git, Bash, Python 3, and a C/C++ build toolchain including Make for native dependencies. Install any missing tools for your platform.

- **macOS.** Run `xcode-select --install` if the Command Line Tools are missing. With Homebrew, run `brew install bash coreutils python jq`, then `export PATH="$(brew --prefix bash)/bin:$(brew --prefix coreutils)/libexec/gnubin:$PATH"` in the shell where you run `./eez`. This puts modern Bash and GNU utilities on PATH. [Aztec macOS instructions](https://docs.aztec.network/developers/getting_started_on_local_network)
- **Linux (glibc).** On Debian or Ubuntu, run `sudo apt-get update && sudo apt-get install build-essential python3 git curl ca-certificates util-linux jq`. On Fedora, use `sudo dnf install make gcc gcc-c++ python3 git curl ca-certificates util-linux jq`. The upstream reference runner and CLI tests use `jq`.

The first run installs or reuses Aztec 6.0.0 (including Foundry), fetches the pinned EEZ submodule and its dependencies, builds the contracts, and starts Aztec and Anvil.

Clones share the toolchain in `${AZTEC_HOME:-$HOME/.aztec}/versions/6.0.0`. The demo can reuse it even when another version is active. Installing a missing release also selects 6.0.0 for the stock Aztec CLI. If `flock` is missing, bootstrap installs it with Homebrew on macOS or the system package manager on Linux.

</details>

Deploy the example and submit a Solidity purchase. The application calls its registered proxy to obtain the price from Aztec.

```sh
./eez deploy pricebook
./eez compose --chain ethereum books 'buy(uint256,uint256)' 7 21
```

The receipt contains `"status": "settled"` and the ABI-encoded price of 21 in `results`. Leave the network running to try the data-dependent purchase below. Run `./eez down` when finished. The next start creates a fresh deployment.


## Available commands

Run `./eez` or `./eez --help` for the command summary. Help works before the first build. Deployment, demo and sandbox test commands start or reuse the network automatically. Registration, composition, simulation, submission and recovery use an existing deployment. Run `./eez up` first when bringing your own contracts.

User-supplied file paths and `--app` paths are relative to the directory where you invoke the CLI. The default starter and `.state` directory live in this checkout. Set `EEZ_RUN_DIR` to use a separate network directory. Use `EEZ_STATE` to point a recovery command at a specific directory of saved metadata.

The [Make targets](docs/cli-proposal.md#command-mapping) remain available as compatibility wrappers.

| Command | What it does |
|---|---|
| `./eez bootstrap` | Install or reuse the toolchain and fetch the pinned dependencies. |
| `./eez build` | Bootstrap, compile the sandbox contracts, and generate the TypeScript ABIs. |
| `./eez network up` | Start or reuse Aztec and Anvil and deploy the counter contracts. |
| `./eez down` | Stop the local network. |
| `./eez demo counter` | Increment a counter on each chain. |
| `./eez build pricebook` | Start or reuse EEZ and compile the price books without deploying them. |
| `./eez deploy pricebook` | Deploy both price books, bind their EEZ proxies and save the CLI alias `books`. |
| `./eez register REMOTE_ADDRESS` | Get or create the local proxy for a contract on the other chain. |
| `./eez compose --chain CHAIN TARGET 'fn(types)' [ARGS...]` | Start on `ethereum` or `aztec` and discover the application's proxy calls. |
| `./eez demo pricebook` | Run purchases on both chains, including a purchase whose quantity depends on a remote read. |
| `./eez demo swap` | Swap tokens on Anvil and shield the proceeds on Aztec. |
| `./eez up` | Start or reuse the network and deploy the shared Noir router. |
| `./eez deploy` | Start or reuse the sandbox, deploy the starter on both chains, register the pair, and write two requests. Pass `--app examples/my-app` to use your copy. |
| `./eez register --file pair.json` | Register an explicit Noir/Solidity pair from JSON. |
| `./eez compose --file request.json` | Submit a saved outer call or ordered batch using native addresses. |
| `./eez simulate --file request.json` | Preview explicit routes and print return bytes and optional ABI-decoded values without submitting. |
| `./eez call request.json` | Submit an explicit-route request, such as a starter request you have previewed. |
| `./eez recover <operation-id>` | Look up a receipt on the running network. |
| `./eez typecheck` | Check TypeScript against the generated contract ABIs. |
| `./eez test e2e` | Test settlement, rollback, replay, and recovery. Expected reverts print `PASS`. |
| `./eez test call-tree` | Test nested public calls in both directions, including read-only trees and rollback. |
| `./eez test routes` | Check discovery and explicit routes, including rollback and receipt recovery. Generate the compatibility fixtures. |
| `./eez test reference` | Run the pinned EEZ accounting and call-pattern tests plus 15 EVM-only scenarios. [Compare with the sandbox tests](docs/eez-parity-plan.md#conformance-baseline). |

Run suites in order with `./eez test e2e call-tree routes` to share the build and network setup. The first failing step stops the run. To test the CLI without installing Aztec, run `node --test tests/cli.test.mjs`.

The bundled deployers and call commands write JSON to stdout. Setup and compiler output goes to stderr. A reverted submission returns a receipt with a nonzero exit status. Command syntax errors exit with status 2.

## Demos

All three demos bind their proxies during deployment. `--chain` selects where the outer function runs. `TARGET` can be its deployed address or a saved pair name such as `books`. With a name, `--chain ethereum` selects the Solidity contract and `--chain aztec` selects the Noir contract. With an address, the CLI checks it against the selected chain. If you omit the flag, a 20-byte address or a name starts on Ethereum and a 32-byte address starts on Aztec.

For your own contracts, use their addresses directly after proxy setup. The price-book deployer saves `books` locally when it deploys the two contracts.

### Counter

Run `./eez demo counter` to increment each counter once and verify that the caller stored the returned value. The demo prints before and after values, settlement receipts, and these commands with the actual application addresses filled in.

```sh
./eez compose --chain ethereum "$evmApp" 'incrementAztec()'              # Ethereum calls the Aztec counter
./eez compose --chain aztec "$noirApp" 'increment_ethereum_and_store()' # Aztec calls the Ethereum counter
```

Running `./eez demo counter` again reuses those contracts and continues from their current values.

### Price book

Deployment stores each remote book’s proxy in the contract that calls it. `./eez deploy pricebook` saves both addresses under the name `books`. Its `buy` method takes a quantity and a ceiling. The composer discovers the call to `remoteBook.price(quantity)` when the buyer executes.

```sh
./eez deploy pricebook
./eez compose --chain ethereum books 'buy(uint256,uint256)' 7 21
./eez compose --chain ethereum books 'buyFromLastPrice()'
```

Look for `"status": "settled"` on each receipt. The first contains one ABI-encoded result, 21. The second buyer method uses the same stored proxy. It reads the current price of 21, adds one, and asks the Noir book to price 22 units. The receipt contains 21 and 66, in order, under one Ethereum transaction hash.

To start on Aztec, select the Noir book with the same alias. Its constructor stored the Aztec proxy for the Solidity book. Starting from the price of 66 above, it reads 66 from Solidity, orders 67 units, and stores the returned price of 335.

```sh
./eez compose --chain aztec books 'buy_on_ethereum(Field)' 400
```

`./eez demo pricebook` deploys fresh books, runs all three purchases above, checks that a low ceiling rejects a purchase, and retrieves the successful Aztec-origin receipt by operation ID. [Deployment script](examples/custom/deploy.ts) · [Demo assertions](examples/custom/demo.ts) · [Solidity application](contracts/examples/PriceBook.sol) · [Noir application](examples/custom/noir/src/main.nr)

### Swap private Aztec tokens on Anvil

```sh
./eez demo swap
```

Each run deploys two reference tokens on Aztec 6.0.0. On Anvil it deploys the corresponding ERC-20s, a funded vault, and a fee-free constant-product pool. Alice starts with 100 private A backed by 100 ERC-20 A in the vault. All amounts are whole token units.

1. Alice unshields 30 A into her public balance. In the same wallet transaction she authorizes the Noir swap app to burn exactly 30 A once, using the app’s current burn nonce.
2. The pool initially quotes 58 B. An independent trader sells A after the quote, reducing the output to 48 B. The first swap requires 58, so settlement fails. The example checks that Alice still has 70 private A and 30 public A, that zero B was issued, and that the pool recorded only the independent trade.
3. Alice calls the Noir app’s `swap(u128,u128)` with 30 A and a new minimum of 48 B. The failed settlement rolled back the burn and nonce, so the same approval is still valid. The Noir app calls its stored vault proxy. On Anvil the vault exchanges 30 ERC-20 A for 48 ERC-20 B. The app mints that amount to Alice’s public B balance. The driver verifies both Aztec token supplies against the underlying vault balances.
4. Alice shields all 48 B, then sends 1 B privately to a second account to demonstrate spendability. She finishes with 70 private A, 47 private B, and zero public A or B.

The burn, L1 swap, and public mint settle together. Unshielding and shielding are separate Aztec wallet transactions. The swap amounts and ERC-20 transfers are public. This example uses the demo’s local attester and development proving settings. [Example driver](examples/swap/demo.ts) · [Noir swap app](examples/swap/noir/src/main.nr) · [Anvil vault and pool](contracts/examples/SwapVault.sol)

At the end, the demo prints a command with the actual operation ID and Aztec application address. Run it to retrieve the original receipt without spending again.

```sh
./eez compose --chain aztec --id "$swapId" "$noirApp" 'swap(u128,u128)' 30 48
```

## Test your own contracts

### Deploy, preview, and call the starter

The starter uses explicit routes. It quotes 3 per unit on Aztec and 5 per unit on Ethereum. Run these commands in the repository root.

```sh
./eez deploy
pair=.state/active/latest-pair

./eez simulate --file "$pair/to-aztec.json"     # price(7) returns 21
./eez call "$pair/to-aztec.json"                 # Solidity stores the accepted price
./eez simulate --file "$pair/to-ethereum.json"  # price(7) returns 35
./eez call "$pair/to-ethereum.json"              # Noir stores the returned price
```

`./eez deploy` runs a Foundry script on Anvil, passes the new Solidity address to the Noir constructor, waits for its Aztec checkpoint, then registers the two addresses with EEZ. The command prints the addresses, proxy and deployment directory. That directory contains `pair.json`, the example requests and the Forge broadcast record. Each run creates a fresh pair. The `latest-pair` link points to the most recent successful deployment on this network. [Foundry script](examples/starter/Deploy.s.sol) · [Deployment configuration](examples/starter/deploy.ts)

To try your own code, copy the starter to a sibling directory.

```sh
cp -R examples/starter examples/my-app
# Edit the contracts and deploy.ts before deploying your copy.
./eez deploy --app examples/my-app
```

Edit `Quote.sol` and `noir/src/main.nr` in your copy. In `Deploy.s.sol`, deploy your Solidity contract and return its address as the named output `address evmApp`. In `deploy.ts`, set the Forge script path, signature and arguments, the compiled Noir artifact path and constructor arguments, and the calldata for each direction you support. The request builder receives the registered proxy address for use in Solidity callbacks. [Solidity starter](examples/starter/Quote.sol) · [Noir starter](examples/starter/noir/src/main.nr)

### What a preview executes

`./eez simulate` accepts the explicit-route single-call and ordered-batch JSON supported by `./eez call`. It runs the destination against current state and discards its writes. In a batch, later destination calls observe earlier writes within the simulation. The output contains `status: "simulated"`, `scope: "destination-only"`, and one row per call with the destination address, selector, static flag and raw return bytes. Add `"returns": "uint256"` or a comma-separated ABI output list on a row to include the decoded values. The starter’s decoded `uint256` values are printed as decimal strings. This field only describes the output and can also be supplied to `./eez call`.

For an Ethereum-origin request the preview executes the Noir handler. For an Aztec-origin request it quotes the Solidity destination through the EEZ proxy on the current sandbox. Origin-side checks run during submission. For example, lowering the Solidity buyer’s ceiling to 20 still previews a Noir price of 21. Submitting that callback reverts. A preview leaves both chains and the operation journal untouched. Supplying an existing ID previews current state. Use `./eez call` or receipt recovery to retrieve a past settlement.

### Deploy your contracts

```sh
./eez up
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

During setup, `./eez register "$noirApp"` returns the Ethereum proxy for a remote Noir contract. Store that address in the Solidity caller. For the price books, `./eez deploy pricebook` handles registration and binding, so the purchase takes only its business arguments.

```sh
./eez compose --chain ethereum "$evmApp" 'buy(uint256,uint256)' 7 21
```

Use the method and arguments of your **outer Ethereum transaction**. Scripts can save `{ "origin": "ethereum", "to": "...", "data": "0x..." }` and submit it with `./eez compose --file request.json`. To retry the same transaction even if the price has since changed, add `"id"` to the file or pass `--id ID` before the positional target.

Composition requires a version 16 network. To keep an older network, set `export EEZ_RUN_DIR="$PWD/.state/v16"` before running `./eez up` and the subsequent commands. The composer runs the outer call on a disposable fork of Anvil and simulates the discovered proxy calls on Aztec. If discovery succeeds, it stages an ordered bundle on Anvil with the batch posting first and the user's signed application transaction second. The strict local builder keeps the block only if both receipts succeed and the application executes the discovered proxy calls. Otherwise it restores the Anvil snapshot and the Aztec sequencer discards any provisional checkpoint. The receipt’s `ethereumTx` identifies the posting and `applicationTx` identifies the user's call.

### Compose an Aztec transaction

During setup, `./eez register "$evmApp"` returns the Aztec proxy for a remote Ethereum contract. With the proxy stored in the Noir book, submit its public entry point with the purchase ceiling.

```sh
./eez compose --chain aztec "$noirApp" 'buy_on_ethereum(Field)' 400
```

The composer runs the outer Noir method in AVM simulation. Each time a registered proxy requests another result, it quotes the entire Ethereum call sequence at a pinned Anvil block. This lets a returned price determine the next call. In one signed Aztec transaction, the wallet loads the reply table, calls the application directly, and checks that the table was consumed. The application sees the wallet as `msg_sender`. The router answers its proxy calls but does not call the application. The publisher rejects a checkpoint if the bracketed calls fail or the Ethereum results do not match.

Use a version 16 sandbox for direct Aztec composition as well.
If your existing Noir entry point authorizes only the source router, update it to authorize the wallet instead. Leave the inbound `eez_receive` router check in place.

Identical static reads can return different values when their callbacks see local writes between the reads. Discovery preserves each occurrence. During settlement, the source tries the same-key replies in order against live read-only callback outcomes, without advancing the mutable lookup window. A caught revert undoes writes in the frame and restores the previous lookup window. Unmatched attempts do not count as additional remote calls or appear in `results`.

This also applies inside a reentrant write. If the selected static reply reverts, the application can catch its revert data, change local state, and retry the same read. The retry checks the callback outcomes at the new state.

Both directions accept an encoded outer call as `./eez compose --chain CHAIN TARGET 0xCALLDATA`. For Noir, encode the four-byte native selector followed by up to 64 serialized 32-byte fields. The TypeScript entry points are `compose(az, {to, data})` for Ethereum and `composeAztec(az, to, data)` for Aztec.

To retry, include the original `--id ID`, target and calldata. For a mined Ethereum-origin static read, the CLI can recover the original success or revert even if the local operation journal is missing. Use a fresh ID to obtain a new quote.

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

Replace the placeholders with deployed addresses. Register each remote target first with `./eez register NATIVE_ADDRESS`. The CLI looks up its origin-side proxy and uses the same composer to discover the resulting calls. Use Ethereum ABI calldata for calls through an EEZ proxy in either direction. For an Aztec target reached from Ethereum, the selector and arguments must be supported by its `eez_receive` handler. Use native Noir calldata for a local Aztec row.

The batch is ordered and atomic. In an Ethereum call list, Multicall3 calls each target. In an Aztec call list, the wallet calls each local target or origin-side proxy directly. Remote shorthand calls are ordinary calls, not static calls. Use an outer application call if the application itself must call the remote proxy, choose static mode, or use a remote result to decide what to call next. The receipt lists discovered EEZ results, not local return values. As with other composed transactions, at least one EEZ proxy call must occur.

A single `{to, data}` file without `origin` or `chain` still infers the origin from the target address. An optional top-level `id` retries the same operation for either form.

### Choose the signing wallet

Use `./eez compose --sender ADDRESS ...`, or `./eez compose --file request.json --sender ADDRESS`. In a JSON file, put `sender` at the top level, alongside `origin` or `calls`. Leave it out to use the sandbox defaults. The CLI uses the funded Anvil development wallets and the funded Aztec test accounts. An address outside those wallets is rejected. Do not put private keys in request files.

- For Ethereum-origin `compose`, the selected Anvil wallet signs the application transaction and pays its gas. The publisher separately signs and pays for the batch posting. This applies to static-only calls and writes.
- For Aztec-origin `compose`, the selected Aztec wallet calls the application, signs the transaction, and pays the L2 fee. The sequencer still signs and pays for the Ethereum publication.
- The older explicit-route `./eez call` path still uses a settlement callback. It only supports an Ethereum sender override for static-only requests.

To preview an explicit-route request, use `./eez simulate --file request.json --sender ADDRESS`. The preview validates and reports the selected wallet. It only runs the destination, so it neither changes the contracts’ caller identities nor signs or charges a transaction. Sender selection requires a version 6 sandbox. Use a fresh `EEZ_RUN_DIR` if you are running an older deployment.

### Multicalls with EEZ proxies

Pass the outer function once. For example, `buyFromLastPrice()` on Ethereum reads the Aztec price and uses that result to make its next proxy call. On Aztec, `buy_on_ethereum(Field)` does the same against Ethereum. The receipt's `results` array contains the remote return values in execution order. Local-only subcalls can take part in the transaction and do not add entries to that array.

For a caller-supplied batch, use the batching entry point your contract exposes. The Solidity price book supports `multicall(bytes[])`. After `./eez deploy pricebook`, encode two ordinary purchases and submit them together.

```sh
cast_bin="${AZTEC_HOME:-$HOME/.aztec}/versions/6.0.0/bin/aztec-cast"
buy=$("$cast_bin" calldata 'buy(uint256,uint256)' 7 21)
next=$("$cast_bin" calldata 'buyFromLastPrice()')
./eez compose --chain ethereum books 'multicall(bytes[])' "[$buy,$next]"
```

The first purchase writes 21 on Aztec. The next purchase reads 21 and writes 66. All three remote results appear in one receipt. A rejected purchase aborts the batch. A sandbox call tree can contain up to sixteen crossings.

For a separate aggregator such as Ethereum's Multicall3, pass the aggregator address as `TARGET` with its normal `aggregate3((address,bool,bytes)[])` arguments or its encoded calldata. Each subcall sees the aggregator as its immediate caller. The price book exposes `lastRemotePrice()` to such callers. Its own `multicall` preserves the original caller for guarded purchases.

For example, with `evmApp` set to the price book's Ethereum address, this reads one local price and one Aztec price. Only the Aztec price appears in the EEZ receipt.

```sh
multicall=0xcA11bde05977b3631167028862bE2a173976CA11
evmApp=$(jq -er .evmApp "${EEZ_RUN_DIR:-.state}/active/pair-books.json")
local_price=$("$cast_bin" calldata 'lastPrice()')
remote_price=$("$cast_bin" calldata 'lastRemotePrice()')
./eez compose --chain ethereum "$multicall" 'aggregate3((address,bool,bytes)[])' \
  "[($evmApp,false,$local_price),($evmApp,false,$remote_price)]"
```

Use `allowFailure=false` for required Multicall3 subcalls. A caught revert from the EEZ destination can return the revert bytes and let the application continue. If a separate local frame calls a proxy successfully and later reverts, the remote effects of that frame are rolled back too.

With `compose`, a remote handler can call another proxy before returning, regardless of which chain originated the transaction. Each node can have its own children. A callback observes state changes made earlier in the same operation, and its caller can use the return value before it continues. The Ethereum contract sees the EEZ proxy for the actual Noir caller as `msg.sender`. The receipt's `results` array reports the originating application's proxy results, not the intermediate callbacks.

### Cross-chain static reads

With `compose`, the composer detects static reads from the proxy execution. The caller can use the return value in a local write. Both directions are exercised by `./eez demo pricebook`.

The first Anvil account is the default Ethereum user. It signs and pays for the Ethereum application transaction unless you select a different funded Anvil wallet. The authorized accounts are set at deployment.

| Direction | How the application reads |
|---|---|
| Ethereum → Aztec | Declare the remote getter `view` in the Solidity interface and call it through the stored proxy, as in `remoteBook.lastPrice()`. The Noir contract dispatches the getter in `eez_receive`. The router simulates it in an AVM static frame. Getters that inspect block number or time see the simulator’s predicted next-block context. |
| Aztec → Ethereum | Call `self.call(EthereumProxy::at(proxy).static_call_ethereum(selector, args))` from the public Noir method. EEZ executes the Solidity getter through the app’s proxy under EVM `STATICCALL` and checks its return bytes before the caller’s checkpoint can settle. |

For explicit routes on version 2 or later, place `--static` before the pair name or set `"isStatic": true` in the request. The explicit Noir adapter `eez_start` can inspect the quote with `EEZRouter.read_ethereum` before dispatching it with `EEZRouter.static_call_ethereum`. Use a distinct operation ID when changing modes.

Ordinary Aztec transactions advance the native archive and its EEZ root together. A standalone Ethereum-origin lookup uses the current checkpoint without sending an Aztec transaction. If that checkpoint changes before the L1 transaction lands, settlement reverts. A fresh operation ID requests a new quote. The EEZ proxy resolves the prepared read for the registered caller, calldata, root and verification block. [EEZ static entry specification](lib/eez-core-protocol/docs/STATIC_ENTRY.md)

**Wire format and scope.** Each Noir buffer is a byte length followed by sixteen big-endian 128-bit chunks. The last chunk is padded on the right with zeros, and unused chunks are zero. For example an ABI-encoded `uint256(7)` is `[32, 0, 7, 0, …]`. This preserves all 256 bits of an EVM word. Each remote call supports up to 256 bytes of arguments after its selector and up to 256 bytes of return data. The optional local arguments in an explicit route have the same limit. The outer Ethereum multicall can carry a larger payload. The caller chooses its ABI. A void return is an all-zero buffer.

The local composer supports public, zero-ETH call trees initiated on either chain. The CLI serializes submissions with the network’s operation lock. An uncaught application revert or a rejected settlement aborts the composed action. Calls in a read-only subtree must all be static, and an Aztec sender used by a static Ethereum callback needs its Ethereum proxy deployed before composition. Private cross-chain calls and forwarding native ETH are outside this profile. Each application pair uses the same local ECDSA attester and development proving configuration as the counter demo.

### Cross-chain revert data

An Ethereum application can catch a failed EEZ call with `catch (bytes memory data)` or a low-level call. For exact Solidity ABI error bytes, the Noir receiver can call `avm::revert([0x45455a08].concat(packed_error))`, using the same 17-field packing as return data. Untagged Noir reverts are encoded as `AztecRevert(uint256[])` with the original AVM fields, provided the encoded error fits the 256-byte limit.

On Aztec, `EthereumProxy.try_call_ethereum` and `try_static_call_ethereum` return `(success, data)`. A false result carries the original Ethereum revert bytes in the data buffer. The ordinary `call_ethereum` and `static_call_ethereum` methods propagate failure as an AVM revert prefixed by the same tag. A caught destination revert discards writes made by that call and its callbacks, while a later successful call can still commit.

Forced rollback is distinct from a destination revert. Several remote calls can return successfully and see each other's writes inside a local frame. If that local frame then reverts and its caller catches the revert, the composer discards the corresponding remote writes and keeps the original success payloads in the receipt. The Ethereum registry uses EEZ `revertNextNCalls` for these spans and the Aztec router uses isolated AVM frames. The local publisher checks both chains' actual execution before committing the bundle, since frame reverts can erase logs. An identical mutable retry can reuse the same quote after a rollback. As with upstream, a retry whose inputs match but whose required result differs cannot select a different mutable outcome at the same execution position.

### Explicit-route compatibility

<details>
<summary>Named routes, request files and manually ordered batches</summary>

For older networks and scripts that specify the remote calls, the three-argument `register` command registers the pair on Ethereum if needed and saves its CLI name locally. That name also works with `compose --chain` on either chain. Named explicit calls also register the pair on first use. The explicit Aztec-origin interface uses the Noir application's `eez_start(id, target, selector, args, extra)` adapter.

```sh
./eez register myapp "$noirApp" "$evmApp"
./eez to-ethereum myapp 'price(uint256)' 7
```

Place `--extra HEX` before the pair name to pass additional bytes to the Noir caller. To retry a specific operation, place `--id ID` immediately after the direction. Omitting it starts a new operation. IDs are nonzero 32-byte lowercase hex values with the high 16 bits clear.

For scripts that already produce JSON, use `./eez register --file pair.json` with a `{ "noirApp": "...", "evmApp": "..." }` object. Submit a call with `./eez call request.json`. Include those addresses, `direction` (`aztec-to-ethereum` or `ethereum-to-aztec`), hex calldata in `data`, and `callback` calldata for Ethereum-origin calls. The optional fields are `id`, `extra` and `isStatic`. For a working file, run `./eez test routes` and try `./eez call "${EEZ_RUN_DIR:-.state}/active/example-to-ethereum.json"`.

A settled receipt includes the L1 transaction, the Aztec checkpoint, and the raw remote return bytes. Operations that submit an Aztec transaction also include its hash.

Use `./eez recover <id>` to recover a successful settlement or a mined, reverted Ethereum-origin static read or static-only batch. The command prefers a successful settlement for the ID. A reverted read emits no settlement event, so recovery uses its recorded transaction hash or searches local Anvil block history. A proposal rejected before mining has no L1 receipt. Run `./eez down` to stop this network.

#### Explicit ordered batches

Explicit ordered batches require network version 3 or later. For explicit routes, use `--then` to combine calls into one settlement in the order listed. The direction applies to the whole batch. Each call names its own pair and can carry its own `--static` flag or callback. With the pair from `./eez deploy pricebook`, this reads the Ethereum price, updates it to 45, then reads the new price in the same transaction.

```sh
./eez to-ethereum --static books 'lastPrice()' \
  --then books 'price(uint256)' 9 \
  --then --static books 'lastPrice()'
```

The equivalent file form is `./eez call batch.json` with a `calls` array of single-call objects and an optional batch-level `id`. For a CLI batch, use `--id ID` immediately after the direction.

The receipt contains an ordered `results` array and one Ethereum transaction hash. A later getter sees an earlier write. An application revert or a return-value mismatch aborts the entire batch.

After settlement, a retry with the same ID and the same ordered requests returns the original receipt. If the intent file is missing, the SDK compares the request with the mined settlement before submitting anything. Reusing an ID for a different request, including through the counter SDK, raises an operation ID conflict. New Aztec-origin settlements include a hash of the source-only `extra` bytes. For older settlements, a retry with a missing intent needs the original signed Aztec transaction to verify those bytes. Receipt lookup with `./eez recover <id>` needs only `network.json` and `deployment.json` on a running network.

- **Explicit Ethereum origin.** Provide a callback on the first row. A callback on a later row starts another application invocation. Omit it when the preceding callback makes that proxy call itself. A single Solidity function can issue a view call, a mutable call, and another view call. Each remote read executes in an AVM static frame. A batch made entirely of remote reads pins the existing native archive. A batch containing writes executes one Aztec transaction. Reads between writes are pinned to the local attester's commitment to that executed prefix. The first and last EEZ roots correspond to the native parent and final archive. A static entry supplies reusable return bytes at its pinned root. The Solidity callback determines which lookups it issues.
- **Explicit Aztec origin.** The wallet invokes `eez_start` once per listed row in one Aztec transaction. The composer quotes the ordered EVM calls in one reversible execution through the real proxies. At settlement EEZ performs the calls in that order and verifies their return bytes against the rolling hash. Each static row enters the EVM destination under `STATICCALL`.

The pinned Aztec account entrypoint accepts up to five application calls per transaction. Both chains' normal execution and gas limits apply. Every accepted batch posts once to the registry.

</details>

## How calls with an Aztec transaction settle

1. The composer simulates the outer application call and discovers its proxy calls in execution order. For an Ethereum-origin call it obtains the remote results from Aztec and records the intended wallet, target and calldata. For an Aztec-origin call it quotes the remote calls on Anvil and supplies those replies to the Noir caller in its outer transaction. The native router logs the executed calls for settlement.
2. The local sequencer builds an actual Aztec checkpoint. The adapter reads the logs from the executed transaction, matches the intent, and, for direct Aztec calls, checks that the signed wallet both opened and finished the reply table. It signs the EEZ public-input digest only if the logs match. The signature binds the deployment, transition roots, Aztec transaction, and EEZ entry. A wrong simulation result either fails that match or fails EEZ’s rolling-hash check during Ethereum execution.
3. The publisher proposes the Aztec checkpoint, submits a mock epoch proof covering that checkpoint, and executes the EEZ settlement in one strict Multicall3 call with the native blob sidecar. The rollup verifies the epoch prefix’s headers and blob opening, calls its development verifier, and advances its proven checkpoint. A failure in any of the three calls reverts all three. The node discards its provisional Aztec state after a rejected proposal.
4. For Ethereum-origin `compose`, the posting queues the EEZ entries. The user's signed Ethereum call follows it in the same block and consumes those entries. The local builder verifies both receipts, the observed proxy calls and the final EEZ root before keeping the block. For an Aztec-origin operation, EEZ executes the discovered Solidity calls and verifies their return data in the posting transaction. Explicit routes still use the settlement callback path.
5. Recovery checks the native `CheckpointProposed`, `L2ProofVerified`, and EEZ settlement events in the posting receipt, as well as the historical archive and Aztec transaction status. For a strict bundle it also verifies the successful user transaction immediately following the posting. The journal records a signed Aztec transaction before broadcast so retries can use its original hash.

The Node module loader installs the integration hooks in memory for Aztec 6.0.0. It checks the expected upstream code before applying each hook. The installed package stays reusable across fresh demo networks.

## Verification and trust model

The GitHub Actions workflow runs the demos, failure tests, network reuse and shutdown checks, and EEZ reference scenarios on Linux and Apple Silicon macOS. [CI workflow](.github/workflows/local-demo.yml)

The end-to-end suite reads both applications independently. It checks both call directions, both late caller reverts, an independently changed target that invalidates a quote, a rejected native checkpoint after an Ethereum write, and receipt recovery by a fresh composer process. It also checks that retrying an operation ID produces exactly one settlement.

The local operator controls sequencing and the ECDSA attester. Aztec’s development verifier accepts an empty validity proof. Strict Ethereum bundles rely on control of the local Anvil miner and its snapshots, not on an Ethereum consensus-level guarantee across separate transactions. Production validity proofs and their generation time are outside this demo. The custom application interface covers public, zero-value calls and static reads. Each chain accounts for its own fees. The native Aztec rollup, AVM execution, EEZ registry, ECDSA verification, cross-chain proxy, and Anvil receipts run as real components. All bundled identities are public development identities.

## Sources

- The sandbox and reference tests use [EEZ core protocol `f1535a3`](https://github.com/eez-association/eez-core-protocol/commit/f1535a3d60a249174bf0f3bd73e5b0d0fb10f581). [EEZ counter walkthrough](https://build.eez.io/dapp-developers/qs0-one-call-two-rollups.html) · [Conformance baseline and remaining work](docs/eez-parity-plan.md#conformance-baseline)
- EEZ defines the verification, entry consumption, protected L2 dispatch, and proof obligations. [Chain integration guide](https://docs.eez.io/integrate-a-chain)
- Aztec provides the local network, Foundry toolchain, and automine checkpoint path. [Local network guide](https://docs.aztec.network/developers/getting_started_on_local_network) · [Pinned automine sequencer](https://github.com/aztec-labs-eng/aztec-node/blob/1b6de149f4fe1cde3c5fb876d3822289f490cd2a/yarn-project/sequencer-client/src/sequencer/automine/automine_sequencer.ts)
