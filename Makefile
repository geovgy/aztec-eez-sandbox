SHELL := /bin/bash
.DEFAULT_GOAL := help
export EEZ_RUN_DIR ?= $(CURDIR)/.state
export APP ?= examples/starter
export REQUEST
export SENDER
export AZTEC_HOME ?= $(HOME)/.aztec
tools := $(AZTEC_HOME)/versions/6.0.0
export PATH := $(tools)/internal-bin:$(tools)/bin:$(PATH)
export ANVIL_BIN := $(tools)/internal-bin/anvil
export FORGE_BIN := $(tools)/internal-bin/forge
export LOG_LEVEL ?= warn
export RAYON_NUM_THREADS ?= 1
export UV_THREADPOOL_SIZE ?= 2

.PHONY: help bootstrap build typecheck eez-reference network-up counter-demo network-down test-e2e test-call-tree

help:
	@printf 'Aztec EEZ Sandbox\n\n'
	@printf '  %-38s %s\n' \
	  'make network-up' 'Start the local network' \
	  'make network-down' 'Stop the local network' \
	  'make eez-up' 'Start the network and deploy the EEZ router' \
	  'make pricebook-deploy' 'Deploy the price books and bind their EEZ proxies' \
	  './eez compose --chain CHAIN ...' 'Call an application on ethereum or aztec (see ./eez --help)' \
	  'make counter-demo' 'Run the cross-chain counter demo' \
	  'make pricebook-demo' 'Run the price-book demo' \
	  'make swap-demo' 'Run the token swap demo' \
	  'make eez-deploy [APP=examples/starter]' 'Deploy a pair, register it, and write example requests' \
	  'make eez-simulate REQUEST=request.json' 'Preview the remote calls without submitting' \
	  'make eez-register REQUEST=pair.json' 'Register an explicit-route pair from JSON' \
	  './eez compose --file request.json' 'Submit a saved outer call' \
	  'make test-e2e' 'Run the sandbox end-to-end tests' \
	  'make multi-up' 'Start two Aztec nodes sharing one L1 and registry' \
	  'make test-multi' 'Test joint roots, both origins, direct and nested delivery, rejection and replay' \
	  'make test-multi-many' 'Settle a three-rollup chain, then strict subsets on the same L1' \
	  'make test-multi-sim' 'Simulate both provers and expire a partially staged joint request' \
	  'make test-batch' 'Exercise EEZ lifecycle, EIP-4844 and proof thresholds' \
	  'make test-proof' 'Verify an Aztec release proof and EEZ attestation on Anvil' \
	  'make test-circuits' 'Exercise live circuit inputs and the publication deadline' \
	  'make test-native-workers' 'Interrupt and restart the native Aztec prover' \
	  'make test-prover-broker' 'Reject stale results and settle a fresh checkpoint through the Aztec v6 broker' \
	  'make prover-broker' 'Run a dedicated Aztec v6 proving broker on loopback' \
	  'make test-native-timing' 'Measure fresh native proof preparation and builder inclusion for one EEZ call' \
	  'make test-native' 'Generate and verify fresh proofs on a private Linux network' \
	  'make test-native-joint' 'Settle one nested call using fresh proofs from two rollups' \
	  'make test-prover-pool' 'Run SUITE with one fresh prover broker per rollup' \
	  'make test-parity' 'Check delivery gas, wire bounds and upstream rollback tables' \
	  'make test-call-tree' 'Verify nested EEZ calls from both chains' \
	  'make test-routes' 'Test discovery, explicit routes and receipt recovery' \
	  'make eez-reference' 'Run the pinned EEZ reference tests and scenarios'

bootstrap:
	bash scripts/bootstrap.sh

build: bootstrap
	"$(FORGE_BIN)" build -j 1 --skip test --skip script
	node scripts/abis.mjs
	cd noir && aztec compile

typecheck: build
	node_modules/.bin/tsc

eez-reference: bootstrap
	mkdir -p .state
	flock .state/reference.lock bash scripts/reference.sh

network-up: build
	bash scripts/network.sh up

counter-demo: eez-up
	cd examples/counter/noir && aztec compile
	flock "$(EEZ_RUN_DIR)/operation.lock" node src/demo.ts

test-e2e: network-up
	flock "$(EEZ_RUN_DIR)/operation.lock" node src/e2e.ts

test-call-tree: eez-up
	cd tests/call-tree/noir && aztec compile
	flock "$(EEZ_RUN_DIR)/operation.lock" node tests/call-tree/test.ts

network-down:
	bash scripts/network.sh down

.PHONY: eez-up eez-deploy eez-simulate eez-register pricebook-build pricebook-deploy pricebook-demo test-routes swap-demo
eez-up: network-up
	cd custom-router && aztec compile
	cd discovery-router && aztec compile
	cd ethereum-proxy && aztec compile
	flock "$(EEZ_RUN_DIR)/operation.lock" node src/run-nodes.ts src/custom-cli.ts up

eez-deploy: eez-up
	cd "$$APP/noir" && aztec compile
	flock "$(EEZ_RUN_DIR)/operation.lock" node "$$APP/deploy.ts"

eez-simulate:
	$(if $(strip $(REQUEST)),,$(error Run make eez-simulate REQUEST=request.json))
	@test -f "$(EEZ_RUN_DIR)/active/custom.json" || { echo 'Run make eez-up first' >&2; exit 1; }
	args=(); if [[ -n "$$SENDER" ]]; then args+=(--sender "$$SENDER"); fi; \
	  flock "$(EEZ_RUN_DIR)/operation.lock" node src/custom-cli.ts simulate "$$REQUEST" "$${args[@]}"

eez-register:
	$(if $(strip $(REQUEST)),,$(error Use ./eez register REMOTE_ADDRESS or make eez-register REQUEST=pair.json))
	flock "$(EEZ_RUN_DIR)/operation.lock" node src/custom-cli.ts register "$$REQUEST"

pricebook-build: eez-up
	cd examples/custom/noir && aztec compile

pricebook-deploy: pricebook-build
	flock "$(EEZ_RUN_DIR)/operation.lock" node examples/custom/deploy.ts

pricebook-demo: pricebook-build
	flock "$(EEZ_RUN_DIR)/operation.lock" node examples/custom/demo.ts

test-routes: pricebook-build
	flock "$(EEZ_RUN_DIR)/operation.lock" node examples/custom/test-routes.ts

swap-demo: eez-up
	cd examples/swap/noir && aztec compile
	flock "$(EEZ_RUN_DIR)/operation.lock" node examples/swap/demo.ts

.PHONY: test-parity
# Use a disposable, high-gas network without changing any active sandbox.
test-parity: build
	"$(FORGE_BIN)" build -j 1 test/ReferenceChecks.sol
	"$(FORGE_BIN)" test -j 1 --match-path test/Gas.t.sol
	node tests/parity/bounds.ts
	cd tests/call-tree/noir && aztec compile
	cd tests/parity/noir && aztec compile
	@set -eu; mkdir -p .state; EEZ_RUN_DIR=$$(mktemp -d "$(CURDIR)/.state/parity-XXXXXX"); export EEZ_RUN_DIR EEZ_HIGH_GAS=1; \
	  trap 'bash scripts/network.sh down' EXIT; \
	  $(MAKE) eez-up; \
	  flock "$$EEZ_RUN_DIR/operation.lock" node tests/parity/test.ts

.PHONY: multi-up test-multi test-multi-many test-multi-sim test-native-joint test-batch
multi-up: export EEZ_ROLLUPS ?= 2
multi-up: eez-up

test-multi-many: export EEZ_ROLLUPS ?= 3
test-multi-many: build
	cd tests/multi/noir && aztec compile
	@set -eu; mkdir -p .state; EEZ_RUN_DIR=$$(mktemp -d "$(CURDIR)/.state/many-XXXXXX"); export EEZ_RUN_DIR; \
	  trap 'bash scripts/network.sh down' EXIT; \
	  $(MAKE) multi-up; \
	  flock "$$EEZ_RUN_DIR/operation.lock" node tests/multi/many.ts; \
	  node tests/multi/deployment.ts --after-settlement

test-multi-sim:
	EEZ_PROOF_MODE=simulate EEZ_SERIAL_PROVER=1 EEZ_PROOF_WINDOW_MS=180000 $(MAKE) test-multi

test-native-joint: export EEZ_PROOF_MODE=native
test-native-joint: joint_args=--one-settlement
test-multi test-native-joint: build
	cd tests/multi/noir && aztec compile
	@set -eu; mkdir -p .state; EEZ_RUN_DIR=$$(mktemp -d "$(CURDIR)/.state/multi-XXXXXX"); export EEZ_RUN_DIR; \
	  trap 'bash scripts/network.sh down' EXIT; \
	  if [[ $${EEZ_PROOF_MODE:-mock} == mock ]]; then bash tests/multi/deployment.sh; fi; \
	  $(MAKE) multi-up; \
	  if [[ $${EEZ_PROOF_MODE:-mock} == mock ]]; then node tests/multi/deployment.ts; fi; \
	  flock "$$EEZ_RUN_DIR/operation.lock" node tests/multi/test.ts $(joint_args); \
	  if [[ $${EEZ_PROOF_MODE:-mock} != native ]]; then \
	    flock "$$EEZ_RUN_DIR/operation.lock" node tests/multi/ethereum.ts; \
	    flock "$$EEZ_RUN_DIR/operation.lock" node tests/multi/rollback.ts; \
	  fi; \
	  if [[ $${EEZ_PROOF_MODE:-mock} == mock ]]; then node tests/multi/deployment.ts --after-settlement; fi

test-batch: build
	@set -eu; mkdir -p .state; EEZ_STATE=$$(mktemp -d "$(CURDIR)/.state/batch-XXXXXX"); \
	  export EEZ_STATE; node tests/batch/test.ts

.PHONY: test-proof
test-proof: build
	"$(FORGE_BIN)" test -j 1 --match-path test/ProofPolicy.t.sol
	node tests/proof/deadline.ts
	bash scripts/epoch-fixture.sh
	@set -eu; EEZ_STATE=$$(mktemp -d "$(CURDIR)/.state/proof-XXXXXX"); export EEZ_STATE; node tests/proof/test.ts

.PHONY: test-circuits test-native test-native-workers test-native-timing
test-circuits: build
	mkdir -p .state
	bash scripts/test-circuits.sh

.PHONY: prover-broker test-prover-broker test-prover-pool
test-prover-pool: export SUITE ?= test-native-timing
test-prover-pool: build
	node tests/proof/pool.ts "$$SUITE"

test-prover-broker: build
	node tests/proof/broker.ts
	@set -eu; mkdir -p .state; EEZ_RUN_DIR=$$(mktemp -d "$(CURDIR)/.state/broker-test-XXXXXX"); \
	  export EEZ_RUN_DIR EEZ_ROLLUPS=1 EEZ_PROOF_WINDOW_MS=72000; \
	  if [[ $${EEZ_PROOF_MODE:-mock} != native ]]; then export EEZ_PROOF_MODE=simulate; fi; \
	  trap 'bash scripts/network.sh down' EXIT; \
	  node tests/proof/broker-settlement.ts

prover-broker: export EEZ_PROOF_MODE ?= native
prover-broker: build
	@set -eu; \
	  if [[ $$EEZ_PROOF_MODE == native ]]; then \
	    bash scripts/prover-tools.sh; \
	    export BB_BINARY_PATH="$${BB_BINARY_PATH:-$(CURDIR)/.state/prover-bin/bb-avm}" \
	      NOIR_EXECUTE_BINARY_PATH="$${NOIR_EXECUTE_BINARY_PATH:-$(CURDIR)/.state/prover-bin/noir-execute}"; \
	  fi; \
	  mkdir -p .state; EEZ_STATE=$$(mktemp -d "$(CURDIR)/.state/broker-XXXXXX"); export EEZ_STATE; \
	  exec node --import ./src/node-hooks.ts src/serve-prover.ts

test-native-workers: build
	@set -eu; \
	  if [[ -z "$${BB_BINARY_PATH:-}" || -z "$${NOIR_EXECUTE_BINARY_PATH:-}" ]]; then bash scripts/prover-tools.sh; fi; \
	  export BB_BINARY_PATH="$${BB_BINARY_PATH:-$(CURDIR)/.state/prover-bin/bb-avm}" \
	    NOIR_EXECUTE_BINARY_PATH="$${NOIR_EXECUTE_BINARY_PATH:-$(CURDIR)/.state/prover-bin/noir-execute}"; \
	  mkdir -p .state; EEZ_STATE=$$(mktemp -d "$(CURDIR)/.state/worker-test-XXXXXX"); \
	  export EEZ_STATE EEZ_PROOF_MODE=native; trap 'rm -rf "$$EEZ_STATE"' EXIT; \
	  node --import ./src/node-hooks.ts tests/proof/worker.ts

test-native-joint: test-native-workers
test-native test-native-timing: test-native-workers
	@set -eu; mkdir -p .state; EEZ_RUN_DIR=$$(mktemp -d "$(CURDIR)/.state/native-XXXXXX"); \
	  export EEZ_RUN_DIR EEZ_ROLLUPS=1 EEZ_PROOF_MODE=native; \
	  echo "Native run directory $$EEZ_RUN_DIR"; \
	  trap 'bash scripts/network.sh down' EXIT; \
	  if ! bash scripts/network.sh up; then \
	    for record in "$$EEZ_RUN_DIR"/active/rejected-*.json; do \
	      [[ -f "$$record" ]] || continue; \
	      cat "$$record" >&2; echo >&2; \
	      if [[ "$@" == test-native-timing ]] && grep -Fq 'Aztec proof missed its publication window' "$$record"; then \
	        node tests/proof/timeout.ts --native; \
	      fi; \
	    done; \
	    exit 1; \
	  fi; \
	  node $(if $(filter test-native-timing,$@),tests/proof/native-timing.ts,src/e2e.ts)
