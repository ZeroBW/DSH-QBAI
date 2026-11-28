# DSH Social Hub

DSH Social Hub 一次安装提供 QQ 桥接、语音、图片和视频帧读取、通用图片理解，以及 B 站工具和刷站任务。QQ、B 站和通用视觉在 DSH 内分模块加载，但源码和安装器都在本仓库；不用另装 SurfCore、dsh-bili-scroll 或 Modlens，也不会运行这些旧插件的更新器。

| 功能 | 所需的本机组件 |
| --- | --- |
| QQ 聊天、群消息、图片与表情 | 已登录的 SnowLuma / OneBot；能接收图片的模型 |
| QQ 发语音 | `qq_send_voice`、`qq_list_voices`；本机语音库或配置好的语音服务。AI 发语音默认关闭，迁移保留现有开关 |
| QQ 视频 | Python 与 PyAV；提取视频画面供视觉模型阅读，不等同于理解原视频音频 |
| B站视频和刷站 | 捆绑的 B站工具源码；现有 Python 环境、凭据、字幕和故事板可用性取决于本机与 B站 |
| DSH 对话中的通用图片理解 | 内置图片理解工具与设置页；选择可用的视觉模型或服务，可沿用本机原有的视觉配置，不分发模型或凭据 |

## 安装与隔离验证

用 Node 22.19+。在此仓库安装运行依赖：`npm ci --ignore-scripts --legacy-peer-deps`，再运行 `node scripts/patch-snowluma-sdk.mjs`。后一个命令只给本仓库的 SDK 安装副本补齐 Node ESM 相对导入的扩展名。SnowLuma 程序和模型不随仓库分发。

将已安装的 `dsh` 加入 PATH 后，运行 `node scripts/check-isolated-install.mjs`。它用临时 `DSH_HOME` 创建 Web 配置，运行安装器，核对宿主展开的条目并导入三个模块入口。它不会启动 DSH Web 服务、QQ 桥接或刷站，也不会读取现用配置、登录或记忆。

给空白配置装插件时，先在目标 `DSH_HOME` 下运行 `dsh --profile web --dump-config` 初始化模板，再运行 `node scripts/setup-dsh.mjs web`。这一次安装注册本仓库内的 QQ、B 站、视觉模块和四个 MCP，不修改 DSH 安装目录。若目标配置仍注册同功能的旧插件，安装器会拒绝混装；需要接续旧配置时请走下方的迁移流程。安装后可在视觉设置中选择模型，或运行 `node media/modlens-bundle/dist/main.js doctor` 检查视觉 provider。

## 从侧边栏修改参数

在 DSH 侧边栏底部点击「Social Hub 设置」（折叠时是齿轮图标），可直接编辑 QQ、语音、记忆、刷 B 站和图片理解。这里与原设置页使用同一套表单和配置：「仅保存（不重启）」只写 QQ 配置；「保存并生效」还会重启 QQ 桥接。刷站的文本偏好和图片理解的模型参数需要点击各自的保存按钮。关闭窗口或切换模块时，尚未保存的配置草稿会提示确认；模块未加载时会显示提示。旧版 DSH 若没有侧边栏入口，可继续从原设置页进入。

开发者可运行 `node scripts/test-social-hub-sidebar.mjs` 做浏览器回归。将 `SOCIAL_HUB_BROWSER_DEPS` 指向装有 Playwright、React 18 和 React DOM 18 的测试目录；可用 `SOCIAL_HUB_CHROMIUM` 指定现有 Chromium 可执行文件。测试拦截所有网络请求，不使用实际账号或配置。

## 从现有安装迁移（可选）

只评估或上架插件时不需要迁移。本节会替换目标 Profile 的插件注册，并复制桥接数据；必须另行确认停机和切换。

1. 先运行 `node scripts/social-hub-migrate.mjs --help`，再用 `plan` 检查实际 DSH 数据目录、旧桥接根目录和所有相关 Profile。结果中的 `vision: replace` 表示替换旧视觉插件注册，`vision: add` 表示添加内置视觉模块；两者都不卸载磁盘上的旧插件文件。预演不会启动、停用或迁移任何服务。
2. 确认切换时间，退出 DSH，包括托盘进程；另确认旧 QQ 桥接已完全停止，并暂停任何另行启动的旧版刷站任务。不要让旧桥接与新桥接共写。同一个 SnowLuma 登录不必重建。
3. 按 `plan` 指出的参数运行 `apply`。保留打印的 `rollback` 路径。继续使用原 DSH 数据目录里的共用记忆、B站状态、插件登录及会话。桥接自己的配置、角色卡和状态复制到独立候选，不覆盖旧副本。
4. 重新打开原 DSH，检查设置页和新会话工具表。优先只读验证 QQ 状态与图片、B站登录/字幕/故事板、语音库和记忆；经用户同意再试发语音或互动。没有显式配置 `sessionCwd` 时，已有 QQ 会话映射随桥接状态复制，原会话历史不搬；新建 QQ 会话使用候选仓的默认工作区。
5. 如需回滚，先停止 DSH 和新桥接，运行迁移工具的 `rollback`，再启动旧环境。切换期间新增的桥接状态单独归档，不自动合并。共用目录继续沿用；回滚不是倒带聊天或 B站历史。

## 源码和发布边界

内置代码来自 SurfCore 0.8.9 (`0ce8580048d3dddb21860114edb8b115d5d79d1e`) 加本地功能改动、dsh-bili-scroll 2.5.3 和 Modlens 3.27.5。这里的版本是源码来源，不是另外安装的插件。各组件保留上游许可与署名。SnowLuma 及外部语音模型/组件各自遵守其许可。源码仓不收真实配置、会话、记忆、登录凭据、语音库或个人角色卡。

更新时只从自己的 Git 仓库审阅并合并源代码；不运行旧仓的更新器，不让更新改写本机数据。
