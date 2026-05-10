#!/usr/bin/env bash
# End-to-end smoke test: boot the agent, fire a couple of A2A requests, tear down.
set -euo pipefail

cd "$(dirname "$0")/.."

if [[ -z "${ANTHROPIC_API_KEY:-}" && ! -f .env ]]; then
  echo "Missing ANTHROPIC_API_KEY (and no .env file). Copy .env.example first." >&2
  exit 1
fi

LOG=$(mktemp)
echo "› starting agent (logs: $LOG)"
npm run -s agent >"$LOG" 2>&1 &
AGENT_PID=$!
trap 'echo "› stopping agent"; kill "$AGENT_PID" 2>/dev/null || true; wait "$AGENT_PID" 2>/dev/null || true' EXIT

echo -n "› waiting for agent"
for _ in $(seq 1 30); do
  if curl -fsS http://localhost:4000/.well-known/agent.json >/dev/null 2>&1; then
    echo " ready"
    break
  fi
  echo -n "."
  sleep 0.5
done

echo
echo "=== Agent Card ==="
curl -fsS http://localhost:4000/.well-known/agent.json | head -c 600
echo
echo
echo "=== Q1: 'What is the A2A protocol?' ==="
npm run -s client -- "What is the A2A protocol?"

echo
echo "=== Q2: 'Save a note titled \"Demo\" with body \"It works!\".' ==="
npm run -s client -- 'Save a note titled "Demo" with body "It works!" and tags ["demo"].'

echo
echo "=== Q3: 'List all notes' ==="
npm run -s client -- "List all notes in the knowledge base."
