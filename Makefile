###############################
# Common defaults/definitions #
###############################

# Checks two given strings for equality.
eq = $(if $(or $(1),$(2)),$(and $(findstring $(1),$(2)),\
                                $(findstring $(2),$(1))),1)




###########
# Aliases #
###########

down: docker.down


up: docker.up




###################
# Docker commands #
###################

# Stop Docker Compose environment and remove all related containers.
#
# Usage:
#	make docker.down

docker.down:
	-docker compose down --rmi=local -v


# Run Docker Compose environment.
#
# Usage:
#	make docker.up [( [background=no]
#	                | background=yes [log=(no|yes)] )]

docker.up: docker.down
	docker compose up --build \
		$(if $(call eq,$(background),yes),-d,--abort-on-container-exit)
ifeq ($(background),yes)
ifeq ($(log),yes)
	docker compose logs -f
endif
endif




##################
# .PHONY section #
##################

.PHONY: down up \
        docker.down docker.up
