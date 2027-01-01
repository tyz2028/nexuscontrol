@echo off
setlocal enabledelayedexpansion
set "DIR=%~dp0"
if "%NEXUS_BIND%"=="" set "NEXUS_BIND=0.0.0.0"
if "%NEXUS_PORT%"=="" set "NEXUS_PORT=8080"
if "%NEXUS_DATA_DIR%"=="" set "NEXUS_DATA_DIR=%DIR%data"
if "%NEXUS_TUNNEL_AUTOSTART%"=="" set "NEXUS_TUNNEL_AUTOSTART=1"
if "%NEXUS_ADMIN_PASSWORD%"=="" (
  echo [NexusControl] 首次运行需要设置管理员主密码环境变量 NEXUS_ADMIN_PASSWORD（至少 10 位，含字母数字）。
  echo 示例（当前窗口有效）: set NEXUS_ADMIN_PASSWORD=YourStrongPass2027
  echo 永久设置: setx NEXUS_ADMIN_PASSWORD "YourStrongPass2027"
  pause
  exit /b 1
)
if not exist "%DIR%node\node.exe" (
  echo [NexusControl] 未找到内置 Node.js 运行时，请改用 npm install -g nexuscontrol 安装。
  pause
  exit /b 1
)
if not exist "%DIR%node_modules\better-sqlite3\package.json" (
  echo [NexusControl] 首次运行：正在安装生产依赖（需要联网）...
  "%DIR%node\node.exe" "%DIR%node\node_modules\npm\bin\npm-cli.js" install --omit=dev --no-audit --no-fund --prefix "%DIR%"
  if errorlevel 1 (
    echo [NexusControl] 依赖安装失败，请检查网络或使用 npm install -g nexuscontrol。
    pause
    exit /b 1
  )
)
"%DIR%node\node.exe" "%DIR%dist\server\main.js" %*
