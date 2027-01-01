# NexusControl HarmonyOS 客户端

ArkTS 编写的 WebView 外壳，加载自托管控制台（功能与 PWA 完全一致）。

## 构建（需 DevEco Studio / HarmonyOS SDK）

1. 使用 DevEco Studio 5.x 打开本目录（`platforms/harmony`）。
2. 在 `File → Project Structure → Signing Configs` 登录华为开发者账号并自动签名。
3. 选择 `entry` 模块，执行 `Build → Build Hap(s)`，产物位于 `entry/build/default/outputs/default/entry-default-signed.hap`。
4. 通过 `hdc install entry-default-signed.hap` 安装到 HarmonyOS 设备。

> 说明：HAP 构建与签名依赖华为 DevEco Studio 与 HarmonyOS SDK（Linux 无官方 SDK，无法在 GitHub Actions 的 ubuntu 运行器上打包）；因此仓库提供完整工程源码与一键构建说明，`.hap` 安装包需在装有 DevEco Studio 的机器上生成。也可直接使用 PWA 方式：在鸿蒙浏览器打开控制台地址后「添加到桌面」。
