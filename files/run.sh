#!/usr/bin/env bash
# ═══════════════════════════════════════════════════════════════════════════════
# EchoSafe — Hotspot System Bootstrap & Run Script
# ═══════════════════════════════════════════════════════════════════════════════
# Usage:
#   chmod +x run.sh
#   ./run.sh            # full setup + start server
#   ./run.sh --migrate  # run migrations only (no server start)
#   ./run.sh --start    # skip migrations, just start server
#   ./run.sh --test     # run tests only
# ═══════════════════════════════════════════════════════════════════════════════

set -euo pipefail

# ── Colours ───────────────────────────────────────────────────────────────────
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
BOLD='\033[1m'
RESET='\033[0m'

log() { echo -e "${CYAN}[echosafe]${RESET} $*"; }
ok() { echo -e "${GREEN}[✓]${RESET} $*"; }
warn() { echo -e "${YELLOW}[!]${RESET} $*"; }
fail() {
  echo -e "${RED}[✗]${RESET} $*"
  exit 1
}
header() { echo -e "\n${BOLD}${CYAN}══ $* ══${RESET}\n"; }

# ── Parse args ────────────────────────────────────────────────────────────────
MODE="full"
if [[ "${1:-}" == "--migrate" ]]; then
  MODE="migrate"
elif [[ "${1:-}" == "--start" ]]; then
  MODE="start"
elif [[ "${1:-}" == "--test" ]]; then
  MODE="test"
fi

# ── Resolve project root (directory this script lives in) ────────────────────
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# ── Load .env ─────────────────────────────────────────────────────────────────
if [[ -f ".env" ]]; then
  set -o allexport
  # shellcheck disable=SC1091
  source .env
  set +o allexport
  ok "Loaded .env"
else
  fail ".env file not found in $SCRIPT_DIR — create one before running."
fi

# ── Validate required env vars ────────────────────────────────────────────────
header "Checking environment"

REQUIRED_VARS=(DATABASE_URL JWT_SECRET)
for var in "${REQUIRED_VARS[@]}"; do
  if [[ -z "${!var:-}" ]]; then
    fail "Required env var '$var' is not set in .env"
  fi
  ok "$var is set"
done

# ── Check required binaries ───────────────────────────────────────────────────
header "Checking dependencies"

for bin in node npm psql npx; do
  if command -v "$bin" &>/dev/null; then
    ok "$bin → $(command -v "$bin")"
  else
    fail "$bin not found. Install it and try again."
  fi
done

NODE_VERSION=$(node -e "process.stdout.write(process.versions.node)")
MAJOR=$(echo "$NODE_VERSION" | cut -d. -f1)
if [[ "$MAJOR" -lt 18 ]]; then
  fail "Node.js 18+ required (found $NODE_VERSION)"
fi
ok "Node.js $NODE_VERSION"

# ── Install npm dependencies ──────────────────────────────────────────────────
if [[ "$MODE" != "start" ]]; then
  header "Installing npm dependencies"
  npm install
  ok "npm install complete"
fi

# ── Database helpers ──────────────────────────────────────────────────────────

# Extract psql connection flags from DATABASE_URL
# Supports: postgresql://user:pass@host:port/dbname
_psql() {
  psql "$DATABASE_URL" "$@"
}

# ── Step 1: Check DB connection ───────────────────────────────────────────────
if [[ "$MODE" != "start" && "$MODE" != "test" ]]; then
  header "Checking database connection"

  if _psql -c "SELECT 1" &>/dev/null; then
    ok "Database is reachable"
  else
    fail "Cannot connect to database. Check DATABASE_URL in .env"
  fi

  # ── Step 2: Enable PostGIS ───────────────────────────────────────────────────
  header "Enabling PostGIS"

  if _psql -c "SELECT PostGIS_Version();" &>/dev/null 2>&1; then
    ok "PostGIS already enabled"
  else
    log "Installing PostGIS extension..."
    _psql -c "CREATE EXTENSION IF NOT EXISTS postgis;" ||
      fail "Failed to enable PostGIS. Make sure your Postgres install has postgis available."
    ok "PostGIS enabled"
  fi

  # ── Step 3: Run Prisma migrations ────────────────────────────────────────────
  header "Running Prisma migrations"

  npx prisma migrate deploy ||
    fail "prisma migrate deploy failed"
  ok "Prisma migrations applied"

  # ── Step 4: Run PostGIS SQL migration ────────────────────────────────────────
  header "Applying PostGIS spatial setup"

  SQL_FILE="prisma/000_postgis_hotspots_setup.sql"

  if [[ ! -f "$SQL_FILE" ]]; then
    warn "PostGIS migration file not found at $SQL_FILE — skipping"
  else
    # Idempotent: safe to run multiple times (uses CREATE IF NOT EXISTS etc.)
    _psql -f "$SQL_FILE" ||
      fail "PostGIS migration failed. Check $SQL_FILE"
    ok "PostGIS spatial indexes and triggers applied"
  fi

  # ── Step 5: Generate Prisma client ───────────────────────────────────────────
  header "Generating Prisma client"
  npx prisma generate ||
    fail "prisma generate failed"
  ok "Prisma client generated"
fi

# ── Tests (optional step) ─────────────────────────────────────────────────────
if [[ "$MODE" == "test" || "$MODE" == "full" ]]; then
  header "Running tests"

  TEST_FILE="src/services/riskScoring.test.js"

  if [[ -f "$TEST_FILE" ]]; then
    if node --test "$TEST_FILE"; then
      ok "All tests passed"
    else
      fail "Tests failed — fix before deploying"
    fi
  else
    warn "Test file not found at $TEST_FILE — skipping"
  fi

  [[ "$MODE" == "test" ]] && exit 0
fi

[[ "$MODE" == "migrate" ]] && {
  ok "Migration-only mode complete."
  exit 0
}

# ── Step 6: Start the server ──────────────────────────────────────────────────
header "Starting EchoSafe server"

# Determine start command from package.json
if node -e "require('./package.json').scripts.start" &>/dev/null 2>&1; then
  START_CMD="npm start"
elif node -e "require('./package.json').scripts.dev" &>/dev/null 2>&1; then
  START_CMD="npm run dev"
  warn "No 'start' script found — falling back to 'npm run dev'"
else
  # Fallback: look for common entry points
  for entry in src/server.js server.js src/app.js app.js src/index.js index.js; do
    if [[ -f "$entry" ]]; then
      START_CMD="node $entry"
      warn "No npm start script found — falling back to: $START_CMD"
      break
    fi
  done
  [[ -z "${START_CMD:-}" ]] && fail "Could not determine server entry point. Add a 'start' script to package.json"
fi

log "Start command: ${BOLD}$START_CMD${RESET}"
log "Environment:   ${BOLD}${NODE_ENV:-development}${RESET}"
echo ""

# Graceful shutdown message
trap 'echo -e "\n${YELLOW}[!]${RESET} Shutting down EchoSafe..."; exit 0' INT TERM

exec $START_CMD
