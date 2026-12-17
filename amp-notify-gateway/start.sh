#!/usr/bin/env bash
# Start AMP Notify Gateway
# To use a custom env file, create a wrapper script that sources it before this one.
# Example: source .env.mydeployment && exec node --max-old-space-size=128 --import tsx src/server.ts
set -euo pipefail

cd "$(dirname "$0")"

# Load environment from .env (if present)
if [ -f .env ]; then
  set -a
  source .env
  set +a
fi

echo "Starting AMP Notify Gateway..."
exec node --max-old-space-size=128 --import tsx src/server.ts
