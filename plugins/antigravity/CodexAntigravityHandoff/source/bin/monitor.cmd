@echo off
setlocal
cd /d "%~dp0.."
powershell.exe -NoProfile -NonInteractive -Command "$node = (Get-Content -Raw -LiteralPath '..\mcp_config.json' | ConvertFrom-Json).mcpServers.bridge.command; Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList '--disable-warning=ExperimentalWarning','src/monitor.js' -WorkingDirectory (Get-Location).Path"
if errorlevel 1 pause
