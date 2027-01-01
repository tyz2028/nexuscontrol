# 全平台安装与打包指南

NexusControl 的发布产物覆盖桌面/服务器/移动端，并且每个平台都提供至少两种安装方式（安装包 / 包管理器 / 脚本 / 自带 WebView 壳 / PWA）。本文按平台说明**怎么装、装完后怎么启动、怎么自签或自行构建**。

所有产物都在 [Releases](https://github.com/tyz2028/nexuscontrol/releases/latest) 中，并附带 `checksums.txt`：

```bash
sha256sum -c checksums.txt
```

> **npm 12+ 安装提示**：npm 12 默认拦截依赖的安装脚本（`better-sqlite3` 的 `prebuild-install`、`ssh2` 的可选 `cpu-features`）。建议安装时显式放行：
>
> ```bash
> npm install -g nexuscontrol --allow-scripts=better-sqlite3,ssh2,cpu-features
> ```
>
> 忘记加也没关系：`nexuscontrol` 首次启动会检测原生模块并自动补跑 `prebuild-install`；若仍无法加载原生绑定，会自动回退到 Node 22 内置的 `node:sqlite` 引擎继续运行，不会报错退出。仓库自带的 `install.sh` / `install.ps1` 已自动识别 npm 12 并追加该参数。

---

## 1. Linux

### 1.1 Debian / Ubuntu（`.deb`）

```bash
sudo dpkg -i nexuscontrol_0.2.0_amd64.deb
sudo nano /etc/nexuscontrol/nexus.env     # 至少填写 NEXUS_ADMIN_PASSWORD
sudo systemctl enable --now nexuscontrol
systemctl status nexuscontrol
```

- 安装 systemd 单元 `nexuscontrol.service`（`MemoryMax=256M`）、`/usr/bin/nexuscontrol`、配置 `/etc/nexuscontrol/nexus.env`。
- v0.3 起默认监听 `0.0.0.0:8080` 并启用 `root` / `123456` 默认凭据引导，登录后请立即在「设置与安全」修改密码。若设 `NEXUS_DEFAULT_CREDENTIALS=0` 关闭默认凭据，则非回环绑定必须同时设置 `NEXUS_ADMIN_PASSWORD`，或在 `nexus.env` 加 `NEXUS_TUNNEL_AUTOSTART=1`。
- 依赖 `nodejs>=22`；若发行版仓库版本过低，请改用下方的预构建 tar.gz 或 npm。

### 1.2 RHEL / Fedora / openSUSE（`.rpm`）

```bash
sudo rpm -Uvh nexuscontrol-0.2.0-1.x86_64.rpm
sudo vi /etc/nexuscontrol/nexus.env
sudo systemctl enable --now nexuscontrol
```

### 1.3 预构建通用包（`nexuscontrol-vX.Y.Z-linux-amd64.tar.gz`）

内含生产依赖 `node_modules`，目标机器只需 Node.js 22+：

```bash
tar -xzf nexuscontrol-v0.2.0-linux-amd64.tar.gz
cd nexuscontrol-0.2.0
NEXUS_ADMIN_PASSWORD='你的强密码123' ./bin/nexuscontrol --tunnel
# 注册为 systemd 服务（可选）
sudo ./install-service.sh
```

### 1.4 一键安装脚本

```bash
curl -fsSL https://raw.githubusercontent.com/tyz2028/nexuscontrol/main/scripts/install.sh | sh
```

脚本按顺序自动选择：`deb`（dpkg 可用且 Debian 系）→ `rpm`（RPM 系）→ 预构建 `tar.gz`（有 Node 22+）→ `npm install -g`。可用参数：`--version vX.Y.Z`、`--method npm|deb|rpm|tar`、`--tunnel`、`--port`、`--dir`、`--no-service`。

### 1.5 其它方式

- npm：`npm install -g nexuscontrol && nexuscontrol`
- Docker：见第 8 节
- 源码：`git clone … && npm ci && npm run build && npm start`

---

## 2. Windows

### 2.1 安装程序（NSIS，`nexuscontrol-vX.Y.Z-windows-x64-setup.exe`）

双击安装，内置 Node.js 22 运行时，自动创建开始菜单与桌面快捷方式。

### 2.2 便携包（`nexuscontrol-vX.Y.Z-windows-x64.zip`）

解压到任意目录，双击 `nexuscontrol.cmd`。首次运行会用内置的 `node.exe` 自动安装生产依赖（需联网），之后离线可用。也可用 PowerShell 脚本安装并写入 PATH：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -ZipPath .\nexuscontrol-v0.2.0-windows-x64.zip
```

### 2.3 PowerShell 一键脚本（npm 方式）

```powershell
irm https://raw.githubusercontent.com/tyz2028/nexuscontrol/main/scripts/install.ps1 | iex
```

### 2.4 其它方式

- npm（需 Node.js 22+）：`npm install -g nexuscontrol; nexuscontrol --tunnel`
- WSL2 内按 Linux 方式安装
- Docker Desktop：`docker run -p 8080:8080 ...`

通过公网访问时同样必须先设置 `NEXUS_ADMIN_PASSWORD`（≥10 位且含字母与数字），或在菜单里勾选启用隧道。

---

## 3. macOS

```bash
tar -xzf nexuscontrol-v0.2.0-macos-universal.tar.gz
cd nexuscontrol-0.2.0
npm install --omit=dev        # 首次运行前安装生产依赖（需 Node.js 22+）
NEXUS_ADMIN_PASSWORD='你的强密码123' ./bin/nexuscontrol --tunnel
```

- 后台常驻：把 `packaging/macos/com.nexuscontrol.web.plist` 复制到 `~/Library/LaunchAgents/`（替换路径与用户名后）并 `launchctl load`，或用 `scripts/install.sh` 自动安装。
- 其它方式：`brew` 安装 Node 后 `npm install -g nexuscontrol`；Docker Desktop；Safari「添加到主屏幕」当 PWA 用。

---

## 4. Android（7.0+/minSdk 24）

### 4.1 APK（`nexuscontrol-vX.Y.Z-android.apk`）

v0.3 起 Android 包内置完整的本地服务端运行环境，不再只是一个瘦 WebView 壳（APK 体积约 64MB）：

- **本地运行（内置 Node 运行时）**：APK 内打包了 Termux Node.js 运行时（`arm64-v8a` 与 `armeabi-v7a`，16KB 页对齐）以及完整服务端 JS 载荷。运行时以 `libnexusnode.so` 放入 `jniLibs` 并开启 `extractNativeLibs`，安装时由系统解压到应用 `nativeLibraryDir`（Android 10+ 允许直接 exec 的目录），通过前台服务 `LocalRuntimeService` 运行，配合 WakeLock / WifiLock 防止息屏休眠掉线。
- **纯 JS 持久化与密钥派生**：手机端默认使用 `NEXUS_SQLITE_DRIVER=node:sqlite`（Node 内置 SQLite）与 scrypt 密钥派生回退，不依赖任何 `.node` 原生插件；模型网关、Octopus 云主机、插件、终端等全部服务端功能均可直接在手机上运行。
- **双模式切换**：App 首页可切换「本地运行」（配置端口，默认 8080；默认仅本机 `127.0.0.1` 访问，打开「允许局域网其他设备访问」开关后绑定 `0.0.0.0` 供电脑或其他手机连接）与「连接远端」（输入服务端地址，进入登录页后输入用户名和密码）。右上角菜单可重启/停止本地服务、查看本地运行日志。
- **默认登录凭据**：本地运行同样默认用户名 `root`、密码 `123456`，登录后请及时修改。
- **权限适配**：`INTERNET`、`ACCESS_NETWORK_STATE`、`ACCESS_WIFI_STATE`、`WAKE_LOCK`、`FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_DATA_SYNC`、`POST_NOTIFICATIONS`（Android 13+ 动态弹窗申请）、`REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`（首页「后台保活设置」按钮一键引导加入电池优化白名单）。
- CI 产出的 APK 使用 **debug 签名**，可以通过「允许安装未知来源应用」直接侧载；正式分发请用 Android Studio 打开 `platforms/android` 并配置自己的 `signingConfig` 生成 release 签名。
- 本地构建（Gradle `preBuild` 会自动运行 `scripts/prepare-runtime.mjs` 从 Termux 官方仓库或清华镜像下载并校验 Node 运行时与共享库，执行需本机有 Node 与 `ar`/`tar`）：

```bash
cd platforms/android
./gradlew assembleRelease              # 产物 app/build/outputs/apk/release/app-release.apk
./gradlew assembleRelease -PnexusVersion=0.3.0 -PnexusVersionCode=300
```

  CI 中 `versionCode = major*10000 + minor*100 + patch`。若只想跳过运行时下载快速编译 Java 壳，可设 `NEXUS_SKIP_RUNTIME_PREP=1`。

### 4.2 其它方式

- **PWA**：Chrome 打开控制台 → 菜单「添加到主屏幕 / 安装应用」，可离线打开外壳。
- **浏览器直接访问**响应式页面（≤820px 显示底部 Tab）。
- **Termux（备选）**：`pkg install nodejs-lts && npm install -g nexuscontrol`，也可在 Termux 中直接跑服务端；普通用户推荐直接使用上方内置运行时的 APK。

---

## 5. iOS（16+）

### 5.1 未签名 IPA（`nexuscontrol-vX.Y.Z-ios-unsigned.ipa`）

由 CI 的 macOS runner 用 XcodeGen 生成工程并 `CODE_SIGNING_ALLOWED=NO` 构建，**未签名**，需要用你自己的 Apple 开发者证书重签（Xcode / AltStore / Sideloadly / TrollStore 等）才能安装：

1. 用 Xcode 打开 `platforms/ios`（先 `brew install xcodegen && cd platforms/ios && xcodegen generate`）。
2. 选择自己的 Team，改 Bundle ID，真机运行或 Archive 导出。
3. 或对未签名 IPA 用 `codesign` + 描述文件重签。

### 5.2 更省事的方式：PWA

Safari 打开控制台 → 分享 → 「添加到主屏幕」。支持独立全屏窗口、状态栏样式与启动图标，功能与原生壳一致。

### 5.3 其它方式

- 在 Mac 上按第 3 节部署服务端，iPhone 通过局域网或隧道访问。
- 自签证书的 HTTPS 服务器需在 Apple 设备上信任该证书，否则 WebView 会拦截（App 不绕过 SSL 校验，这是有意为之）。

---

## 6. HarmonyOS（鸿蒙）

仓库提供 ArkTS 源码工程 `nexuscontrol-vX.Y.Z-harmony-source.zip`（或直接取 `platforms/harmony/`）：

1. 用 DevEco Studio 5.0+ 打开工程，`File → Project Structure` 配置自己的签名证书与 Profile。
2. `Build → Build Hap(s)/APP(s)` 生成 HAP，通过 `hdc install` 或真机调试安装。
3. 应用内 Web 组件加载填写的服务器地址，`module.json5` 已声明网络权限；如访问明文 HTTP 服务器需自行配置网络安全策略。

说明：HAP 必须由申请了 HarmonyOS 开发者证书的账号签名，因此仓库不提供预签名 HAP，只提供完整可构建源码。

---

## 7. 通用 Unix / 源码

- 任意有 Node.js 22+ 的 Unix（Linux/macOS/BSD/WSL）：`npm install -g nexuscontrol`，或解压 Linux/macOS 预构建包。
- 源码部署：

```bash
git clone https://github.com/tyz2028/nexuscontrol.git && cd nexuscontrol
npm ci && npm run build
NEXUS_DATA_DIR=/var/lib/nexuscontrol NEXUS_ADMIN_PASSWORD='你的强密码123' node dist/server/main.js
```

- 反向代理 / TLS 终止 / systemd 示例见 [`deployment.md`](deployment.md)。

---

## 8. Docker 与容器

```bash
docker run -d --name nexus -p 8080:8080 \
  -e NEXUS_ADMIN_PASSWORD='你的强密码123' \
  -e NEXUS_BIND=0.0.0.0 \
  -v nexus-data:/data \
  ghcr.io/tyz2028/nexuscontrol:latest
```

- 也可用仓库自带 `./deploy.sh up`（buildx 构建 + compose 管理 + 健康检查），支持 `logs | status | down | backup | restore`。
- 镜像内置 cloudflared 下载能力；容器内使用隧道请挂载数据卷保留二进制缓存，并设置 `NEXUS_TUNNEL_AUTOSTART=1`。

---

## 9. 自己打包

```bash
npm ci
bash scripts/package.sh        # 产物写入 release/
```

`package.sh` 在本机依次产出：

| 产物 | 依赖工具 |
| --- | --- |
| 源码包 `nexuscontrol-vX.Y.Z.tar.gz` | 只用系统 `tar` |
| Linux 预构建包 + `install-service.sh` | `tar` |
| `.deb` / `.rpm` | [nfpm](https://github.com/goreleaser/nfpm)（CI 用官方 apt 源，本地缺失时跳过并给出提示） |
| Windows 便携 zip | `zip`、`curl`（从 nodejs.org 下载 `node-v22.x-win-x64.zip` 并校验 SHASUMS256） |
| Windows NSIS 安装器 | `makensis`（Ubuntu `apt-get install nsis`） |
| macOS 通用包 | `tar` |
| 鸿蒙源码 zip | `zip` |

Android 由 `platforms/android/gradlew` 构建，iOS 由 macOS 上 `xcodegen + xcodebuild` 构建，均已在 CI 中自动执行。
