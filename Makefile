SHELL := /bin/bash
.DEFAULT_GOAL := demo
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

demo: demo-up
	flock .state/operation.lock node src/demo.ts

test-e2e: demo-up
	flock .state/operation.lock node src/e2e.ts

demo-down:
	bash scripts/network.sh down
