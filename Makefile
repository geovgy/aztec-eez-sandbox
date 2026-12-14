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
	flock "$(EEZ_RUN_DIR)/operation.lock" node src/custom-cli.ts up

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
