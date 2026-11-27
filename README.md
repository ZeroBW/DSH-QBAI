# DSH Social Hub

独立维护的 DeepSeek Harness 插件套件。一份仓库包含 QQ 桥接、QQ 语音与媒体、B站工具和刷站任务。DSH 内部仍分别加载 QQ/Social Hub 与 B站工具入口，以保留原工具名称和权限设置。套件不检查或应用 SurfCore、dsh-bili-scroll 的上游更新。

| 功能 | 所需的本机组件 |
| --- | --- |
| QQ 聊天、群消息、图片与表情 | 已登录的 SnowLuma / OneBot；能接收图片的模型 |
| QQ 发语音 | `qq_send_voice`、`qq_list_voices`；本机语音库或配置好的语音服务。AI 发语音默认关闭，迁移保留现有开关 |
| QQ 视频 | Python 与 PyAV；提取视频画面供视觉模型阅读，不等同于理解原视频音频 |
| B站视频和刷站 | 捆绑的 B站工具源码；现有 Python 环境、凭据、字幕和故事板可用性取决于本机与 B站 |
| DSH 对话中的通用图片理解 | 原 Profile 中精确锁定的外部 Modlens；保留原模型/路由设置，不分发模型或凭据 |

## 安装与隔离验证

用 Node 22.13+。在此仓库安装独立依赖：`npm ci --ignore-scripts --legacy-peer-deps`，再运行 `node scripts/patch-snowluma-sdk.mjs`。后一个命令只给本仓库的 SDK 安装副本补齐 Node ESM 相对导入的扩展名。SnowLuma 程序和模型不随仓库分发。

将已安装的 `dsh` 加入 PATH 后，运行 `node scripts/check-isolated-install.mjs`。它用临时 `DSH_HOME` 创建 Web 配置，运行安装器，核对宿主展开的条目并导入两个插件入口。它不会启动 DSH Web 服务、QQ 桥接或刷站，也不会读取现用配置、登录或记忆。

给空白配置装插件时，先在目标 `DSH_HOME` 下运行 `dsh --profile web --dump-config` 初始化模板，再运行 `node scripts/setup-dsh.mjs web`。安装器注册本仓库的两个插件入口和四个 MCP，不修改 DSH 安装目录；发现旧 SurfCore 或旧 B 站插件时会拒绝混装。通用图片理解需要单独安装并配置对应版本的 Modlens（桌面 `3.27.5`、Web `3.25.2`），QQ 图片和视频帧工具则随本套件安装。

## 从现有安装迁移（可选）

只评估或上架插件时不需要迁移。本节会替换目标 Profile 的插件注册，并复制桥接数据；必须另行确认停机和切换。

1. 先运行 `node scripts/social-hub-migrate.mjs --help`，再用 `plan` 检查实际 DSH 数据目录、旧桥接根目录和所有相关 Profile；预演不会启动或停用任何服务。
2. 确认切换时间，退出 DSH，包括托盘进程；另确认旧 QQ 桥接已完全停止，并暂停任何另行启动的旧版刷站任务。不要让旧桥接与新桥接共写。同一个 SnowLuma 登录不必重建。
3. 按 `plan` 指出的参数运行 `apply`。保留打印的 `rollback` 路径。继续使用原 DSH 数据目录里的共用记忆、B站状态、插件登录及会话。桥接自己的配置、角色卡和状态复制到独立候选，不覆盖旧副本。
4. 重新打开原 DSH，检查设置页和新会话工具表。优先只读验证 QQ 状态与图片、B站登录/字幕/故事板、语音库和记忆；经用户同意再试发语音或互动。没有显式配置 `sessionCwd` 时，已有 QQ 会话映射随桥接状态复制，原会话历史不搬；新建 QQ 会话使用候选仓的默认工作区。
5. 如需回滚，先停止 DSH 和新桥接，运行迁移工具的 `rollback`，再启动旧环境。切换期间新增的桥接状态单独归档，不自动合并。共用目录继续沿用；回滚不是倒带聊天或 B站历史。

## 源码和发布边界

基线：SurfCore 0.8.9 (`0ce8580048d3dddb21860114edb8b115d5d79d1e`) 加本地功能改动；B站工具来自本机已用的 dsh-bili-scroll 2.5.3。保留上游许可与署名。SnowLuma 及外部语音模型/组件各自遵守其许可。源码仓不收真实配置、会话、记忆、登录凭据、语音库或个人角色卡。

更新时只从自己的 Git 仓库审阅并合并源代码；不运行旧仓的更新器，不让更新改写本机数据。
