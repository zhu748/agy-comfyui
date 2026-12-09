#requires -Version 5.1
[CmdletBinding(SupportsShouldProcess = $true)]
param([switch]$CheckOnly)
$ErrorActionPreference = 'Stop'
$node = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$manager = Join-Path $PSScriptRoot 'scripts/windows/manage.mjs'
$argv = @($manager, 'uninstall')
if ($CheckOnly -or $WhatIfPreference) { $argv += '--check-only' }
elseif (-not $PSCmdlet.ShouldProcess('Current Antigravity profile', 'Uninstall only unmodified agy-comfyui files; keep user data')) { return }
& $node @argv
if ($LASTEXITCODE -ne 0) { throw "agy-comfyui preflight or uninstall failed (exit $LASTEXITCODE)." }
