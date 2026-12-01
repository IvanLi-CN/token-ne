# 协议转换实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: 未开始
- Lifecycle: active
- Catalog note: 需求契约已落；core、控制面、Web 与契约文档尚未实现

## Implementation Coverage

- Requirement coverage: 尚未实现。预计落点：
  - `REQ-CONV-001` 至 `REQ-CONV-009`: `core/src/proxy/conversion/`、`core/src/proxy/body.rs`、`core/src/proxy/retry.rs`、`core/src/proxy/commit.rs`
  - `REQ-CONV-002`、`REQ-CONV-012`: `server/internal/cores/snapshot.go`、`server/internal/store/resources.go`、`server/internal/httpapi/upstreams.go`
  - `REQ-CONV-010`: `core/src/proxy/attempt.rs`、`docs/errors.md`、`openapi.yaml`
  - `REQ-CONV-011`: `core/src/proxy/commit.rs`、`server/migrations/`、`server/internal/usage/`、`docs/schemas/usage-batch.schema.json`
  - Web: `web/src/features/upstreams/` 的协议选择与门禁提示
- Verification commands: 待实现后补充 core、server 与 Web 的定向测试命令。
- Rollout facts: 非空 `wire_protocol` 依赖 core 声明 `protocol_conversion`；旧 core 不接收该字段，滚动升级完成前管理 API 拒绝启用。

## Pending Contract Updates

实现落地时必须同步以下现行契约；在代码具备能力前不提前改写，避免文档声称未实现的行为：

- `docs/api.md`、`openapi.yaml`：上游 `wire_protocol` 字段、校验与 `409 core_feature_unavailable`。
- `docs/errors.md`：`conversion_unsupported`、`no_compatible_upstream`、`conversion_failed`。
- `docs/protocol.md`：`upstreams[].wire_protocol`、`features.protocol_conversion` 与快照校验规则。
- `docs/architecture.md`：请求管线中的候选分组、按尝试转换与 SSE 合成。
- `docs/upstream-http.md`：固定线协议下的路径选择与请求体转换边界。
- `docs/schemas/usage-batch.schema.json`、`docs/fixtures/usage-batch.v1.json`：`conversion` 字段。

## Remaining Gaps

- 全部需求尚未实现。
- 尚未采集并脱敏 R→C、C→R 的请求、非流式响应与 SSE golden 夹具。
- 尚未确认桩上游与真实 DeepSeek/OpenAI 兼容上游在工具结果媒体和 reasoning 上的行为差异。

## Related Changes

- None

## References

- `./SPEC.md`
- `./HISTORY.md`
