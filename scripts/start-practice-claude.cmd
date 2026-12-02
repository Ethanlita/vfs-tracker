@echo off
setlocal DisableDelayedExpansion
set "VFS_PREVIEW_SCRIPT=%~dp0practice-claude.mjs"
where.exe node.exe >nul 2>nul
if errorlevel 1 (
  echo Install Node.js 20 or newer, then double-click this file again.
  pause
  exit /b 1
)
powershell.exe -NoLogo -NoProfile -Command "$ErrorActionPreference='Stop'; try { $version = [version]((& node.exe --version).TrimStart('v')); if ($version.Major -lt 20) { throw 'Node.js 20 or newer is required.' }; if (-not ($env:ANTHROPIC_API_KEY -or $env:GEMINI_API_KEY -or $env:GOOGLE_GEMINI_API)) { $provider=(Read-Host 'G = Gemini, C = Claude, Enter = example without key').Trim().ToUpperInvariant(); if ($provider -in @('G','C')) { $secret=Read-Host 'API key (masked)' -AsSecureString; try { if ($provider -eq 'G') { $env:GEMINI_API_KEY = [System.Net.NetworkCredential]::new('', $secret).Password } else { $env:ANTHROPIC_API_KEY = [System.Net.NetworkCredential]::new('', $secret).Password } } finally { $secret.Dispose() } } }; $opened=$false; & node.exe -- $env:VFS_PREVIEW_SCRIPT | ForEach-Object { Write-Host $_; if (-not $opened -and $_ -match 'http://127\.0\.0\.1:\d+/') { $url=$Matches[0]; $opened=$true; Remove-Item Env:ANTHROPIC_API_KEY,Env:GEMINI_API_KEY,Env:GOOGLE_GEMINI_API -ErrorAction SilentlyContinue; try { Start-Process $url } catch { Write-Host 'Open the loopback URL printed above in your browser.' } } }; exit $LASTEXITCODE } catch { Write-Host 'Could not start the preview. Check your Node.js version and extract the entire archive.'; exit 1 } finally { Remove-Item Env:ANTHROPIC_API_KEY,Env:GEMINI_API_KEY,Env:GOOGLE_GEMINI_API -ErrorAction SilentlyContinue }"
if errorlevel 1 (
  pause
  exit /b 1
)
exit /b 0
