#requires -Version 5.1
[CmdletBinding(SupportsShouldProcess = $true)]
param([string]$TargetDir = '', [switch]$PurgeData, [switch]$CheckOnly)
$ErrorActionPreference = 'Stop'
if ($PurgeData -or $TargetDir) { throw 'Data deletion and arbitrary directory removal are not supported. Only unmodified, receipt-managed plugin files may be removed.' }
$argv = @{}
if ($CheckOnly -or $WhatIfPreference) { $argv.CheckOnly = $true }
& (Join-Path (Split-Path -Parent $PSScriptRoot) 'Uninstall.ps1') @argv
