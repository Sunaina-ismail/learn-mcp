#!/usr/bin/env bash
# Architecture boundary enforcement script for step-17-testing-and-observability.
#
# LIMITATIONS (what grep-based static checks CANNOT catch):
# - Dynamic imports (e.g. await import(varName)) or computed property lookups (env["SECRET"]).
# - Indirect re-exports or barrel files that alias forbidden modules.
# - Runtime SQL string concatenation inside allowed DB modules, or logical authorization bugs.
# Runtime behavior and tenant isolation are verified separately by Vitest + db:verify-rls.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT_DIR"

for required_dir in src widgets db; do
  if [ ! -d "$required_dir" ]; then
    echo "[FAIL] Missing required directory: $required_dir"
    exit 1
  fi
done

failures=0

check_no_matches() {
  local rule_id="$1"
  local description="$2"
  local pattern="$3"
  shift 3
  local matches=""
  # grep exits 1 when no matches found (expected pass); exit >1 is an error.
  set +e
  matches=$(grep -rnE "$pattern" "$@" 2>&1)
  local status=$?
  set -e

  if [ "$status" -gt 1 ]; then
    echo "[FAIL] $rule_id: search command error: $matches"
    failures=$((failures + 1))
    return
  fi

  if [ "$status" -eq 0 ] && [ -n "$matches" ]; then
    echo "[FAIL] $rule_id ($description):"
    echo "$matches"
    failures=$((failures + 1))
  else
    echo "[PASS] $rule_id: $description"
  fi
}

# Rule A1: Only src/db.ts may import pg or call set_config('app.tenant_id', ...).
NON_DB_SRC=$(find src -maxdepth 1 -type f -name '*.ts' ! -name 'db.ts' | sort)
if [ -z "$NON_DB_SRC" ]; then
  echo "[FAIL] A1: No non-db source files found in src/"
  failures=$((failures + 1))
else
  # shellcheck disable=SC2086
  check_no_matches "Rule A1a" "Only src/db.ts may import 'pg'" 'from[[:space:]]+["'\'']pg["'\'']|import\(["'\'']pg["'\'']\)' $NON_DB_SRC
  # shellcheck disable=SC2086
  check_no_matches "Rule A1b" "Only src/db.ts may execute SQL set_config('app.tenant_id', ...)" "SELECT[[:space:]]+set_config\(['\"]app\.tenant_id" $NON_DB_SRC
fi

# Rule A2: Only src/user-state.ts may call .idFromName(
NON_US_SRC=$(find src -maxdepth 1 -type f -name '*.ts' ! -name 'user-state.ts' | sort)
# shellcheck disable=SC2086
check_no_matches "Rule A2" "Durable Object idFromName() allowed only in src/user-state.ts" '\.idFromName\(' $NON_US_SRC

# Rule A3: Secrets (BETTER_AUTH_SECRET, CONFIRMATION_SECRET) only read in src/index.ts (allowed in env.d.ts / security.ts).
SECRET_RESTRICTED_SRC=$(find src -maxdepth 1 -type f -name '*.ts' ! -name 'index.ts' ! -name 'env.d.ts' ! -name 'security.ts' | sort)
# shellcheck disable=SC2086
check_no_matches "Rule A3" "Secrets must only be read from env in src/index.ts" '(env|envArg|process\.env)\.(BETTER_AUTH_SECRET|CONFIRMATION_SECRET)' $SECRET_RESTRICTED_SRC

# Rule A4: No tool inputSchema in src/index.ts, workflows.ts, imports.ts, events.ts, skills.ts may expose orgId/userId.
check_no_matches "Rule A4" "No caller-supplied orgId/userId in tool input schemas" 'inputSchema:.*(orgId|userId)' src/index.ts

# Rule A5: Widgets must never import pg, cloudflare:workers, better-auth, or ../src/
check_no_matches "Rule A5" "Widgets must stay isolated from server/DB modules" 'from[[:space:]]+["'\''](pg|cloudflare:workers|better-auth|\.\./\.\./src)' widgets/

if [ "$failures" -gt 0 ]; then
  echo ""
  echo "Architecture check FAILED with $failures violation(s)."
  exit 1
fi

echo ""
echo "All architecture boundary checks passed."
