# Urd Desktop 的 Magpie 用量统计

这个 Fork 在本机将 C2 Cloud 的 Claude 对话用量写入 Magpie。打开 Magpie 的「用量」，按 `urd-desktop` 筛选即可单独查看。取消筛选后，这些记录也计入总量。订阅剩余额度仍以 C2 Cloud 为准。

**保留定制功能的升级方式**是同步上游源码，在本机重新构建并替换应用。应用内的「更新并重启」仍指向上游发布包，安装后会覆盖 Magpie 功能。收到提示时可选「这版先不装」。

## 本次改动

| 文件 | 改动 |
| --- | --- |
| [magpie_usage.rs](src-tauri/src/c2/magpie_usage.rs) | 关联本机发送的消息与实时统计，识别模型，生成去重标识，异步上报。 |
| [magpie_usage/tests.rs](src-tauri/src/c2/magpie_usage/tests.rs) | 用本机临时接收端检查请求内容，覆盖并行会话、模型切换、重复事件、拒收和超时等场景。 |
| [c2/mod.rs](src-tauri/src/c2/mod.rs) | 仅增加模块声明、状态字段和一次事件调用。同步上游时，确认 `magpie_usage::observe` 仍在连接代次检查之后、`events.settle` 清理发件箱之前。 |
| [Cargo.toml](src-tauri/Cargo.toml) 和 [Cargo.lock](src-tauri/Cargo.lock) | 将已有的 `reqwest` 列为直接依赖，用于发送 JSON 请求。 |

### 统计口径与隐私

- **一轮一条**。只处理能关联到本机的 Claude 实时 `stats`，忽略历史回放。一次回答即使调用多次工具，也按整轮记录。总 Token 包括输入、输出、缓存读取和缓存写入，不重复计入上下文占用。费用和耗时取自该轮统计。
- **模型名称**。优先采用 `stats.model`。缺失时，按该轮发送时选择的模型和服务器的 `claude_models` 映射显示版本名。没有映射就显示请求别名，两者都无法确认时显示 `claude-unknown`。可用时，`req` 记录请求的模型，`served` 只记录服务器明确返回的模型。此前已入账的记录不会被改写。
- **本机上报**。请求发往 `http://127.0.0.1:3425/v1/magpie/usage/requests`，来源为 `reported`，供应商为 `c2-cloud`。会话和轮次标识经过哈希处理。提示词、回答、工具参数、项目路径和凭据不会随请求发送。
- **失败处理**。网络请求在后台执行，超时、连接失败或服务端错误时最多重试一次，重试沿用相同的 `rid`。缺少有效统计、队列已满或 Magpie 持续离线时可能漏记。没有跨重启的离线队列，也不补录历史对话。

## 在 Apple Silicon Mac 上打包

以下命令都在仓库根目录执行。构建使用当前工作区的源码，生成本机使用的 arm64 版 `.app`，不会自动安装。

### 首次准备

1. 安装 Xcode 命令行工具和 Rustup。Node.js 版本见 [.node-version](.node-version)，pnpm 版本见 [package.json](package.json) 的 `packageManager`，Rust 版本见 [rust-toolchain.toml](rust-toolchain.toml)。
2. 准备一张带私钥的代码签名证书。仅供本机使用时，可在「钥匙串访问」里选「证书助理」→「创建证书」，身份类型选「自签名根证书」，证书类型选「代码签名」，保存到「登录」钥匙串。后续构建复用同一张证书。
3. 运行下面的命令，确认需要的签名身份出现在有效列表中。证书名称和指纹仅在本机核对。请勿将私钥、证书备份、密码或命令输出提交到仓库。

```sh
security find-identity -v -p codesigning
```

### 每次构建

如需升级，先在保留本地改动的前提下合并上游更新，核对上表中的接入点。将下方占位符替换为本机钥匙串中的代码签名身份名称，保留引号。

```sh
rustup toolchain install
pnpm install --frozen-lockfile
APPLE_SIGNING_IDENTITY="替换为本机代码签名身份名称" \
  pnpm tauri build --bundles app -- --locked
```

构建成功后，核对签名、版本和应用标识，再在访达中定位产物。

```sh
APP="src-tauri/target/release/bundle/macos/Urd Desktop.app"
codesign --verify --deep --strict --verbose=2 "$APP"
codesign -dv --verbose=2 "$APP" 2>&1 | grep -E '^(Identifier|Authority|Format)='
plutil -extract CFBundleShortVersionString raw "$APP/Contents/Info.plist"
open -R "$APP"
```

确认验签通过，`Identifier` 为 `io.urd.desktop`，`Authority` 与所选证书一致，架构为 `arm64`。自签名构建未经 Apple 公证。仅更新 Fork 的代码时，版本号可能保持不变。不要用 `coretest` 测试版覆盖正式应用，它使用独立配置并跳过 Magpie 上报。

## 替换、验证与回退

1. **退出并备份**。保存草稿，等正在执行的任务结束，从菜单栏选择「退出 Urd」。将「应用程序」里的旧版 `Urd Desktop.app` 复制到仓库外的本机私有目录。需要备份配置、草稿和偏好时，在访达中按 `Command + Shift + G`，分别复制以下项目。文件备份不包含钥匙串中的登录凭据。
   - `~/Library/Application Support/C2Refresh/`
   - `~/Library/WebKit/io.urd.desktop/`
   - `~/Library/Preferences/io.urd.desktop.plist`
2. **覆盖安装**。在访达中复制刚构建的 `Urd Desktop.app`，按 `Command + Shift + A` 打开「应用程序」，粘贴并选择「替换」。无需先卸载，也不要删除原配置。
3. **检查登录和权限**。从「应用程序」启动新版，核对账号、历史会话、工作区和草稿。首次换用新证书时，macOS 可能重新询问钥匙串访问、辅助功能或屏幕录制权限。若登录失败，先检查钥匙串授权，保留原设备身份。
4. **核对新用量**。启动本机 Magpie，确认它监听默认端口 `3425`。在 Urd 中明确选择一个 Claude 模型，完成一轮对话。在 Magpie 中按 `urd-desktop` 筛选，确认新增一条记录，并核对模型名和四类 Token。重新打开该对话不应增加记录。
5. **需要回退时**，完全退出新版，把备份的旧版应用复制回「应用程序」并替换。先检查原数据能否正常读取。确需恢复配置时，先另存升级后新增的内容，再恢复受影响的文件。
