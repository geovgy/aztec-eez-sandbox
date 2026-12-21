# One CLI for the Aztec EEZ sandbox

[`./aztec-eez`](../aztec-eez) runs the sandbox workflow from a local checkout. The [Makefile](../Makefile) keeps all target names as compatibility wrappers, including the multi-rollup, parity and proving workflows. Use `./aztec-eez --help` to see the full command list, even on a fresh clone.

## Running a price-book purchase

```sh
./aztec-eez deploy pricebook
./aztec-eez compose --chain ethereum books 'buy(uint256,uint256)' 7 21
./aztec-eez down
```

Deployment handles first-run setup and saves the alias `books`. No separate start command is required. For the starter, inspect the preview before submitting the call.

```sh
./aztec-eez deploy
request=.state/active/latest-pair/to-aztec.json
./aztec-eez simulate --file "$request"
./aztec-eez call "$request"
./aztec-eez down
```

The starter uses explicit routes. Use `compose --file` for outer calls and ordered batches. [Simulation](../src/custom-cli.ts) accepts explicit routes and rejects an outer call with a top-level `to`.

## Command mapping

| Previous command | CLI command | Behavior |
| --- | --- | --- |
| `make`, `make help` | `./aztec-eez`, `./aztec-eez --help` | Show all groups without installing anything or creating state. |
| `make bootstrap` | `./aztec-eez bootstrap` | Install or reuse the pinned toolchain and fetch submodules. |
| `make build`, `make typecheck` | `./aztec-eez build`, `./aztec-eez typecheck` | Generate ABIs before checking TypeScript. |
| `make network-up` | `./aztec-eez network up` | Start or reuse Aztec and Anvil with base deployments. |
| `make eez-up` | `./aztec-eez up` | Also compile and enable the EEZ router and proxies on every node. |
| `make network-down` | `./aztec-eez down` | Stop the owned network without a build. |
| `make eez-deploy [APP=examples/my-app]` | `./aztec-eez deploy [--app examples/my-app]` | Default to `examples/starter`. Deploy a fresh pair and update `latest-pair` on success. |
| `make pricebook-build`, `make pricebook-deploy` | `./aztec-eez build pricebook`, `./aztec-eez deploy pricebook` | Both start or reuse EEZ. |
| `make eez-simulate REQUEST=req.json SENDER=ADDR` | `./aztec-eez simulate --file req.json --sender ADDR` | Preview a route with an optional wallet override. |
| `make eez-register REQUEST=pair.json` | `./aztec-eez register --file pair.json` | Register a pair from JSON. Pass one address for proxy registration or three positional values for named registration. |
| `make counter-demo`, `make pricebook-demo`, `make swap-demo` | `./aztec-eez demo counter`, `./aztec-eez demo pricebook`, `./aztec-eez demo swap` | Compile the selected example and run its driver. |
| `make test-e2e`, `make test-call-tree`, `make test-routes` | `./aztec-eez test e2e`, `./aztec-eez test call-tree`, `./aztec-eez test routes` | Require the base network, EEZ plus call-tree compilation, or the price-book build respectively. |
| `make multi-up [EEZ_ROLLUPS=3]` | `./aztec-eez multi-up` or `./aztec-eez up --rollups 3` | Start two nodes by default. The explicit count overrides `EEZ_ROLLUPS`. |
| `make test-parity` | `./aztec-eez test parity` | Run gas and payload checks, then compare rollback traces on a high-gas network. |
| `make test-multi`, `make test-multi-many`, `make test-multi-sim` | `./aztec-eez test multi`, `./aztec-eez test multi-many`, `./aztec-eez test multi-sim` | Test two nodes, three or more nodes, or two simulated provers. |
| `make test-batch`, `make test-proof`, `make test-circuits` | `./aztec-eez test batch`, `./aztec-eez test proof`, `./aztec-eez test circuits` | Exercise the batch lifecycle, pinned proof and live circuit simulation. |
| `make test-native-workers`, `make test-native-timing` | `./aztec-eez test native-workers`, `./aztec-eez test native-timing` | Test native worker restart and measure checkpoint publication. |
| `make test-native`, `make test-native-joint` | `./aztec-eez test native`, `./aztec-eez test native-joint` | Prove fresh single-rollup or joint settlements on a [native prover host](proof-backed-settlement.md). |
| `make prover-broker` | `./aztec-eez prover-broker` | Serve the loopback prover. Set `EEZ_PROOF_MODE=simulate` for simulation. |
| `make test-prover-broker` | `./aztec-eez test prover-broker` | Check cancellation, stale output rejection and settlement. |
| `make test-prover-pool SUITE=test-multi-sim` | `./aztec-eez test prover-pool --suite multi-sim` | Run with one fresh broker per rollup. Other choices are `native-timing` (default), `native` and `native-joint`. |
| `make eez-reference` | `./aztec-eez test reference` | Bootstrap and run the pinned baseline under its separate lock without starting the network. |
| `node src/recover.ts ID` | `./aztec-eez recover ID` | Look up a mined receipt. |

The existing `compose`, `call`, `to-ethereum` and `to-aztec` syntax still supports callbacks, batching and operation IDs. Calls use an existing deployment. Starting a fresh network would invalidate the addresses in saved requests.

## How setup works

[The launcher](../aztec-eez) and [argument parser](../src/cli-args.ts) use Node built-ins. They validate syntax before reading deployment state or loading the SDK. [The sandbox runner](../src/sandbox.ts) starts child processes with argument arrays, so paths containing spaces, ABI signatures and array arguments reach the tools intact.

For example, `./aztec-eez deploy pricebook` runs these steps in order.

1. [Bootstrap](../scripts/bootstrap.sh) checks for `flock`, installs or reuses Aztec 6.0.0, links the shared `node_modules` directory and fetches the pinned submodules.
2. The build runs the pinned Forge with one job, [generates the TypeScript ABIs](../scripts/abis.mjs) and compiles the base Noir package.
3. [The network script](../scripts/network.sh) checks process ownership, starts or reuses the network, waits for readiness and runs `src/deploy.ts` on each node.
4. The runner compiles `custom-router`, `discovery-router` and `ethereum-proxy`, then uses [the node runner](../src/run-nodes.ts) to execute `src/custom-cli.ts up` for each node.
5. The runner compiles `examples/custom/noir` and runs [the price-book deployer](../examples/custom/deploy.ts). The deployer prints the pair as JSON.

For `./aztec-eez test e2e call-tree routes`, setup runs once for each shared prerequisite. The first failed process stops the run. Separate invocations can repeat the build. The [Make adapter](../scripts/make.mjs) runs all requested goals in order in one CLI process, including under `make -j`. The [test runner](../src/cli-suites.ts) shares build artifacts across suites and keeps per-network setup and settings separate.

## State and locking

- The default state directory is `.state/active`. Set `EEZ_RUN_DIR` to select a separate network. For a cold retry, `EEZ_STATE` can point at a copy of the metadata. Both `compose` and `recover` support recovery without `custom.json`.
- The network script owns `lifecycle.lock`. It waits for `operation.lock` during shutdown. The CLI takes `operation.lock` around individual router, deployment, demo, test and call processes. Recovery uses the existing L1 lock, so it can run inside an already locked test.
- Isolated suites create their own state under `.state` and ignore `EEZ_STATE` and `EEZ_GROUP` from the calling shell. The runner stops disposable networks after success, failure or interruption and keeps their logs for inspection.
- The upstream reference suite runs under `.state/reference.lock` independently of the sandbox network.

## Verification

Run `node --test tests/cli.test.mjs` for isolated checks of usage, prerequisites, paths, process failures and Make compatibility. [CI](../.github/workflows/local-demo.yml) runs the live suites on Ubuntu and Apple Silicon macOS, including [starter previews](../scripts/test-starter.sh), [registration and named calls](../scripts/test-named-calls.sh), [sender selection](../scripts/test-senders.sh), receipt recovery, network reuse, shutdown and the pinned reference baseline.
