#requires -Version 5.1
[CmdletBinding(SupportsShouldProcess = $true)]
param([string]$SourceDir = '', [string]$TargetDir = '', [switch]$EnableSidecar, [switch]$Yes, [switch]$CheckOnly)
$ErrorActionPreference = 'Stop'
if ($TargetDir -or $SourceDir) { throw 'Arbitrary copy/remove targets are not supported. Extract the bundle, then run its root Install.ps1. An existing directory is never overwritten.' }
$argv = @{}
if ($EnableSidecar) { $argv.WithSidecar = $true }
if ($CheckOnly -or $WhatIfPreference) { $argv.CheckOnly = $true }
# -Yes never grants host Sidecar enablement. Use the host UI/settings separately.
& (Join-Path (Split-Path -Parent $PSScriptRoot) 'Install.ps1') @argv
