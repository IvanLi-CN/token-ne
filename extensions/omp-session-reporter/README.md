# OMP 会话插件

`token-ne-omp-session-reporter` 是可选 OMP 扩展，向 token-ne 控制面上报 OMP 会话元数据：标题、目录基名、模型、运行状态、agent 类型与名称、上下文占用。网关侧的请求计数、Token 与费用仍由 core 自动记录；插件只补充 OMP 客户端才知道的信息。

未安装插件时，token-ne 仍会基于 OMP 请求头 `X-Session-Id` 生成 `source=gateway` 的持久会话，只是没有 OMP 元数据。

## 前置条件

- token-ne 控制面可访问，并已应用 `00059_conversations.sql` 迁移。
- 在 token-ne 控制面创建 System API Key，只授予 `conversations:write` scope；不要使用管理员 Cookie 或上游 API Key。
- OMP 可访问本仓库。仓库公开时可直接安装；私有仓库需要用户已配置 Git 访问权限。
- 当前插件版本为 `0.1.1`。marketplace 安装与配置校验已在 OMP 19.8.6 隔离环境验证；真实 OMP 19.9.2 会话的上报、心跳与 `conversations` 合并已在本机验证，`session_shutdown` 与 `ended` 状态流转仍待验证。

## 安装

### 从仓库 marketplace 安装（推荐）

仓库根目录的 `.omp-plugin/marketplace.json` 已声明 `token-ne` marketplace 和 `omp-session-reporter` 插件，不需要发布到 npm 或官方市场。

```bash
omp plugin marketplace add IvanLi-CN/token-ne
omp plugin discover token-ne
omp plugin install omp-session-reporter@token-ne
```

默认安装到 user scope；只安装到当前项目时加 `--scope project`：

```bash
omp plugin install --scope project omp-session-reporter@token-ne
```

### 本地开发

在仓库根目录直接链接源码：

```bash
omp plugin link ./extensions/omp-session-reporter
```

### 安装后重启

安装或升级扩展模块后，需要重启 OMP 会话或进程，新插件才会加载。配置在会话启动和切换时读取，建议新开一个 OMP 会话验证。

## 配置

先创建只含 `conversations:write` 的 System API Key，再在 OMP 中设置。把下面的 `https://token-ne.example.com` 替换为真实控制面 origin；未替换前不要继续配置或导出 Key：

```bash
omp plugin config set token-ne-omp-session-reporter gateway_url https://token-ne.example.com
omp plugin config set token-ne-omp-session-reporter enabled true
omp plugin config set token-ne-omp-session-reporter report_title false
omp plugin config set token-ne-omp-session-reporter report_cwd true
```

System API Key 是 secret，不要把真实 Key 作为命令行参数写入 shell 历史或进程列表；推荐在终端隐藏输入并导出环境变量，让插件从环境回退读取（插件设置优先于环境变量）：

```bash
printf 'System API Key: ' >&2
read -rs TOKENNE_SYSTEM_API_KEY
echo >&2
export TOKENNE_SYSTEM_API_KEY
```

也可以把 `TOKENNE_URL` 作为 `gateway_url` 的回退，或直接通过 `omp plugin config set` 设置非 secret 配置项；`system_api_key` 建议通过 OMP 的交互式配置或环境变量提供，不要用字面量命令行参数。

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | 总开关；关闭后不上报、不启动心跳 |
| `gateway_url` | string | 空 | token-ne 控制面 origin，例如 `https://token-ne.example.com`；未配置则不启用 |
| `system_api_key` | string（secret） | 空 | 具有 `conversations:write` scope 的 System API Key；未配置则不启用 |
| `report_title` | boolean | `false` | 是否上报用户显式设置的会话标题；自动生成的标题不会上报 |
| `report_cwd` | boolean | `true` | 是否上报工作目录基名；发送的是目录名，不是完整路径 |

`gateway_url` 只接受 `http:` 和 `https:`；插件会去掉末尾斜杠。`system_api_key` 会随请求发送到该地址，因此除本机或受信回环环境外必须使用 `https:`，不要通过明文 HTTP 传输 Key 和会话元数据。`report_cwd` 打开时，`cwd` 与 `project_label` 都只包含目录基名。

配置检查：

```bash
omp plugin config list token-ne-omp-session-reporter
omp plugin config validate token-ne-omp-session-reporter
```

不要使用 `--json` 输出配置列表：该输出会包含原始 `system_api_key`，可能进入终端记录或日志。`omp plugin config validate` 是全局校验，只检查已显式设置的配置值；通过时输出 `All settings valid`。

## 验证

```bash
omp plugin list
omp plugin doctor
```

安装并重启后，在 OMP 主会话中发送一次经过 token-ne 的模型请求，然后打开 token-ne 的会话页：持久会话卡片应出现 `OMP` 标记与状态。标题只有在 `report_title` 开启且用户显式设置了标题时才会显示。状态显示“推断”表示该会话只有网关事实、没有插件上报状态；安装插件并产生新上报后会变为实测状态。

## 隐私与安全

- 插件只上报元数据，不上报 prompt、响应正文、工具输出、文件内容或凭据；扩展 `metadata` 仅允许 `context_used` 与 `context_window`。
- `report_title` 默认关闭；即使打开，也只发送用户显式设置的标题，自动标题会被跳过。
- `report_cwd` 默认开启，但只发送工作目录基名，不发送完整路径。
- subagent 会话跳过，只上报主会话。
- `system_api_key` 只用于 `POST /api/conversation-reports`；读取会话列表与详情仍需要管理员会话。
- 报告端点有 64 KiB 请求体上限与每个 Key 每分钟 120 次的限流。
- 插件队列按 `gateway_url` + `system_api_key` 隔离；切换会话时旧队列会先向原目标排空再关闭，避免把旧会话报告发到新目标。

## 升级与卸载

升级前先同时更新 `extensions/omp-session-reporter/package.json` 与 `extensions/omp-session-reporter/src/reporter.ts` 的 `PLUGIN_VERSION`，然后用户执行：

```bash
omp plugin marketplace update token-ne
omp plugin upgrade omp-session-reporter@token-ne
```

升级后重启 OMP 会话或进程。卸载：

```bash
omp plugin uninstall omp-session-reporter@token-ne
```

## 故障排查

| 现象 | 排查 |
| --- | --- |
| 会话卡片没有 OMP 标记 | 确认插件已安装并重启；`omp plugin config validate token-ne-omp-session-reporter` 输出 `All settings valid`；`gateway_url` 与 `system_api_key` 非空；`enabled` 为 true |
| 上报返回 401/403 | System API Key 无效、已撤销，或缺少 `conversations:write` scope |
| 上报返回 413/422 | 请求体超过 64 KiB，或包含正文类字段；插件只应发送元数据 |
| 上报返回 429 | 每个 Key 每分钟最多 120 次；等待窗口重置后重试 |
| 显示“元数据未关联” | 已收到同 `X-Session-Id` 的 OMP 报告，但对应的网关用量行尚未到达；检查请求是否已通过 token-ne |
| 显示“没有 OMP 元数据” | 未安装插件、未收到报告，或客户端显式发送了与 `X-Session-Id` 不同的 `prompt_cache_key`；后者无法按会话键关联 |
| 状态一直显示“推断” | 会话只有网关事实，尚未收到插件状态上报；检查插件是否启用并重启会话 |

## 分发与发布

当前不需要发布到 npm 或官方市场。仓库本身就是 OMP marketplace：

- `.omp-plugin/marketplace.json` 声明 marketplace `token-ne` 和插件 `omp-session-reporter`。
- 插件源位于 `extensions/omp-session-reporter`，通过 `package.json#omp.extensions` 指向 `./src/index.ts`，OMP 直接加载 TypeScript 源码，无需构建产物。
- 用户只需能访问 GitHub 仓库，即可执行 `omp plugin marketplace add IvanLi-CN/token-ne`。

如果以后要改为 npm 分发，需要先移除 `extensions/omp-session-reporter/package.json` 的 `"private": true` 并发布 npm 包，用户再执行 `omp plugin install token-ne-omp-session-reporter`。OMP 当前 marketplace 目录的 npm source 尚不支持安装；仓库 marketplace 的相对路径分发不依赖 npm。

## 相关文档

- [Agent 指引](./AGENTS.md)
- [持久化会话 Spec](../../docs/specs/conversation-persistence/SPEC.md)
- [实现状态](../../docs/specs/conversation-persistence/IMPLEMENTATION.md)
- [ADR 0055：会话改为持久化实体，OMP 元数据由可选插件补入](../../docs/adr/0055-persist-conversations-as-durable-entities.md)
