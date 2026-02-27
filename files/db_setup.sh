#!/usr/bin/env bash
# ═══════════════════════════════════════════════════════════════════════════════
# EchoSafe — Database Bootstrap (run once, as postgres superuser)
# Creates the DB user, database, and enables PostGIS from scratch.
#
# Usage:
#   sudo -u postgres bash db_setup.sh
#   — or —
#   bash db_setup.sh   (if your local postgres user doesn't need sudo)
# ═══════════════════════════════════════════════════════════════════════════════

set -euo pipefail

RED='\033[0;31m'
GREEN='\033[0;32m'
CYAN='\033[0;36m'
RESET='\033[0m'
ok() { echo -e "${GREEN}[✓]${RESET} $*"; }
log() { echo -e "${CYAN}[db]${RESET} $*"; }
fail() {
  echo -e "${RED}[✗]${RESET} $*"
  exit 1
}

# ── Config (must match your .env) ─────────────────────────────────────────────
DB_USER="echosafe_user"
DB_PASS="echosafe_pass"
DB_NAME="echosafe"

# ── 1. Create role if it doesn't exist ────────────────────────────────────────
log "Creating role '$DB_USER'..."
psql -U postgres -tc "SELECT 1 FROM pg_roles WHERE rolname='$DB_USER'" |
  grep -q 1 && ok "Role already exists" || {
  psql -U postgres -c "CREATE ROLE $DB_USER WITH LOGIN PASSWORD '$DB_PASS';"
  ok "Role '$DB_USER' created"
}

# ── 2. Create database if it doesn't exist ────────────────────────────────────
log "Creating database '$DB_NAME'..."
psql -U postgres -tc "SELECT 1 FROM pg_database WHERE datname='$DB_NAME'" |
  grep -q 1 && ok "Database already exists" || {
  psql -U postgres -c "CREATE DATABASE $DB_NAME OWNER $DB_USER;"
  ok "Database '$DB_NAME' created"
}

# ── 3. Grant privileges ────────────────────────────────────────────────────────
log "Granting privileges..."
psql -U postgres -d "$DB_NAME" -c "GRANT ALL PRIVILEGES ON DATABASE $DB_NAME TO $DB_USER;"
psql -U postgres -d "$DB_NAME" -c "GRANT ALL ON SCHEMA public TO $DB_USER;"
ok "Privileges granted"

# ── 4. Enable PostGIS ─────────────────────────────────────────────────────────
log "Enabling PostGIS extension..."
psql -U postgres -d "$DB_NAME" -c "CREATE EXTENSION IF NOT EXISTS postgis;"
ok "PostGIS enabled"

# ── 5. Verify ─────────────────────────────────────────────────────────────────
echo ""
log "Verification:"
psql -U postgres -d "$DB_NAME" -c "SELECT PostGIS_Version();" | grep -v "^$"
echo ""
ok "Database '$DB_NAME' is ready."
echo -e "${CYAN}Connection string:${RESET} postgresql://$DB_USER:$DB_PASS@localhost:5432/$DB_NAME"
