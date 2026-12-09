# Operational entry points for the wallet backend.
#
# `make up` never deletes data. The database lives in the named volume
# `wallet_db-data` and survives `make down`, `make up` and `docker compose
# down`. Only `make reset` removes it, and only after an explicit confirmation.

COMPOSE ?= docker compose

.DEFAULT_GOAL := help

###############################
# Common defaults/definitions #
###############################

# Checks two given strings for equality.
eq = $(if $(or $(1),$(2)),$(and $(findstring $(1),$(2)),\
                                $(findstring $(2),$(1))),1)

###############
# Entry points #
###############

.PHONY: help
help: ## Show this help
	@echo "Wallet backend"
	@echo ""
	@grep -hE '^[a-zA-Z_.-]+:.*?## ' $(MAKEFILE_LIST) \
		| sort \
		| awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-10s\033[0m %s\n", $$1, $$2}'
	@echo ""
	@echo "The stack: nginx :3000 -> two app replicas -> PostgreSQL."
	@echo "Migrations are applied by the 'migrate' service before the replicas start."
	@echo "It runs on every 'make up'; Prisma applies only what is still pending."

.PHONY: up
up: ## Build images and start the stack in the background (data is preserved)
	$(COMPOSE) up --build --detach
	@echo ""
	@echo "GraphQL  http://localhost:$${HTTP_PORT:-3000}/graphql"
	@echo "Health   http://localhost:$${HTTP_PORT:-3000}/health"
	@echo "Logs     make logs"

.PHONY: down
down: ## Stop and remove containers (keeps the database volume)
	$(COMPOSE) down

.PHONY: logs
logs: ## Follow logs from every service
	$(COMPOSE) logs --follow --tail=100

.PHONY: ps
ps: ## Show container status, including the one-shot migration service
	$(COMPOSE) ps --all

.PHONY: build
build: ## Build the application and migration images without starting anything
	$(COMPOSE) build

.PHONY: reset
reset: ## DESTRUCTIVE: delete all containers AND the database volume
	@echo "This deletes the 'wallet' database volume and everything in it:"
	@echo "users, accounts and transactions created by the migrations and by hand."
	@echo "Containers are removed too. This cannot be undone."
	@echo ""
	@printf "Type 'delete-wallet-data' to continue: " && read answer; \
	if [ "$$answer" != "delete-wallet-data" ]; then \
		echo "Aborted. Nothing was deleted."; \
		exit 1; \
	fi
	$(COMPOSE) down --volumes --remove-orphans
	@echo "Database volume removed. The next 'make up' migrates from scratch."

##################
# .PHONY section #
##################

.PHONY: help up down logs ps build reset
