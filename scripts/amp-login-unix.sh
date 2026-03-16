#!/bin/bash
# amp-turbo-proxy — Login Script (Mac/Linux)
# Configures Amp CLI to use amp-turbo-proxy

PROXY_PORT="${1:-8080}"
PROXY_URL="http://localhost:$PROXY_PORT"

echo ""
echo "=== amp-turbo-proxy — Amp CLI Login ==="
echo ""

# 1. Check proxy
echo "[1/4] Checking proxy status..."
HEALTH=$(curl -s -o /dev/null -w "%{http_code}" "$PROXY_URL/healthz" 2>/dev/null)
if [ "$HEALTH" != "200" ]; then
    echo "  ERROR: Proxy not running at $PROXY_URL"
    echo "  Start it first: npm start"
    exit 1
fi
echo "  Proxy is running ✓"

# 2. Configure session
echo "[2/4] Creating auth session..."
SESSION=$(curl -s -X POST "$PROXY_URL/api/amp-cli/configure" -H "Content-Type: application/json" -d '{}')
SESSION_ID=$(echo "$SESSION" | grep -o '"sessionId":"[^"]*"' | cut -d'"' -f4)
echo "  Session: $SESSION_ID"

# 3. Get API key
echo "[3/4] Enter your Ramclouds API key:"
read -r -p "  API Key: " API_KEY

if [ -z "$API_KEY" ]; then
    echo "  ERROR: API key cannot be empty"
    exit 1
fi

# 4. Submit and configure
echo "[4/4] Configuring Amp CLI..."
RESULT=$(curl -s -X POST "$PROXY_URL/api/amp-cli/submit-code" \
    -H "Content-Type: application/json" \
    -d "{\"sessionId\":\"$SESSION_ID\",\"apiKey\":\"$API_KEY\"}")

STATUS=$(echo "$RESULT" | grep -o '"status":"[^"]*"' | cut -d'"' -f4)

if [ "$STATUS" = "authenticated" ]; then
    echo ""
    echo "=== SUCCESS ==="
    echo "  Amp CLI configured to use proxy at: $PROXY_URL"
    echo ""
    echo "  You can now use Amp CLI normally."
    echo "  The proxy will handle model routing and SSE resilience."
    echo ""
else
    echo "  ERROR: Failed to configure"
    echo "  $RESULT"
    exit 1
fi
