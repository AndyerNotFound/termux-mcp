#!/bin/bash
set -euo pipefail
# Delegate framing, authentication and cleanup to the same SDK client as the CLI.
# MCP_URL defaults to the production server, not the legacy debug port.
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
exec node "$SCRIPT_DIR/scripts/smoke.js"
