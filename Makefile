.PHONY: help
.PHONY: build build-all build-cli build-web build-frontend build-ios pod-install
.PHONY: test test-go test-web lint-web e2e test-ios e2e-ios frontend-test-ready test-web-run lint-web-run e2e-run
.PHONY: run-cli run-frontend run-backend web web-logs web-stop web-status backend-stop web-watch web-watch-stop web-watch-logs
.PHONY: autostart-install autostart-uninstall autostart-status
.PHONY: install-project-tools install-skill install-skill-copy install-skill-list clean
.PHONY: stage-web activate-web-stage install-skill-cli install-skill-run

# The service scripts derive the default port from the HTTPS opt-in and certificate settings.
# SOPHIA_LISTEN_ADDR only overrides the backend's own listener.
# Preserve the environment inherited by existing service installations.
export SOPHIA_CERTS_DIR ?= $(QUARTET_CERTS_DIR)
export SOPHIA_ENABLE_HTTPS ?= $(QUARTET_ENABLE_HTTPS)
WEB_PROCESS := (sophia|quartet)-web
shell_quote = '$(subst ','"'"',$(1))'
DEFAULT_BACKEND_PORT := $(shell LOCAL_MEMORY=$(call shell_quote,$(LOCAL_MEMORY)) \
	SOPHIA_CERTS_DIR=$(call shell_quote,$(SOPHIA_CERTS_DIR)) \
	SOPHIA_ENABLE_HTTPS=$(call shell_quote,$(SOPHIA_ENABLE_HTTPS)) \
	sh $(call shell_quote,$(CURDIR)/scripts/web-port.sh))
BACKEND_PORT := $(DEFAULT_BACKEND_PORT)
ifeq ($(DEFAULT_BACKEND_PORT),443)
BACKEND_PROTO := https
ifneq ($(shell id -u),0)
SUDO := sudo
endif
else
BACKEND_PROTO := http
endif
WEB_STAGE_DIR ?=
BACKEND_LOG := /tmp/quartet-backend.log
WATCHDOG_LOG := /tmp/quartet-watchdog.log
WATCHDOG_PID := /tmp/quartet-watchdog.pid
WATCHDOG := $(CURDIR)/scripts/watchdog.sh
AUTOSTART_SH := $(CURDIR)/scripts/autostart.sh
# agent = LaunchAgent (starts at login, no sudo); daemon = LaunchDaemon
# (starts at boot before login, needs sudo for install/uninstall).
AUTOSTART_SCOPE ?= agent
FRONTEND_ENV_CHECK := $(CURDIR)/scripts/frontend-env-check.sh
FRONTEND_DEPS := $(CURDIR)/scripts/frontend-deps.sh
BUILD_TIME ?= $(shell date -u '+%Y-%m-%dT%H:%M:%SZ')
GIT_COMMIT ?= $(shell git rev-parse --short=12 HEAD 2>/dev/null || echo unknown)
GIT_DIRTY ?= $(shell if [ -n "$$(git status --porcelain 2>/dev/null)" ]; then echo true; else echo false; fi)
WEB_LDFLAGS := -X main.buildTime=$(BUILD_TIME) -X main.buildCommit=$(GIT_COMMIT) -X main.buildDirty=$(GIT_DIRTY)
BACKEND_PACKAGE := ./backend/cmd/web
IOS_TEST_DESTINATION ?= platform=iOS Simulator,name=iPhone 17 Pro,OS=latest
IOS_DERIVED_DATA ?= /tmp/quartet-ios-derived

# Skill install (see install-skill target). The sophia-workflow skill drives
# the sophia-cli binary, which its SKILL.md (requires.bins) expects on PATH, so
# installing the skill is two steps: build+install the CLI into INSTALL_BIN_DIR,
# then register the skill directory with the `skills` CLI for each AI Provider.
SOPHIA_CLI_BIN := $(CURDIR)/bin/sophia-cli
INSTALL_BIN_DIR ?= $(HOME)/.local/bin
SKILL_NAME ?= sophia-workflow
SKILL_SOURCE ?= $(CURDIR)/skill
SKILLS_CLI ?= npx --yes skills
SKILL_AI_PROVIDERS ?= claude-code codex opencode trae trae-cn
PROJECT_SKILL_NAMES := sophia-workflow sophia-schedule sophia-wechat
# Old invocations such as make install-skill SKILL_NAME=quartet-workflow
# still select the corresponding project skill.
INSTALL_SKILL_NAME = $(patsubst quartet-%,sophia-%,$(SKILL_NAME))
SKILL_AI_PROVIDER_FLAGS = $(foreach aiProvider,$(SKILL_AI_PROVIDERS),--agent "$(aiProvider)")
SKILL_COPY_FLAG ?=

help:
	@printf 'Usage: make <target>\n\n'
	@printf 'Build targets:\n'
	@printf '  %-24s %s\n' 'build' 'Build CLI, backend, and frontend artifacts'
	@printf '  %-24s %s\n' 'build-all' 'Run go build ./...'
	@printf '  %-24s %s\n' 'build-cli' 'Build bin/sophia-cli'
	@printf '  %-24s %s\n' 'build-web' 'Build bin/sophia-web'
	@printf '  %-24s %s\n' 'build-frontend' 'Build frontend SPA into static/'
	@printf '  %-24s %s\n' 'pod-install' 'Install iOS CocoaPods dependencies'
	@printf '  %-24s %s\n\n' 'build-ios' 'Build the iOS app (requires macOS + Xcode)'
	@printf 'Test targets:\n'
	@printf '  %-24s %s\n' 'test' 'Run Go, frontend component, and Playwright E2E tests'
	@printf '  %-24s %s\n' 'test-go' 'Run go test ./...'
	@printf '  %-24s %s\n' 'test-web' 'Run frontend component tests'
	@printf '  %-24s %s\n' 'lint-web' 'Run frontend ESLint checks'
	@printf '  %-24s %s\n' 'test-ios' 'Build the iOS app for Simulator without signing'
	@printf '  %-24s %s\n' 'e2e-ios' 'Run native iOS UI tests in Simulator'
	@printf '  %-24s %s\n\n' 'e2e' 'Run frontend Playwright E2E tests'
	@printf 'Run/service targets:\n'
	@printf '  %-24s %s\n' 'run-cli' 'Run sophia-cli with go run'
	@printf '  %-24s %s\n' 'run-backend' 'Run web backend with go run'
	@printf '  %-24s %s\n' 'run-frontend' 'Run Vite dev server'
	@printf '  %-24s %s\n' 'web' 'Build frontend/backend and start or restart web service'
	@printf '  %-24s %s\n' 'web-status' 'Show backend and watchdog status'
	@printf '  %-24s %s\n' 'web-logs' 'Follow backend log'
	@printf '  %-24s %s\n' 'web-stop' 'Stop watchdog, backend, and orphan sophia-web processes'
	@printf '  %-24s %s\n' 'backend-stop' 'Stop backend only; watchdog untouched'
	@printf '  %-24s %s\n' 'web-watch' 'Start detached backend watchdog'
	@printf '  %-24s %s\n' 'web-watch-stop' 'Stop backend watchdog'
	@printf '  %-24s %s\n\n' 'web-watch-logs' 'Follow watchdog log'
	@printf 'Autostart targets (macOS launchd watchdog supervision; AUTOSTART_SCOPE=agent|daemon):\n'
	@printf '  %-24s %s\n' 'autostart-install' 'Install and load the LaunchAgent (default) or LaunchDaemon'
	@printf '  %-24s %s\n' 'autostart-status' 'Show LaunchAgent, watchdog, and backend status'
	@printf '  %-24s %s\n\n' 'autostart-uninstall' 'Unload and remove the LaunchAgent (backend keeps running)'
	@printf 'Install targets:\n'
	@printf '  %-24s %s\n' 'install-project-tools' 'Install sophia-cli and every skill shipped by this project'
	@printf '  %-24s %s\n' 'install-skill' 'Build/install sophia-cli and register the skill'
	@printf '  %-24s %s\n' 'install-skill-copy' 'Install skill files by copying instead of symlinking'
	@printf '  %-24s %s\n' 'install-skill-cli' 'Build and install sophia-cli to INSTALL_BIN_DIR'
	@printf '  %-24s %s\n\n' 'install-skill-list' 'List skills under SKILL_SOURCE without installing'
	@printf 'Cleanup targets:\n'
	@printf '  %-24s %s\n' 'clean' 'Remove bin/ and static/'

build-all:
	@echo "Building all applications..."
	go build ./...
	@echo "All applications built successfully!"

build: build-cli build-web build-frontend

test: frontend-test-ready
	@$(MAKE) --no-print-directory -j3 test-go test-web-run e2e-run

test-go:
	@echo "Running Go tests..."
	go test ./...

frontend-test-ready:
	@bash "$(FRONTEND_ENV_CHECK)" "$(CURDIR)/web"
	@bash "$(FRONTEND_DEPS)" "$(CURDIR)/web"

test-web: frontend-test-ready
	@$(MAKE) --no-print-directory test-web-run

test-web-run:
	@echo "Running web component tests..."
	@cd web && npm test

lint-web: frontend-test-ready
	@$(MAKE) --no-print-directory lint-web-run

lint-web-run:
	@echo "Running frontend lint..."
	@cd web && npm run lint

e2e: frontend-test-ready
	@$(MAKE) --no-print-directory e2e-run

e2e-run:
	@echo "Running web E2E tests..."
	@cd web && npm run test:e2e

build-cli:
	@mkdir -p bin
	go build -o "$(SOPHIA_CLI_BIN)" ./cmd/sophia-cli
	@ln -sfn sophia-cli bin/quartet-cli

# sophia-web is signed with a stable identity after every build (see
# scripts/codesign-darwin.sh): ad-hoc binaries get a new CDHash per build and
# macOS TCC then treats each rebuild as a new app, re-asking folder-permission
# prompts (Documents/Desktop/Downloads) even after the user allowed them.
build-web:
	@mkdir -p bin
	go build -ldflags "$(WEB_LDFLAGS)" -o bin/sophia-web $(BACKEND_PACKAGE)
	@bash "$(CURDIR)/scripts/codesign-darwin.sh" bin/sophia-web
	@ln -sfn sophia-web bin/quartet-web

# Build only the frontend SPA into static/ (no backend build, no restart). Safe
# to run from inside an AI Provider shell — it never touches the running backend.
# Syncs frontend deps first when node_modules is missing or package(-lock).json
# changed, then runs the vite production build (outputs to ../static per
# web/vite.config.ts).
build-frontend:
	@echo "🎨 Building frontend into static/ ..."; \
	bash "$(FRONTEND_ENV_CHECK)" "$(CURDIR)/web" || exit 1; \
	bash "$(FRONTEND_DEPS)" "$(CURDIR)/web" || exit 1; \
	cd web || exit 1; \
	npm run build || { echo "❌ Frontend build failed"; exit 1; }; \
	echo "✅ Frontend built into static/"

# Build a complete Web release without touching the binary or static assets
# currently served by the running process. The restart API creates a fresh,
# same-filesystem WEB_STAGE_DIR and promotes it only after this target and the
# candidate binary's startup check both succeed.
stage-web:
	@if [ -z "$(WEB_STAGE_DIR)" ]; then \
		echo "❌ WEB_STAGE_DIR is required"; \
		exit 1; \
	fi
	@mkdir -p "$(WEB_STAGE_DIR)/static"
	@echo "🎨 Building candidate frontend into $(WEB_STAGE_DIR)/static ..."; \
	bash "$(FRONTEND_ENV_CHECK)" "$(CURDIR)/web" || exit 1; \
	bash "$(FRONTEND_DEPS)" "$(CURDIR)/web" || exit 1; \
	cd web || exit 1; \
	VITE_BUILD_OUT_DIR="$(WEB_STAGE_DIR)/static" npm run build || { echo "❌ Candidate frontend build failed"; exit 1; }; \
	test -f "$(WEB_STAGE_DIR)/static/index.html" || { echo "❌ Candidate frontend is missing index.html"; exit 1; }; \
	echo "✅ Candidate frontend built successfully"
	@echo "📦 Building candidate backend..."; \
	go build -ldflags "$(WEB_LDFLAGS)" -o "$(WEB_STAGE_DIR)/sophia-web" $(BACKEND_PACKAGE) || exit 1; \
	test -x "$(WEB_STAGE_DIR)/sophia-web" || { echo "❌ Candidate backend is not executable"; exit 1; }; \
	bash "$(CURDIR)/scripts/codesign-darwin.sh" "$(WEB_STAGE_DIR)/sophia-web"; \
	ln -sfn sophia-web "$(WEB_STAGE_DIR)/quartet-web" || exit 1; \
	echo "✅ Candidate backend built successfully"

# Internal hand-off used only by backend/services/runtime after stage-web and the
# candidate startup check have completed. It never compiles source and rolls
# back to the running release if the promoted process cannot bind the port.
activate-web-stage:
	@if [ -z "$(WEB_STAGE_DIR)" ]; then \
		echo "❌ WEB_STAGE_DIR is required"; \
		exit 1; \
	fi
	@bash "$(CURDIR)/scripts/activate-web-release.sh" "$(CURDIR)" "$(WEB_STAGE_DIR)" "$(BACKEND_PORT)" "$(SUDO)" "$(BACKEND_PROTO)"

pod-install:
	@if ! command -v pod >/dev/null 2>&1; then \
		echo "❌ CocoaPods is required; install it before building the iOS app"; \
		exit 1; \
	fi
	cd ios && pod install

build-ios: pod-install
	@if ! command -v xcodebuild >/dev/null 2>&1; then \
		echo "❌ xcodebuild is required; run this target on macOS with Xcode installed"; \
		exit 1; \
	fi
	xcodebuild -workspace ios/Sophia.xcworkspace -scheme Sophia -configuration Debug -destination 'generic/platform=iOS' build

test-ios: pod-install
	@if ! command -v xcodebuild >/dev/null 2>&1; then \
		echo "❌ xcodebuild is required; run this target on macOS with Xcode installed"; \
		exit 1; \
	fi
	xcodebuild -workspace ios/Sophia.xcworkspace -scheme Sophia -configuration Debug -destination 'generic/platform=iOS Simulator' -derivedDataPath '$(IOS_DERIVED_DATA)' CODE_SIGNING_ALLOWED=NO build

e2e-ios: pod-install
	@if ! command -v xcodebuild >/dev/null 2>&1; then \
		echo "❌ xcodebuild is required; run this target on macOS with Xcode installed"; \
		exit 1; \
	fi
	xcodebuild -workspace ios/Sophia.xcworkspace -scheme Sophia -configuration Debug -destination '$(IOS_TEST_DESTINATION)' -derivedDataPath '$(IOS_DERIVED_DATA)' CODE_SIGNING_ALLOWED=NO test

run-cli:
	go run ./cmd/sophia-cli

run-backend:
	go run $(BACKEND_PACKAGE)

run-frontend:
	@bash "$(FRONTEND_ENV_CHECK)" "$(CURDIR)/web"
	@bash "$(FRONTEND_DEPS)" "$(CURDIR)/web"
	# With certs present the dev server binds :443, which needs sudo. Run it with
	# VITE_CACHE_DIR pointing outside node_modules so the root-owned vite dep cache
	# never lands in web/node_modules (a root-owned cache makes the next plain-user
	# `npm ci` in build-frontend fail with EACCES on rmdir).
	@certs_sudo=0; \
	if [ "$(DEFAULT_BACKEND_PORT)" = "443" ] && [ "$$(id -u)" != "0" ]; then \
		certs_sudo=1; \
	fi; \
	if [ "$$certs_sudo" = "1" ]; then \
		cd web && sudo env LOCAL_MEMORY="$$LOCAL_MEMORY" SOPHIA_CERTS_DIR="$$SOPHIA_CERTS_DIR" \
			SOPHIA_ENABLE_HTTPS="$$SOPHIA_ENABLE_HTTPS" \
			VITE_CACHE_DIR="/tmp/quartet-vite-dev-cache-$$(id -un)" npm run dev; \
	else \
		cd web && npm run dev; \
	fi

web:
	@if [ -z "$$LOCAL_MEMORY" ]; then \
		echo "❌ LOCAL_MEMORY environment variable is not set. Please set it first."; \
		echo "   Example: export LOCAL_MEMORY=/path/to/local_memory"; \
		exit 1; \
	fi; \
	echo "✅ LOCAL_MEMORY configured: $$LOCAL_MEMORY (layout is validated by sophia-web at startup)"
	@$(MAKE) build-frontend
	@$(MAKE) build-web
	@bash "$(CURDIR)/scripts/web-serve.sh" "$(CURDIR)" "$(BACKEND_PORT)" "$(SUDO)" "$(BACKEND_PROTO)"

web-logs:
	@tail -f $(BACKEND_LOG)

web-watch:
	@if [ -z "$$LOCAL_MEMORY" ]; then \
		echo "❌ LOCAL_MEMORY environment variable is not set. Please set it first."; \
		exit 1; \
	fi; \
	if [ -f "$(WATCHDOG_PID)" ] && kill -0 "$$(cat $(WATCHDOG_PID) 2>/dev/null)" 2>/dev/null; then \
		echo "ℹ️  Watchdog already running (pid: $$(cat $(WATCHDOG_PID)))"; \
		exit 0; \
	fi; \
	chmod +x "$(WATCHDOG)" 2>/dev/null || true; \
	: > $(WATCHDOG_LOG); \
	echo "🐶 Starting backend watchdog (detached)..."; \
	if command -v setsid >/dev/null 2>&1; then \
		( setsid "$(WATCHDOG)" "$(CURDIR)" "$(BACKEND_PORT)" </dev/null >>$(WATCHDOG_LOG) 2>&1 & ); \
	elif command -v perl >/dev/null 2>&1; then \
		( perl -e 'use POSIX qw(setsid); setsid(); exec @ARGV or die "exec: $$!"' "$(WATCHDOG)" "$(CURDIR)" "$(BACKEND_PORT)" </dev/null >>$(WATCHDOG_LOG) 2>&1 & ); \
	else \
		( "$(WATCHDOG)" "$(CURDIR)" "$(BACKEND_PORT)" </dev/null >>$(WATCHDOG_LOG) 2>&1 & ); \
	fi; \
	sleep 1; \
	if [ -f "$(WATCHDOG_PID)" ] && kill -0 "$$(cat $(WATCHDOG_PID) 2>/dev/null)" 2>/dev/null; then \
		echo "✅ Watchdog running (pid: $$(cat $(WATCHDOG_PID)), log: $(WATCHDOG_LOG))"; \
	else \
		echo "⚠️  Watchdog did not report a pid yet; check $(WATCHDOG_LOG)"; \
	fi

web-watch-stop:
	@if [ -f "$(WATCHDOG_PID)" ]; then \
		_wpid=$$(cat $(WATCHDOG_PID) 2>/dev/null); \
		if [ -n "$$_wpid" ] && kill -0 "$$_wpid" 2>/dev/null; then \
			echo "🛑 Stopping watchdog (pid: $$_wpid)... services left running"; \
			kill "$$_wpid" 2>/dev/null || true; \
			for _i in 1 2 3 4 5; do \
				kill -0 "$$_wpid" 2>/dev/null || break; \
				sleep 1; \
			done; \
			if kill -0 "$$_wpid" 2>/dev/null; then \
				echo "⚠️  Watchdog still alive after SIGTERM; sending SIGKILL"; \
				kill -9 "$$_wpid" 2>/dev/null || true; \
				sleep 1; \
			fi; \
			if kill -0 "$$_wpid" 2>/dev/null; then \
				echo "❌ Failed to stop watchdog (pid: $$_wpid)"; \
			else \
				echo "✅ Watchdog stopped"; \
			fi; \
		else \
			echo "ℹ️  Watchdog not running (stale pidfile)"; \
		fi; \
		rm -f "$(WATCHDOG_PID)"; \
	else \
		echo "ℹ️  No watchdog pidfile; nothing to stop"; \
	fi

web-watch-logs:
	@tail -f $(WATCHDOG_LOG)

# LaunchAgent supervision of watchdog.sh: starts the watchdog at login and
# relaunches it after a crash (KeepAlive.SuccessfulExit=false). A SIGTERM stop
# (`make web-stop` / `web-watch-stop`) exits 0, so launchd leaves it stopped.
autostart-install:
	@bash "$(AUTOSTART_SH)" install "$(CURDIR)" "$(AUTOSTART_SCOPE)"

autostart-uninstall:
	@bash "$(AUTOSTART_SH)" uninstall "$(CURDIR)" "$(AUTOSTART_SCOPE)"

autostart-status:
	@bash "$(AUTOSTART_SH)" status "$(CURDIR)" "$(AUTOSTART_SCOPE)"

web-stop:
	@$(MAKE) --no-print-directory web-watch-stop
	@$(MAKE) --no-print-directory backend-stop

backend-stop:
	@echo "🛑 Stopping backend only (watchdog untouched)..."
	@backend_pid=$$($(SUDO) lsof -a -c '/^$(WEB_PROCESS)$$/' -tiTCP:$(BACKEND_PORT) -sTCP:LISTEN 2>/dev/null); \
	backend_orphans=""; \
	for _p in $$(pgrep -x '$(WEB_PROCESS)' 2>/dev/null); do \
		if [ "$$_p" != "$$backend_pid" ]; then \
			backend_orphans="$$backend_orphans $$_p"; \
		fi; \
	done; \
	if [ -n "$$backend_pid" ]; then \
		echo "Stopping backend (pid: $$backend_pid, port: $(BACKEND_PORT))..."; \
		$(SUDO) kill "$$backend_pid" 2>/dev/null || true; \
	else \
		echo "ℹ️  No backend running on port $(BACKEND_PORT)"; \
	fi; \
	if [ -n "$$backend_orphans" ]; then \
		echo "🧹 Killing orphan sophia-web processes:$$backend_orphans"; \
		for _p in $$backend_orphans; do \
		$(SUDO) kill "$$_p" 2>/dev/null || true; \
		done; \
	fi; \
	for _i in 1 2 3 4 5 6 7 8 9 10; do \
		$(SUDO) lsof -a -c '/^$(WEB_PROCESS)$$/' -tiTCP:$(BACKEND_PORT) -sTCP:LISTEN >/dev/null 2>&1 || break; \
		sleep 1; \
	done; \
	if $(SUDO) lsof -a -c '/^$(WEB_PROCESS)$$/' -tiTCP:$(BACKEND_PORT) -sTCP:LISTEN >/dev/null 2>&1; then \
		echo "⚠️  Backend still bound to port $(BACKEND_PORT) after SIGTERM; sending SIGKILL"; \
		[ -n "$$backend_pid" ] && $(SUDO) kill -9 "$$backend_pid" 2>/dev/null || true; \
		sleep 1; \
	fi; \
	if $(SUDO) lsof -a -c '/^$(WEB_PROCESS)$$/' -tiTCP:$(BACKEND_PORT) -sTCP:LISTEN >/dev/null 2>&1; then \
		echo "❌ Backend port $(BACKEND_PORT) is still in use"; \
		exit 1; \
	fi; \
	echo "✅ Backend stopped"

web-status:
	@echo "📊 Web service status:"
	@backend_pid=$$($(SUDO) lsof -a -c '/^$(WEB_PROCESS)$$/' -tiTCP:$(BACKEND_PORT) -sTCP:LISTEN 2>/dev/null); \
	backend_orphans=""; \
	for _p in $$(pgrep -x '$(WEB_PROCESS)' 2>/dev/null); do \
		if [ "$$_p" != "$$backend_pid" ]; then backend_orphans="$$backend_orphans $$_p"; fi; \
	done; \
	if [ -n "$$backend_pid" ]; then \
		echo "  Backend:  ✅ Running (pid: $$backend_pid, $(BACKEND_PROTO)://0.0.0.0:$(BACKEND_PORT))"; \
	else \
		echo "  Backend:  ❌ Not running"; \
	fi; \
	if [ -n "$$backend_orphans" ]; then \
		echo "  ⚠️  Orphan sophia-web processes (not bound to :$(BACKEND_PORT)):$$backend_orphans"; \
		echo "     Run 'make web-stop' to clean them up."; \
	fi; \
	if [ -f "$(WATCHDOG_PID)" ] && kill -0 "$$(cat $(WATCHDOG_PID) 2>/dev/null)" 2>/dev/null; then \
		echo "  Watchdog: ✅ Running (pid: $$(cat $(WATCHDOG_PID)), log: $(WATCHDOG_LOG))"; \
	else \
		echo "  Watchdog: ❌ Not running (start with 'make web-watch')"; \
	fi

clean:
	rm -rf "$(CURDIR)/bin" "$(CURDIR)/static"

# install-skill installs the sophia-workflow skill: first build+install its CLI
# onto PATH, then register the skill directory with the `skills` CLI. Override
# SKILL_AI_PROVIDERS / INSTALL_BIN_DIR / SKILLS_CLI / SKILL_SOURCE as needed.
install-skill: install-skill-cli
	@$(MAKE) --no-print-directory install-skill-run

# install-project-tools is the one-click setup used by the Web skill settings
# page. It builds/installs sophia-cli, installs every skill currently shipped
# under SKILL_SOURCE for every supported AI Provider, then verifies the known Sophia
# skills are visible in the global skill list.
install-project-tools: install-skill-cli
	@printf '==> Installing all Sophia project skills\n'
	@log="$$(mktemp "$${TMPDIR:-/tmp}/quartet-project-skills-add.XXXXXX")"; \
	if $(SKILLS_CLI) add "$(SKILL_SOURCE)" -g --all --full-depth >"$$log" 2>&1; then \
		cat "$$log"; \
		rm -f "$$log"; \
	else \
		status=$$?; \
		printf 'error: project skills install failed; full log follows:\n' >&2; \
		sed 's/^/  /' "$$log" >&2; \
		rm -f "$$log"; \
		exit "$$status"; \
	fi
	@$(SKILLS_CLI) ls -g --json | python3 -c "import json, sys; expected = set(sys.argv[1:]); items = json.load(sys.stdin); installed = {item.get('name') for item in items}; missing = sorted(expected - installed); sys.exit('error: missing installed project skills: {}'.format(', '.join(missing))) if missing else None; print('[ok] Project skills installed: {}'.format(', '.join(sorted(expected))))" $(PROJECT_SKILL_NAMES)

# install-skill-copy installs the skill files by copying them (--copy) instead
# of symlinking, after installing the CLI.
install-skill-copy: install-skill-cli
	@$(MAKE) --no-print-directory install-skill-run SKILL_COPY_FLAG=--copy

# install-skill-cli builds the sophia-cli binary and installs it to
# INSTALL_BIN_DIR so the skill's SKILL.md (requires.bins: sophia-cli) can
# resolve it on PATH. Warns if INSTALL_BIN_DIR is not the PATH entry that wins.
install-skill-cli: build-cli
	@echo "==> Installing CLI to $(INSTALL_BIN_DIR)"
	@mkdir -p "$(INSTALL_BIN_DIR)"
	@install -m 0755 "$(SOPHIA_CLI_BIN)" "$(INSTALL_BIN_DIR)/sophia-cli"
	@ln -sfn sophia-cli "$(INSTALL_BIN_DIR)/quartet-cli"
	@installed="$$(cd "$(INSTALL_BIN_DIR)" && pwd)/sophia-cli"; \
	found="$$(command -v sophia-cli 2>/dev/null || true)"; \
	"$$installed" --help >/dev/null 2>&1 || true; \
	printf '[ok] CLI installed: %s\n' "$$installed"; \
	if test "$$found" = "$$installed"; then \
		printf '  PATH resolves to installed CLI\n'; \
	else \
		printf 'warning: %s is installed but not the sophia-cli found on PATH; add %s to PATH before using the skill\n' "$$installed" "$$(cd "$(INSTALL_BIN_DIR)" && pwd)" >&2; \
	fi

# install-skill-run registers the skill directory with the `skills` CLI for each
# AI Provider in SKILL_AI_PROVIDERS. On failure the full skills-add log is printed; on
# success it verifies the skill is listed by `skills ls -g`.
install-skill-run:
	@printf '==> Installing skill %s for AI Providers: %s\n' "$(SKILL_NAME)" "$(SKILL_AI_PROVIDERS)"
	@log="$$(mktemp "$${TMPDIR:-/tmp}/quartet-skills-add.XXXXXX")"; \
	if $(SKILLS_CLI) add "$(SKILL_SOURCE)" -g --skill "$(INSTALL_SKILL_NAME)" $(SKILL_AI_PROVIDER_FLAGS) -y --full-depth $(SKILL_COPY_FLAG) >"$$log" 2>&1; then \
		rm -f "$$log"; \
	else \
		status=$$?; \
		printf 'error: skills add failed; full log follows:\n' >&2; \
		sed 's/^/  /' "$$log" >&2; \
		rm -f "$$log"; \
		exit "$$status"; \
	fi
	@$(SKILLS_CLI) ls -g --json | python3 -c "import json, sys; name = sys.argv[1]; items = json.load(sys.stdin); matches = [item for item in items if item.get('name') == name]; \
sys.exit('error: {} is not listed by skills ls -g'.format(name)) if not matches else None; \
item = matches[0]; print('[ok] Skill installed: {}'.format(item.get('path', '(unknown)'))); aiProviders = ', '.join(item.get('aiProviders') or []); print('  AI Providers: {}'.format(aiProviders or '(none)'))" "$(INSTALL_SKILL_NAME)"

# install-skill-list lists the skills discoverable under SKILL_SOURCE without
# installing anything (useful to confirm the skill is detected).
install-skill-list:
	$(SKILLS_CLI) add "$(SKILL_SOURCE)" --list --full-depth
