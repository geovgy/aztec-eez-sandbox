# Compatibility targets. Setup, prerequisites and locking live in ./eez.
SHELL := /bin/bash
.DEFAULT_GOAL := help
export APP ?= examples/starter
export REQUEST
export SENDER

targets := bootstrap build typecheck network-up network-down eez-up eez-deploy \
           eez-simulate eez-register eez-reference pricebook-build pricebook-deploy \
           counter-demo pricebook-demo swap-demo test-e2e test-call-tree test-routes
goals := $(filter $(targets),$(MAKECMDGOALS))
unknown := $(filter-out help $(targets),$(MAKECMDGOALS))
.PHONY: help $(targets) run-goals

help:
	@printf 'Aztec EEZ Sandbox\nRun ./eez --help for all CLI commands.\n\n'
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

# Share one runner across goals, including under make -j.
$(targets): run-goals
	@:

run-goals:
	$(if $(unknown),$(error Unknown Make target $(firstword $(unknown))))
	$(if $(filter eez-simulate,$(goals)),$(if $(strip $(REQUEST)),,$(error Run make eez-simulate REQUEST=request.json)))
	$(if $(filter eez-register,$(goals)),$(if $(strip $(REQUEST)),,$(error Use ./eez register REMOTE_ADDRESS or make eez-register REQUEST=pair.json)))
	@node scripts/make.mjs $(goals)
