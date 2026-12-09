param(
  [string]$TargetDir = "",
  [switch]$PurgeData
)

$ErrorActionPreference = "Stop"

Write-Host "=== agy-comfyui Windows 卸载脚本 ===" -ForegroundColor Cyan

# 1. Remove via official agy CLI if installed
$agyCmd = Get-Command agy -ErrorAction SilentlyContinue
if ($agyCmd) {
  try {
    & agy plugin uninstall agy-comfyui
  } catch {
    Write-Host "agy plugin uninstall 未找到已安装记录或已移除，继续清理目录..." -ForegroundColor DarkGray
  }
}

# 2. Remove plugin folder cleanly
if (-not $TargetDir) {
  $TargetDir = Join-Path $env:USERPROFILE ".gemini\config\plugins\agy-comfyui"
}
if (Test-Path $TargetDir) {
  Remove-Item -Path $TargetDir -Recurse -Force
  Write-Host "已移除插件目录: $TargetDir" -ForegroundColor Green
}

# 3. Clean ONLY agy-comfyui key inside ~/.gemini/config/config.json (preserve all other settings & plugins)
$geminiCfgPath = Join-Path $env:USERPROFILE ".gemini\config\config.json"
if (Test-Path $geminiCfgPath) {
  $raw = Get-Content -Path $geminiCfgPath -Raw -Encoding UTF8
  if ($raw.Trim()) {
    $cfgObj = $raw | ConvertFrom-Json -AsHashtable
    if ($cfgObj.ContainsKey("sidecars") -and ($cfgObj["sidecars"] -is [hashtable])) {
      if ($cfgObj["sidecars"].ContainsKey("agy-comfyui/comfyui-watcher")) {
        Copy-Item -Path $geminiCfgPath -Destination "$geminiCfgPath.uninstall.bak" -Force
        $cfgObj["sidecars"].Remove("agy-comfyui/comfyui-watcher")
        $jsonText = $cfgObj | ConvertTo-Json -Depth 10
        [System.IO.File]::WriteAllText($geminiCfgPath, $jsonText, (New-Object System.Text.UTF8Encoding($false)))
        Write-Host "已从 $geminiCfgPath 中移除 Sidecar 注册项（其余配置完整保留）。" -ForegroundColor Green
      }
    }
  }
}

# 4. Remove runtime pointer; keep generated assets & workflows by default unless -PurgeData
$pointerFile = Join-Path $env:USERPROFILE ".gemini\agy-comfyui\runtime-dir.json"
if (Test-Path $pointerFile) {
  Remove-Item -Path $pointerFile -Force
}

if ($PurgeData) {
  $dataDir = Join-Path $env:USERPROFILE ".gemini\agy-comfyui"
  if (Test-Path $dataDir) {
    Remove-Item -Path $dataDir -Recurse -Force
    Write-Host "已清理数据目录: $dataDir" -ForegroundColor Yellow
  }
} else {
  Write-Host "已保留您导入的工作流与生成资产缓存（如需一并清除请追加 -PurgeData）。"
}

Write-Host "卸载完成。" -ForegroundColor Cyan
