<#
.SYNOPSIS
  NexusControl Windows 一键安装脚本
.DESCRIPTION
  自动选择安装方式：优先 npm 全局安装；否则下载 Windows 便携包（内置 Node.js 运行时）并加入用户 PATH。
.EXAMPLE
  irm https://raw.githubusercontent.com/tyz2028/nexuscontrol/main/scripts/install.ps1 | iex
.EXAMPLE
  .\install.ps1 -Method zip -Version v0.2.0 -Tunnel
#>
param(
  [string]$Version = "latest",
  [ValidateSet("auto", "npm", "zip")]
  [string]$Method = "auto",
  [switch]$Tunnel,
  [switch]$NoPath
)

$ErrorActionPreference = "Stop"
$Repo = "tyz2028/nexuscontrol"

function Write-Step($msg) { Write-Host "[NexusControl 安装] $msg" -ForegroundColor Cyan }
function Fail($msg) { Write-Host "[NexusControl 安装] 错误：$msg" -ForegroundColor Red; exit 1 }

if ($Version -eq "latest") {
  Write-Step "查询最新版本..."
  try {
    $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers @{ "User-Agent" = "nexuscontrol-installer" }
    $Tag = $rel.tag_name
  } catch {
    Fail "无法获取最新版本：$($_.Exception.Message)。请用 -Version vX.Y.Z 指定版本"
  }
} else {
  $Tag = if ($Version.StartsWith("v")) { $Version } else { "v$Version" }
}
$Ver = $Tag.TrimStart("v")

function Test-Node22 {
  try {
    $v = (& node -p "process.versions.node.split('.')[0]" 2>$null)
    return ($LASTEXITCODE -eq 0 -and [int]$v -ge 22)
  } catch { return $false }
}

if ($Method -eq "auto") {
  if ((Get-Command npm -ErrorAction SilentlyContinue) -and (Test-Node22)) { $Method = "npm" } else { $Method = "zip" }
}

if ($Method -eq "npm") {
  if (-not (Test-Node22)) { Fail "npm 安装方式需要 Node.js >= 22（https://nodejs.org）" }
  Write-Step "使用 npm 全局安装 nexuscontrol@$Ver ..."
  $npmArgs = @("install", "-g", "nexuscontrol@$Ver", "--no-audit", "--no-fund")
  $npmMajor = 0
  try { $npmMajor = [int]((& npm --version 2>$null).Split(".")[0]) } catch { $npmMajor = 0 }
  if ($npmMajor -ge 12) { $npmArgs += "--allow-scripts=better-sqlite3,ssh2,cpu-features" }
  & npm @npmArgs
  if ($LASTEXITCODE -ne 0) { Fail "npm 安装失败，可改用 -Method zip" }
  Write-Host ""
  Write-Host "安装完成。启动示例：" -ForegroundColor Green
  Write-Host "  `$env:NEXUS_ADMIN_PASSWORD='你的强密码'; nexuscontrol --tunnel"
  exit 0
}

# 便携包方式（zip 内含 Node.js 运行时，首次运行自动安装生产依赖）
$InstallDir = Join-Path $env:LOCALAPPDATA "NexusControl"
$ZipUrl = "https://github.com/$Repo/releases/download/$Tag/nexuscontrol-$Tag-windows-x64.zip"
$ZipPath = Join-Path $env:TEMP "nexuscontrol-$Tag.zip"
Write-Step "下载 Windows 便携包：$ZipUrl"
try {
  Invoke-WebRequest -Uri $ZipUrl -OutFile $ZipPath -UseBasicParsing
} catch {
  Fail "下载失败：$($_.Exception.Message)"
}
Write-Step "解压到 $InstallDir"
if (Test-Path $InstallDir) { Remove-Item -Recurse -Force $InstallDir }
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
Expand-Archive -Path $ZipPath -DestinationPath $InstallDir -Force
Remove-Item $ZipPath -Force -ErrorAction SilentlyContinue

if (-not $NoPath) {
  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if (-not ($userPath -split ';' | Where-Object { $_ -eq $InstallDir })) {
    [Environment]::SetEnvironmentVariable("Path", "$InstallDir;$userPath", "User")
    Write-Step "已将 $InstallDir 加入用户 PATH（新开终端生效）"
  }
}

if ($Tunnel) {
  [Environment]::SetEnvironmentVariable("NEXUS_TUNNEL_AUTOSTART", "1", "User")
  [Environment]::SetEnvironmentVariable("NEXUS_BIND", "0.0.0.0", "User")
  Write-Step "已为用户环境设置 NEXUS_TUNNEL_AUTOSTART=1 与 NEXUS_BIND=0.0.0.0"
}

Write-Host ""
Write-Host "NexusControl $Tag 安装完成。" -ForegroundColor Green
Write-Host "首次运行请先设置管理员主密码（至少 10 位，含字母与数字）："
Write-Host "  setx NEXUS_ADMIN_PASSWORD `"YourStrongPass2027`""
Write-Host "  `"$InstallDir\nexuscontrol.cmd`""
Write-Host "随后浏览器访问 http://localhost:8080（或使用隧道输出的公网地址），并允许 Windows 防火墙放行 8080 端口。"
