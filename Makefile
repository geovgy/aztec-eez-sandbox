# Compatibility targets. Setup, prerequisites and locking live in ./aztec-eez.
SHELL := /bin/bash
.DEFAULT_GOAL := help
PREFIX ?= $(HOME)/.local
export APP ?= examples/starter
export REQUEST
export SENDER
export SUITE

targets := bootstrap build typecheck network-up network-down eez-up eez-deploy \
           eez-simulate eez-register eez-reference pricebook-build pricebook-deploy \
           counter-demo pricebook-demo swap-demo multi-up prover-broker \
           test-e2e test-call-tree test-routes test-parity test-batch test-proof test-circuits \
           test-multi test-multi-many test-multi-sim test-native test-native-timing \
           test-native-workers test-native-joint test-prover-broker test-prover-pool
goals := $(filter $(targets),$(MAKECMDGOALS))
unknown := $(filter-out help install uninstall $(targets),$(MAKECMDGOALS))
.PHONY: help install uninstall $(targets) run-goals

install uninstall:
	@bash scripts/install-cli.sh "$@" "$(PREFIX)/bin"

help:
	@printf 'Aztec EEZ Sandbox\nRun ./aztec-eez --help for all CLI commands.\n\n'
	@printf '  %-38s %s\n' \
	  'make install' 'Link aztec-eez into ~/.local/bin (override with PREFIX)' \
	  'make uninstall' 'Remove the aztec-eez link for this checkout' \
	  'make network-up' 'Start the local network' \
	  'make network-down' 'Stop the local network' \
	  'make eez-up' 'Start the network and deploy the EEZ router' \
	  'make pricebook-deploy' 'Deploy the price books and bind their EEZ proxies' \
	  './aztec-eez compose --chain CHAIN ...' 'Call an application on ethereum or aztec (see ./aztec-eez --help)' \
	  'make counter-demo' 'Run the cross-chain counter demo' \
	  'make pricebook-demo' 'Run the price-book demo' \
	  'make swap-demo' 'Run the token swap demo' \
	  'make eez-deploy [APP=examples/starter]' 'Deploy a pair, register it, and write example requests' \
	  'make eez-simulate REQUEST=request.json' 'Preview the remote calls without submitting' \
	  'make eez-register REQUEST=pair.json' 'Register an explicit-route pair from JSON' \
	  './aztec-eez compose --file request.json' 'Submit a saved outer call' \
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

# Share one runner across goals, including under make -j.
$(targets): run-goals
	@:

run-goals:
	$(if $(unknown),$(error Unknown Make target $(firstword $(unknown))))
	$(if $(filter eez-simulate,$(goals)),$(if $(strip $(REQUEST)),,$(error Run make eez-simulate REQUEST=request.json)))
	$(if $(filter eez-register,$(goals)),$(if $(strip $(REQUEST)),,$(error Use ./aztec-eez register REMOTE_ADDRESS or make eez-register REQUEST=pair.json)))
	@node scripts/make.mjs $(goals)
