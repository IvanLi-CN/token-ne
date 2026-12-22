# OMP 会话插件 Agent 指引

本文件面向需要安装、配置、验证或修改 `token-ne-omp-session-reporter` 的 Agent。人类安装说明、完整配置表、隐私边界与分发说明见 `./README.md`；接口契约见 `../../docs/specs/conversation-persistence/SPEC.md`。

## 边界

- 只通过 `omp plugin` 管理插件；不要直接修改 `~/.omp` 下的安装状态、lockfile 或 `node_modules`。
- 不打印、不提交 `system_api_key`；不把 Key 写进命令日志、文档或提交。需要配置 Key 时引导用户在终端自行设置，或使用环境变量 `TOKENNE_SYSTEM_API_KEY`。
- 不修改 token-ne 服务端、数据库或 OMP 全局配置，除非任务明确要求。
- 当前分发方式是仓库 marketplace；安装任务不要为了安装而发布 npm、移除 `private` 或修改 marketplace 清单。

## 安装与配置步骤

1. 检查前置条件。执行 `omp --version`，确认 token-ne 控制面地址可达，并确认已有只含 `conversations:write` 的 System API Key；没有 Key 时让用户在 token-ne 控制面创建，不要猜测或复用其他 Key。
   完成标准：OMP 可执行；控制面地址确定；Key 具备 `conversations:write`。
2. 安装插件。执行：

   ```bash
   omp plugin marketplace add IvanLi-CN/token-ne
   omp plugin discover token-ne
   omp plugin install omp-session-reporter@token-ne
   ```

   完成标准：`omp plugin list` 显示 `omp-session-reporter@token-ne` 已安装。仅当前项目安装时使用 `--scope project`。
3. 配置插件。执行：

   ```bash
   omp plugin config set token-ne-omp-session-reporter gateway_url https://token-ne.example.com
   omp plugin config set token-ne-omp-session-reporter enabled true
   omp plugin config set token-ne-omp-session-reporter report_title false
   omp plugin config set token-ne-omp-session-reporter report_cwd true
   omp plugin config validate token-ne-omp-session-reporter
   ```

   将 `gateway_url` 替换为实际控制面 origin；不要执行带 Key 字面量的命令。让用户在终端自行设置 `TOKENNE_SYSTEM_API_KEY` 环境变量，或通过 OMP 交互式配置写入 secret 设置；插件设置优先于环境变量。
   完成标准：validate 输出 `All settings valid`；若使用插件设置路径，`omp plugin config list token-ne-omp-session-reporter`（不要加 `--json`，该输出会包含原始 secret）中 `gateway_url` 正确且 `system_api_key` 已设置/被遮蔽；若使用环境变量路径，确认 `test -n "$TOKENNE_SYSTEM_API_KEY"` 成功且不打印 Key。配置项默认值与隐私说明见 `./README.md`。
4. 让插件生效并验证。重启 OMP 会话或进程，在 OMP 主会话发起一次经过 token-ne 的请求；token-ne 会话页的持久会话卡片应出现 OMP 标记与状态。
   完成标准：插件已加载；会话卡片出现 OMP 元数据。未出现时按 `./README.md` 的「故障排查」检查，不要通过伪造报告或直接写数据库绕过。

本地开发可用 `omp plugin link ./extensions/omp-session-reporter`，不要用 npm 发布来替代本地链接。

## 修改插件

- 入口与生命周期 hook：`src/index.ts`。
- 报告字段白名单、隐私开关、队列与重试：`src/reporter.ts`。
- 设置 schema：`package.json#omp.settings`。
- 测试：`tests/index.test.ts`、`tests/reporter.test.ts`。

必须保持的不变量：

- 只发送元数据；禁止 prompt、响应正文、工具输出、文件内容或凭据；扩展 `metadata` 仅允许 `context_used` 与 `context_window`。
- `report_title` 只发送用户显式设置的标题；`report_cwd` 只发送目录基名。
- 只上报主会话；subagent 会话跳过。
- 队列按 `gateway_url` + `system_api_key` 隔离；切换会话时旧队列先排空再关闭。
- 使用 `ctx.setInterval` / `ctx.clearTimer` 管理心跳；不要用裸 `setInterval`。
- `system_api_key` 不得进入日志、URL、错误消息或提交。

修改后运行：

```bash
cd extensions/omp-session-reporter && bun test
```

完成标准：测试通过；如果改动了设置项、命令或隐私行为，同时更新 `./README.md` 与 `package.json` 的 schema。
