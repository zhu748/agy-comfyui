param(
  [string]$SourceDir = "",
  [string]$TargetDir = "",
  [switch]$EnableSidecar,
  [switch]$Yes
)

$ErrorActionPreference = "Stop"

Write-Host "=== agy-comfyui (ComfyUI Studio) Windows 安装脚本 ===" -ForegroundColor Cyan

# 1. Verify Node.js >= 20
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  throw "未检测到 Node.js。请先安装 Node.js 20 或 22 LTS (https://nodejs.org/)。"
}
$nodeVerRaw = (& node -v).Trim()
Write-Host "检测到 Node.js: $nodeVerRaw"

# 2. Locate plugin bundle source
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $scriptDir
if (-not $SourceDir) {
  if (Test-Path (Join-Path $repoRoot "release\agy-comfyui\plugin.json")) {
    $SourceDir = Join-Path $repoRoot "release\agy-comfyui"
  } elseif (Test-Path (Join-Path $repoRoot "plugin.json")) {
    $SourceDir = $repoRoot
  } else {
    throw "未找到 plugin.json，请先运行 npm run build 或 npm run package。"
  }
}

if (-not (Test-Path (Join-Path $SourceDir "dist\mcp-server.mjs"))) {
  throw "未找到 dist\mcp-server.mjs。请在插件目录运行 npm run package。"
}

# 3. Prefer official `agy plugin install` if available
$agyCmd = Get-Command agy -ErrorAction SilentlyContinue
if ($agyCmd -and -not $TargetDir) {
  Write-Host "检测到 Antigravity CLI (agy)，正在通过官方命令校验与安装插件..." -ForegroundColor Green
  & agy plugin validate --strict $SourceDir
  & agy plugin install $SourceDir
  if ($LASTEXITCODE -ne 0) {
    throw "agy plugin install 返回非零状态: $LASTEXITCODE"
  }
} else {
  if (-not $TargetDir) {
    $TargetDir = Join-Path $env:USERPROFILE ".gemini\config\plugins\agy-comfyui"
  }
  Write-Host "复制插件到 Antigravity 全局插件目录: $TargetDir (保留现有其他插件)" -ForegroundColor Yellow
  if (Test-Path $TargetDir) {
    Remove-Item -Path $TargetDir -Recurse -Force
  }
  New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
  foreach ($item in @("plugin.json","mcp_config.json","hooks.json","sidecars","rules","skills","assets","dist","LICENSE","NOTICE","README.md")) {
    $p = Join-Path $SourceDir $item
    if (Test-Path $p) {
      Copy-Item -Path $p -Destination (Join-Path $TargetDir $item) -Recurse -Force
    }
  }
  Write-Host "若需从桌面应用加载目录，请运行: agy plugin install `"$TargetDir`"" -ForegroundColor DarkGray
}

# 4. Read-only check for Windows ComfyUI Desktop port lock / local port
$portLocksDir = Join-Path $env:APPDATA "Comfy Desktop\port-locks"
if (Test-Path $portLocksDir) {
  $locks = Get-ChildItem -Path $portLocksDir -Filter "port-*.json" -ErrorAction SilentlyContinue
  if ($locks) {
    Write-Host "已发现 Windows ComfyUI Desktop 端口锁文件:" -ForegroundColor Green
    $locks | ForEach-Object { Write-Host "  - $($_.Name)" }
  }
} else {
  Write-Host "提示: 暂未检测到 $portLocksDir，运行插件时也会自动探测 http://127.0.0.1:8188 与 8000。"
}

# 5. Optional Sidecar activation (requires explicit user confirmation!)
if ($EnableSidecar) {
  if (-not $Yes) {
    $reply = Read-Host "是否授权在 ~/.gemini/config/config.json 中启用后台常驻 Sidecar (agy-comfyui/comfyui-watcher)? [y/N]"
    if ($reply -notmatch "^(y|yes)$") {
      Write-Host "已跳过启用 Sidecar（MCP Server 与实时 WebSocket 仍完全可用）。"
      exit 0
    }
  }

  $geminiCfgDir = Join-Path $env:USERPROFILE ".gemini\config"
  $geminiCfgPath = Join-Path $geminiCfgDir "config.json"
  New-Item -ItemType Directory -Path $geminiCfgDir -Force | Out-Null

  $cfgObj = @{}
  if (Test-Path $geminiCfgPath) {
    Copy-Item -Path $geminiCfgPath -Destination "$geminiCfgPath.bak.$(Get-Date -Format 'yyyyMMddHHmmss')" -Force
    $raw = Get-Content -Path $geminiCfgPath -Raw -Encoding UTF8
    if ($raw.Trim()) {
      $cfgObj = $raw | ConvertFrom-Json -AsHashtable
    }
  }
  if (-not $cfgObj.ContainsKey("sidecars") -or -not ($cfgObj["sidecars"] -is [hashtable])) {
    $cfgObj["sidecars"] = @{}
  }
  $cfgObj["sidecars"]["agy-comfyui/comfyui-watcher"] = @{ enabled = $true }
  $jsonText = $cfgObj | ConvertTo-Json -Depth 10
  [System.IO.File]::WriteAllText($geminiCfgPath, $jsonText, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "已在 $geminiCfgPath 中安全启用 Sidecar（已保留原配置并生成备份）。" -ForegroundColor Green
}

Write-Host "安装完成！请重启或刷新 Antigravity 后使用「ComfyUI Studio」。" -ForegroundColor Cyan
