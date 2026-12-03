# Local Aztec–Ethereum EEZ composer

This demo runs a public Noir counter on an Aztec local network and a Solidity counter on that network’s Anvil L1. A call from either chain increments the other counter and consumes its return value during the originating application transaction. On a fresh deployment both counters start at 7. Each caller stores 8.

## Run on macOS or Linux

Use Node.js **24.15.0 or newer** with npm. If you want the exact version used in CI, `nvm install && nvm use` in the clone selects 24.22.1. [Aztec 6.0.0 version requirements](https://install.aztec-labs.com/6.0.0/versions)

`make demo` reuses Aztec 6.0.0 from `~/.aztec/versions/6.0.0` (or from your `AZTEC_HOME`), including its bundled Foundry tools and compilers. If the release is missing, bootstrap installs it using Aztec’s installer, which selects 6.0.0 for your stock CLI. If it’s already installed, the demo can use it even when another version is active. Clones share the same toolchain.

EEZ is a Foundry dependency pinned as a Git submodule at `lib/eez-core-protocol`. A plain `git clone` is enough. Bootstrap initializes the submodule and its nested dependencies at their recorded commits.

```sh
make demo         # build, start the local network, deploy, run both directions
make test-e2e     # exercise success, rollback, replay, and recovery on this network
make demo-down    # stop the Aztec node and the Anvil it owns
```

<details>
<summary>First-time setup or a missing command</summary>

The first install uses Python 3, make, and a C/C++ compiler to build a native npm dependency. Bootstrap reuses `flock` from your PATH. If it is missing, bootstrap installs it with Homebrew on macOS or with APT, DNF, YUM, Zypper, or Pacman on Linux. The Linux install uses `sudo` when run as a regular user.

- **macOS.** Xcode Command Line Tools provide Git, make, and the compiler (`xcode-select --install` if missing). Check `bash --version`. If you have Apple’s Bash 3.2, install `bash` with Homebrew and put it on PATH. If `realpath` or `sort -V` is unavailable, install `coreutils` and add `$(brew --prefix coreutils)/libexec/gnubin` to PATH. [Aztec macOS instructions](https://docs.aztec.network/developers/getting_started_on_local_network)
- **Linux (glibc).** Developer workstations usually have Bash, Git, curl, tar, ps, and system certificates. If you're missing the compiler or Python, the relevant packages are `build-essential` and `python3` on Debian or Ubuntu, or `make gcc gcc-c++ python3` on Fedora. The `util-linux` package supplies `flock`.

The optional `make reference` runner uses `jq`. If needed, install it with your package manager.

Upgrading an older clone? After a successful `make build`, you can remove the old `.work/aztec` directory and `.work/aztec-up` download. If you have local edits in `.work/eez-core`, save them before removing that old checkout.

</details>

`make demo-up` starts and deploys without running either counter. Calling it again reuses the running instance. `make demo` prints before/after state, both transaction hashes, the EVM block, and the Aztec checkpoint number and archive root. Subsequent demos increment the current counters. Starting after shutdown creates a fresh network with its own deployment directory.

Both RPCs listen on loopback. `.state/active/network.json` contains the ports. `deployment.json` records the contract addresses. Each successful receipt can be reconstructed while that network is running with `node src/recover.ts <operation-id>`.

`make typecheck` checks the TypeScript against contract ABIs generated from the build. `make reference` runs the two upstream EVM-only scenarios, `counter` and `counterL2`, sequentially. It builds just the reference scripts and their dependencies and uses the upstream runner unmodified.

The GitHub Actions workflow tests native Linux, Apple Silicon macOS, and Intel macOS. Each job builds the contracts, runs both directions and the failure tests, checks reuse and shutdown of the node, and runs the EEZ reference scenarios. [CI workflow](.github/workflows/local-demo.yml)

## Hardware measured

The demo and end-to-end tests passed on a **2-vCPU Linux VM with 7.7 GiB RAM**, using the CPU for all execution. With tools and compiler outputs cached, the final run took **106 seconds** to start a fresh network, deploy, run both demos and all end-to-end tests, and shut down. Peak combined resident memory for the command and its child processes was **1.85 GiB**, sampled every half second. The OS and unrelated processes need additional memory.

On disk, the pinned Aztec toolchain occupied 1.46 GiB and the Noir dependency cache occupied 496 MiB. Allow additional room for compiler downloads, EEZ sources and build outputs, and the retained deployment data for each run. The two-counter reference build peaked at 421 MiB maximum process RSS. Separately compiling all 247 upstream Solidity files took about 16½ minutes and peaked at 4.65 GiB maximum process RSS.

## How the call settles

1. The composer simulates the target and records a signed user request for an Ethereum-origin call, or loads a one-use, operator-authorized return value for an Aztec-origin call. The Noir caller consumes that value through its dispatcher and uses it immediately. A successful Noir execution emits a public log containing the operation ID, direction, and actual result.
2. The local sequencer builds an actual Aztec checkpoint. The adapter reads the application’s log from the executed transaction, matches the intent, and signs the EEZ public-input digest. The signature binds the deployment, transition roots, Aztec transaction, and EEZ entry. A wrong simulation result either fails that match or fails EEZ’s rolling-hash check during Ethereum execution.
3. The publisher packs the native Aztec proposal **and** the EEZ settlement into one strict Multicall3 request, preserving the native blob sidecar. The local publisher’s normal simulation is allowed to filter requests, so both legs must live inside one inner call. A failure reverts that entire call. The node discards its provisional Aztec state after a rejected proposal.
4. The Solidity settlement contract verifies the native checkpoint and archive, posts the batch through the pinned EEZ registry, and checks that the EEZ root advanced. For an Ethereum-origin operation, the posting hook calls the Solidity application and the application gets the Noir result through its EEZ proxy. For an Aztec-origin operation, the immediate EEZ entry executes the Solidity counter and checks its return.
5. Recovery reads the native checkpoint event **and** the EEZ settlement event in the same mined receipt, confirms the historical archive, and checks the Aztec transaction’s execution and checkpoint status. The journal records a signed Aztec transaction before broadcast so retries can use its original hash. Make serializes operations against this single-operation demo.

The Node module loader installs the integration hooks in memory for Aztec 6.0.0. It checks the expected upstream code before applying each hook. The installed package stays reusable across fresh demo networks.

## Verification and trust model

The end-to-end suite reads both applications independently. It checks both call directions, both late caller reverts, an independently changed target that invalidates a quote, a rejected native checkpoint after an Ethereum write, and receipt recovery by a fresh composer process. It also checks that retrying an operation ID produces exactly one settlement.

The local operator controls sequencing and the ECDSA attester. The fixture uses Aztec’s development proving configuration and synthetic epoch settlement. These results apply to the local checkpoint model. The application interface covers public, zero-value counter calls. Rollback assertions cover the target counter and caller’s stored result. The preparatory table load has its own transaction, and each chain accounts for its own fees. The native Aztec rollup, AVM execution, EEZ registry, ECDSA verification, cross-chain proxy, and Anvil receipts run as real components. All bundled identities are public development identities.

## Sources

- The reference contracts and both counter scenarios come from the EEZ demo’s pinned revision. [EEZ counter walkthrough](https://build.eez.io/dapp-developers/qs0-one-call-two-rollups.html) · [Reference run and core protocol pin](https://github.com/eez-association/eez-demos/blob/42f6baaf394768c24fd4118461f77ad38b9f078e/docs/quickstart-runs.md)
- EEZ defines the verification, entry consumption, protected L2 dispatch, and proof obligations. [Chain integration guide](https://docs.eez.io/integrate-a-chain)
- Aztec provides the local network, Foundry toolchain, and automine checkpoint path. [Local network guide](https://docs.aztec.network/developers/getting_started_on_local_network) · [Pinned automine sequencer](https://github.com/aztec-labs-eng/aztec-node/blob/1b6de149f4fe1cde3c5fb876d3822289f490cd2a/yarn-project/sequencer-client/src/sequencer/automine/automine_sequencer.ts)
