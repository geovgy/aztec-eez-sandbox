SHELL := /bin/bash
.DEFAULT_GOAL := demo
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

.PHONY: bootstrap build typecheck reference demo-up demo demo-down test-e2e

bootstrap:
	bash scripts/bootstrap.sh

build: bootstrap
	"$(FORGE_BIN)" build -j 1 --skip test --skip script
	node scripts/abis.mjs
	cd noir && aztec compile

typecheck: build
	node_modules/.bin/tsc

reference: bootstrap
	mkdir -p .state
	flock .state/reference.lock bash scripts/reference.sh

demo-up: build
	bash scripts/network.sh up

ifeq ($(strip $(REQUEST)),)
demo: demo-up
	flock "$(EEZ_RUN_DIR)/operation.lock" node src/demo.ts
else
demo: demo-up
	cd custom-router && aztec compile
	flock "$(EEZ_RUN_DIR)/operation.lock" node src/custom-cli.ts demo "$$REQUEST"
endif

test-e2e: demo-up
	flock "$(EEZ_RUN_DIR)/operation.lock" node src/e2e.ts

demo-down:
	bash scripts/network.sh down

.PHONY: custom-up custom-register custom-call custom-example swap-example
custom-up: demo-up
	cd custom-router && aztec compile
	flock "$(EEZ_RUN_DIR)/operation.lock" node src/custom-cli.ts up

custom-register:
	flock "$(EEZ_RUN_DIR)/operation.lock" node src/custom-cli.ts register "$$REQUEST"

custom-call:
	flock "$(EEZ_RUN_DIR)/operation.lock" node src/custom-cli.ts call "$$REQUEST"

custom-example: custom-up
	cd examples/custom/noir && aztec compile
	flock "$(EEZ_RUN_DIR)/operation.lock" node examples/custom/demo.ts

swap-example: custom-up
	cd examples/swap/noir && aztec compile
	flock "$(EEZ_RUN_DIR)/operation.lock" node examples/swap/demo.ts
