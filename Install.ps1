#requires -Version 5.1
[CmdletBinding(SupportsShouldProcess = $true, DefaultParameterSetName = 'Install')]
param(
    [Parameter(ParameterSetName = 'Install')]
    [Parameter(ParameterSetName = 'Validate')]
    [switch]$WithSidecar,
    [Parameter(ParameterSetName = 'Install')]
    [switch]$CheckOnly,
    [Parameter(ParameterSetName = 'Validate', Mandatory = $true)]
    [switch]$ValidateBundle,
    [Parameter(ParameterSetName = 'Inspect', Mandatory = $true)]
    [switch]$InspectInstalled
)
$ErrorActionPreference = 'Stop'
# ASCII script for Windows PowerShell 5.1 (works with or without a UTF-8 BOM).
# Use argv arrays and the call operator; never interpolate a command string.
$node = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$manager = Join-Path $PSScriptRoot 'scripts/windows/manage.mjs'
if ($InspectInstalled) {
    $argv = @($manager, 'inspect')
} elseif ($ValidateBundle) {
    $argv = @($manager, 'validate')
    if ($WithSidecar) { $argv += '--with-sidecar' }
} else {
    $argv = @($manager, 'install')
    if ($WithSidecar) { $argv += '--with-sidecar' }
    if ($CheckOnly -or $WhatIfPreference) { $argv += '--check-only' }
    elseif (-not $PSCmdlet.ShouldProcess('Current Antigravity profile', 'Install agy-comfyui; no change to ComfyUI')) { return }
}
& $node @argv
if ($LASTEXITCODE -ne 0) { throw "agy-comfyui operation failed (exit $LASTEXITCODE)." }
