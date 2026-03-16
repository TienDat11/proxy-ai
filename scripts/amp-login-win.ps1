# amp-turbo-proxy — Windows Login Script
# Configures Amp CLI to point to the local proxy at http://localhost:PORT
#
# USAGE:
#   npm run amp-login:win
#   powershell -ExecutionPolicy Bypass -File scripts/amp-login-win.ps1
#   powershell -ExecutionPolicy Bypass -File scripts/amp-login-win.ps1 -ProxyPort 8080
#
# WHAT THIS DOES:
#   Writes %APPDATA%\ampcode\settings.json → { provider: { url, type } }
#   Writes %APPDATA%\ampcode\secrets.json  → { apiKey }

param(
    [string]$ProxyPort = "8080"
)

$proxyUrl = "http://localhost:$ProxyPort"

Write-Host ""
Write-Host "===================================================" -ForegroundColor Cyan
Write-Host "   amp-turbo-proxy -- Amp CLI Setup (Windows)"       -ForegroundColor Cyan
Write-Host "===================================================" -ForegroundColor Cyan
Write-Host ""

# Step 1: Check proxy is running
Write-Host "[1/4] Checking proxy at $proxyUrl ..." -ForegroundColor Yellow
try {
    $health = Invoke-RestMethod -Uri "$proxyUrl/healthz" -Method Get -TimeoutSec 5 -ErrorAction Stop
    Write-Host "  OK  Proxy running v$($health.version)" -ForegroundColor Green
} catch {
    Write-Host "  ERR Proxy not running at $proxyUrl" -ForegroundColor Red
    Write-Host ""
    Write-Host "  Start the proxy first:" -ForegroundColor Yellow
    Write-Host "    cd amp-turbo-proxy" -ForegroundColor White
    Write-Host "    npm start" -ForegroundColor White
    Write-Host ""
    exit 1
}

# Step 2: Create session
Write-Host "[2/4] Creating session..." -ForegroundColor Yellow
try {
    $session = Invoke-RestMethod -Uri "$proxyUrl/api/amp-cli/configure" -Method Post `
        -ContentType "application/json" -Body "{}" -ErrorAction Stop
    $sessionId = $session.sessionId
    Write-Host "  OK  Session: $sessionId" -ForegroundColor Green
    Write-Host "      Proxy URL: $($session.proxyUrl)" -ForegroundColor Cyan
} catch {
    Write-Host "  ERR Failed to create session: $_" -ForegroundColor Red
    exit 1
}

# Step 3: Ask for API key
Write-Host ""
Write-Host "[3/4] Enter your Ramclouds API key:" -ForegroundColor Yellow
Write-Host "      (Get it from: https://ramclouds.me/dashboard)" -ForegroundColor Gray
Write-Host "      (Press Enter to skip -- uses 'amp-turbo-proxy' as placeholder)" -ForegroundColor Gray
Write-Host ""
$apiKey = Read-Host "  API Key"

if ([string]::IsNullOrWhiteSpace($apiKey)) {
    $apiKey = "amp-turbo-proxy"
    Write-Host "  Using placeholder key. Update .env with real RAMCLOUDS_API_KEY later." -ForegroundColor Yellow
}

# Step 4: Write Amp CLI config
Write-Host "[4/4] Writing Amp CLI config files..." -ForegroundColor Yellow

$submitBody = @{
    sessionId = $sessionId
    apiKey    = $apiKey
} | ConvertTo-Json

try {
    $result = Invoke-RestMethod -Uri "$proxyUrl/api/amp-cli/submit-code" -Method Post `
        -ContentType "application/json" -Body $submitBody -ErrorAction Stop

    if ($result.status -eq "authenticated") {
        Write-Host ""
        Write-Host "===================================================" -ForegroundColor Green
        Write-Host "   SUCCESS -- Amp CLI Connected to Proxy!"            -ForegroundColor Green
        Write-Host "===================================================" -ForegroundColor Green
        Write-Host ""
        Write-Host "  Proxy URL    : $proxyUrl" -ForegroundColor Cyan
        if ($result.settingsPath) {
            Write-Host "  settings.json: $($result.settingsPath)" -ForegroundColor Gray
            Write-Host "  secrets.json : $($result.secretsPath)"  -ForegroundColor Gray
        }
        Write-Host ""
        Write-Host "  Next steps:" -ForegroundColor Yellow
        Write-Host "  1. Restart Amp CLI (close and reopen VS Code / terminal)" -ForegroundColor White
        Write-Host "  2. Amp CLI requests will now route through the proxy" -ForegroundColor White
        Write-Host "  3. View dashboard: $proxyUrl/dashboard" -ForegroundColor Cyan
        Write-Host ""
        Write-Host "  Provider routing:" -ForegroundColor Yellow
        Write-Host "  - Claude/GPT models -> Ramclouds (API key configured)" -ForegroundColor White
        Write-Host "  - Gemini models     -> Google Gemini CLI (OAuth, FREE)" -ForegroundColor White
        Write-Host ""
    } else {
        Write-Host "  ERR Unexpected response:" -ForegroundColor Red
        Write-Host ($result | ConvertTo-Json) -ForegroundColor Red
        exit 1
    }
} catch {
    Write-Host "  ERR Failed to configure: $_" -ForegroundColor Red
    exit 1
}
