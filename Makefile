SHELL := /bin/bash
.DEFAULT_GOAL := help
export EEZ_RUN_DIR ?= $(CURDIR)/.state
export REQUEST
export AZTEC_HOME ?= $(HOME)/.aztec
tools := $(AZTEC_HOME)/versions/6.0.0
export PATH := $(tools)/internal-bin:$(tools)/bin:$(PATH)
export ANVIL_BIN := $(tools)/internal-bin/anvil
export FORGE_BIN := $(tools)/internal-bin/forge
export LOG_LEVEL ?= warn
export RAYON_NUM_THREADS ?= 1
export UV_THREADPOOL_SIZE ?= 2

.PHONY: help bootstrap build typecheck eez-reference network-up counter-demo network-down test-e2e

help:
	@printf 'Aztec EEZ Sandbox\n\n'
	@printf '  %-38s %s\n' \
	  'make network-up' 'Start the local network' \
	  'make network-down' 'Stop the local network' \
	  'make eez-up' 'Start the network and deploy the EEZ router' \
	  'make eez-register REQUEST=pair.json' 'Register a contract pair' \
	  'make eez-call REQUEST=request.json' 'Submit an EEZ request' \
	  'make counter-demo' 'Run the cross-chain counter demo' \
	  'make pricebook-demo' 'Run the price-book demo' \
	  'make swap-demo' 'Run the token swap demo' \
	  'make test-e2e' 'Run the sandbox end-to-end tests' \
	  'make eez-reference' 'Run the upstream EEZ scenarios'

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

counter-demo: network-up
	flock "$(EEZ_RUN_DIR)/operation.lock" node src/demo.ts

test-e2e: network-up
	flock "$(EEZ_RUN_DIR)/operation.lock" node src/e2e.ts

network-down:
	bash scripts/network.sh down

.PHONY: eez-up eez-register eez-call pricebook-demo swap-demo
eez-up: network-up
	cd custom-router && aztec compile
	flock "$(EEZ_RUN_DIR)/operation.lock" node src/custom-cli.ts up

eez-register:
	$(if $(strip $(REQUEST)),,$(error Run make eez-register REQUEST=pair.json))
	flock "$(EEZ_RUN_DIR)/operation.lock" node src/custom-cli.ts register "$$REQUEST"

eez-call:
	$(if $(strip $(REQUEST)),,$(error Run make eez-call REQUEST=request.json))
	flock "$(EEZ_RUN_DIR)/operation.lock" node src/custom-cli.ts call "$$REQUEST"

pricebook-demo: eez-up
	cd examples/custom/noir && aztec compile
	flock "$(EEZ_RUN_DIR)/operation.lock" node examples/custom/demo.ts

swap-demo: eez-up
	cd examples/swap/noir && aztec compile
	flock "$(EEZ_RUN_DIR)/operation.lock" node examples/swap/demo.ts
