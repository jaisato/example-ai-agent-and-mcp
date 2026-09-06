#!/usr/bin/env bash
# End-to-end smoke test: boot the agent, fire a couple of A2A requests, tear down.
set -euo pipefail

cd "$(dirname "$0")/.."

if [[ -z "${ANTHROPIC_API_KEY:-}" && ! -f .env ]]; then
  echo "Missing ANTHROPIC_API_KEY (and no .env file). Copy .env.example first." >&2
  exit 1
fi

# The agent reads A2A_PORT from the environment or from .env; so do we.
PORT="${A2A_PORT:-}"
if [[ -z "$PORT" && -f .env ]]; then
  PORT=$(sed -n 's/^A2A_PORT=\([0-9]\{1,\}\).*/\1/p' .env | tail -n 1)
fi
PORT="${PORT:-4000}"
BASE_URL="http://localhost:${PORT}"
export A2A_AGENT_URL="$BASE_URL"

LOG=$(mktemp)
AGENT_PID=""
cleanup() {
  if [[ -n "$AGENT_PID" ]]; then
    echo "› stopping agent"
    kill "$AGENT_PID" 2>/dev/null || true
    wait "$AGENT_PID" 2>/dev/null || true
  fi
  rm -f "$LOG"
}
trap cleanup EXIT

echo "› starting agent on $BASE_URL (logs: $LOG)"
# Run the agent process directly rather than through `npm run`: killing the npm
# wrapper does not reliably reach the node process underneath, which left the
# agent (and its MCP child) running - and the port taken - after the demo ended.
node --import tsx src/agent/index.ts >"$LOG" 2>&1 &
AGENT_PID=$!

echo -n "› waiting for agent"
ready=0
for _ in $(seq 1 60); do
  # Fail fast if the agent died (missing key, port in use, MCP child failure)
  # instead of polling a port nobody will ever open.
  if ! kill -0 "$AGENT_PID" 2>/dev/null; then
    echo
    echo "agent exited before becoming ready; its log follows:" >&2
    cat "$LOG" >&2
    AGENT_PID=""
    exit 1
  fi
  # --max-time: if the port is held by something that accepts connections but
  # never answers HTTP, an unbounded curl would sit here for as long as it lives.
  if curl -fsS --max-time 2 "$BASE_URL/readyz" >/dev/null 2>&1; then
    ready=1
    echo " ready"
    break
  fi
  echo -n "."
  sleep 0.5
done
if [[ "$ready" -ne 1 ]]; then
  echo
  echo "agent did not become ready within 30s; last log lines:" >&2
  tail -n 50 "$LOG" >&2
  exit 1
fi

echo
echo "=== Agent Card ==="
curl -fsS --max-time 10 "$BASE_URL/.well-known/agent.json" | head -c 600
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

echo
echo "=== Q4 (streamed): 'Summarise every note.' ==="
# Same work as above over message/stream: the answer prints as it is produced.
npm run -s client -- --stream "Summarise every note in the knowledge base in one sentence."
