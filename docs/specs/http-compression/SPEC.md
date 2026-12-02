# HTTP 压缩

> This file is the durable topic requirements contract. Current implementation facts belong in `IMPLEMENTATION.md`; lifecycle and change references belong in `HISTORY.md`.

## Context and Scope

- Context: 现行 core 固定向上游发送 `Accept-Encoding: identity`，并拒绝任何非 identity 响应编码；请求体也不支持压缩。上游与下游之间的传输字节因此无法利用 HTTP 压缩，长请求体和 JSON 响应会持续放大带宽与延迟成本。
- In scope: core 数据面的下游请求体解码、上游请求体编码、上游响应编码接受与解码、下游响应交付协商、按上游配置、控制面持久化与校验、用量/实时/记录观测字段、验收测试。
- Out of scope: brotli；多段 `Content-Encoding` 链；把上游响应重新编码成另一种下游编码；按请求覆盖策略；WebSocket；请求体业务级压缩（例如图片 API 的 `output_compression`）；改变 HTTP 版本、TLS 或已提交流的状态码语义。

## Terms and Interfaces

- `Request compression policy`（请求压缩策略）：core 发往上游时对请求体的编码选择，取值 `follow`、`identity`、`gzip`、`deflate`、`zstd`。
- `Compression level preset`（压缩级别预设）：`fast`、`balanced`、`best`。只影响重新编码；`identity` 与 passthrough 不使用。
- `Effective policy`（有效策略）：算法按「上游覆盖值优先，否则全局默认值」解析；级别始终取全局默认值。core 只消费解析结果，不自行推断默认值。
- `Passthrough`（透传）：请求体或响应体保持原有编码与原始字节，不重新编码。
- `Recompressed`（重压缩）：先解码，再按目标算法编码。
- `Downstream wire bytes`（下游线上字节）：core 从下游实际读取的请求体字节或实际写回下游的响应体字节。
- `Decoded bytes`（解码后字节）：去掉 HTTP `Content-Encoding` 后的逻辑字节。
- `Upstream wire bytes`（上游线上字节）：core 实际写给上游的请求体字节或从上游实际读取的响应体字节。
- `Response encoding acceptance`（响应编码接受）：core 能解码的上游 `Content-Encoding` 集合：`identity`、`gzip`/`x-gzip`、`deflate`、`zstd`。`follow` 不是一种响应编码。
- 本 spec 中的「协议」指 HTTP `Content-Encoding` token（`identity`、`gzip`、`deflate`、`zstd`）；HTTP 版本不属于压缩观测字段。
- `Acceptable downstream encoding`（下游可接受编码）：按下游 `Accept-Encoding` 的 q-value 与通配符解析后，下游愿意接收的表示；`identity` 默认可接受，除非被显式 `identity;q=0` 或 `*;q=0` 排除。

Interfaces:

- `PUT /api/data-plane-settings` 新增 `default_request_compression_algorithm`（枚举，默认 `identity`）与 `default_request_compression_level`（枚举，默认 `balanced`）。
- `POST /api/upstreams`、`PUT /api/upstreams/{upstream_id}` 新增可空 `request_compression_algorithm`；`null` 表示继承全局默认。级别不可由上游覆盖。
- core 配置快照 `features.http_compression`、顶层 `request_compression_level`、`upstreams[].request_compression_algorithm`；快照携带的是有效策略。
- 用量事件、记录查询与实时快照新增请求/响应压缩字段；字段名与语义见 REQ-HC-009。
- 错误码沿用 `docs/errors.md`，新增 406 `not_acceptable`。

## Requirements

### REQ-HC-001

- 全局默认策略 MUST 持久化在 data-plane settings；默认值为 `identity` + `balanced`。
- 上游 MUST 只可覆盖算法；级别 MUST 始终取全局默认值。
- 控制面 MUST 把有效策略解析进 core 配置快照；core MUST NOT 读取全局默认值或重新推断继承关系。
- 未知算法或级别 MUST 在管理 API 返回 `422 validation_failed`，`details[].path` 定位到具体字段。
- 既有上游升级后 MUST 等价于 `identity` + `balanced`，行为与升级前一致。
- Inputs: data-plane settings、上游创建/更新载荷、迁移后的上游行。
- Outputs: 每上游有效策略、校验错误或快照字段。

### REQ-HC-002

- core MUST 解码下游请求体的单层 `gzip`、`x-gzip`、`deflate`、`zstd`；无 `Content-Encoding` 或 `identity` 表示不编码。
- `deflate` MUST 兼容 zlib-wrapped 与 raw DEFLATE；MUST 通过前两个字节确定实际格式。
- `Content-Encoding` 为编码链、`br` 或其他未知编码时 MUST 返回 400 `invalid_request`，且 MUST NOT 发起上游尝试。
- 请求体解码失败 MUST 返回 400 `invalid_request`，且 MUST NOT 把部分解码结果发往上游。
- 解码后大小 MUST 受该端点入口限额约束（推理端点 `limits.max_request_body_bytes`，生图端点 `limits.image_max_request_body_bytes`）；超过 MUST 返回 413 `payload_too_large`。
- 下游线上大小与解码后大小共用同一入口限额；两个检查 MUST 同时生效。
- 空请求体、`GET`、`HEAD` MUST 不产生请求压缩，也不携带 `Content-Encoding`。
- Inputs: 下游请求头、请求体快照、限额。
- Outputs: 解码后的请求体或明确的本地错误。

### REQ-HC-003

- 若本次没有请求体改写需求，且目标编码等于下游编码且两者都不是 identity，core MUST passthrough 原始请求体字节，MUST NOT 重新编码。
- `identity` MUST 在需要时解码下游请求体，并以 identity 发往上游；MUST 移除 `Content-Encoding`。
- `follow` MUST 使用下游请求的实际编码：下游无编码时为 identity；下游编码受支持且无需改写时 passthrough；需要改写时解码后按同一算法重新编码；下游编码不受支持时按 REQ-HC-002 返回 400。
- `gzip`、`deflate`、`zstd` MUST 在目标编码与下游编码不同或请求体被改写时解码并按目标算法重新编码。
- 请求体改写 MUST 先完成解码与 JSON 处理，再输出目标编码；MUST NOT 对已压缩字节再次套用编码。
- 重新编码时 MUST 设置实际 `Content-Encoding`；`Content-Length` MUST 按实际输出重算，无法提前确定时 MUST 移除并改用 chunked（HTTP/1.1）或不发送长度（HTTP/2）。
- passthrough 时 MUST 保留原始 `Content-Encoding` 与原始 `Content-Length`，不得改写字节。
- `Compression level preset` MUST 只作用于重新编码。
- Inputs: 有效策略、下游请求编码、改写需求、请求体快照。
- Outputs: 发往上游的请求体、实际编码、`Content-Length`/chunked 结果与压缩模式。

### REQ-HC-004

- 级别预设 MUST 映射为固定算法级别：`gzip` 与 `deflate` 为 `fast=1`、`balanced=6`、`best=9`；`zstd` 为 `fast=1`、`balanced=3`、`best=9`。
- 映射 MUST 被测试锁定；修改映射属于契约变更。
- `identity` 与 passthrough MUST 不使用级别预设。
- Inputs: 级别预设、目标算法。
- Outputs: 编码器实际使用的级别。

### REQ-HC-005

- core MUST 在所有上游请求上发送 `Accept-Encoding: gzip, deflate, zstd`；identity 按 HTTP 语义默认可接受。
- core MUST 接受单层 `identity`、`gzip`/`x-gzip`、`deflate`、`zstd` 响应；`x-gzip` MUST 归一化为 `gzip`。
- 响应 `deflate` MUST 兼容 zlib-wrapped 与 raw DEFLATE；MUST 通过流首部确定实际格式。
- 响应为编码链、`br` 或其他未知编码时 MUST 返回 502 `upstream_encoding_error`；提交前可按重试预算切换候选，提交后 MUST 按已提交流语义终止。
- 响应解码失败 MUST 返回 502 `upstream_encoding_error`；不得把损坏字节当作 identity 透传。
- `HEAD`、`204`、`304` 等无响应体的响应 MUST NOT 被解码；压缩头按 HTTP 语义规范化。
- 解码 MUST 支持流式处理；SSE 与超过检查阈值的响应 MUST NOT 整流缓冲。
- Inputs: 上游响应头、响应字节流、重试状态。
- Outputs: 解码后的字节流或明确的 502 错误。

### REQ-HC-006

- core MUST 解析下游 `Accept-Encoding` 的 q-value 与 `*` 通配符；`identity` 默认可接受，除非被显式排除。
- 上游编码为 identity 时 MUST 以 identity 交付；下游显式拒绝 identity 时按 406 处理。
- 上游编码属于下游可接受编码、响应不需要协议转换且不需要错误体归一化时 MUST 原样透传压缩字节，并保留 `Content-Encoding` 与上游 `Content-Length`；协议转换或 4xx 错误体归一化时 MUST 先解码并以 identity 交付。
- 上游编码不被下游接受时 MUST 解码为 identity 交付；MUST 移除 `Content-Encoding`，并按实际输出重算长度或改用 chunked。
- 下游显式拒绝 identity，且响应无法以任何下游可接受的编码交付时 MUST 在提交前返回 406 `not_acceptable`。
- 下游请求是 SSE 时，无论透传还是解码，语义扫描 MUST 读取解码后的字节流；透传路径 MUST 保持原始字节不变。
- core MUST NOT 把上游响应重新编码成另一种下游编码。
- 图片等二进制响应 MUST 只做传输层解码；MUST NOT 解析、重新序列化或改写业务 payload。
- Inputs: 上游编码、下游 `Accept-Encoding`、响应流类型。
- Outputs: 下游实际字节、下游实际编码、错误或透传结果。

### REQ-HC-007

- 本地请求编码错误 MUST 使用 400 `invalid_request`；解码后超限 MUST 使用 413 `payload_too_large`；下游无可用编码 MUST 使用 406 `not_acceptable`。
- 上游编码不支持或解码失败 MUST 使用 502 `upstream_encoding_error`；该错误在提交前 MUST 参与现有候选重试，提交后 MUST NOT 改写已提交状态。
- 错误响应 MUST 继续携带 `x-request-id`；MUST NOT 在错误消息中输出请求体内容。
- Inputs: 错误发生阶段、重试状态。
- Outputs: 与 `docs/errors.md` 一致的状态码、type 与 code。

### REQ-HC-008

- 响应解码、SSE 扫描与 passthrough 计数 MUST 以流式方式进行；请求体解码与重编码 MUST 复用现有整流缓冲，并同时受入口限额与解码后限额约束，MUST NOT 在限额之外继续读取数据。
- 请求体快照的既有内存/文件阈值与语义 MUST 保持不变；压缩层 MUST NOT 绕过快照限额。
- 字节计数 MUST 统计实际读写的字节数，MUST NOT 使用声明值或压缩比推算。
- passthrough 路径计算 decoded bytes 时 MUST 使用独立的流式解码/计数副本，MUST NOT 改变实际转发的字节。
- 解码后大小超出限额时 MUST 立即中止，不得继续读取无界数据。
- Inputs: 请求/响应流、限额。
- Outputs: 有界内存占用、准确的线上/解码字节计数。

### REQ-HC-009

- 用量事件 MUST 记录终态尝试的以下请求字段：
  - `request_bytes_downstream`：从下游实际读取的请求体线上字节。
  - `request_bytes_decoded`：请求体解码后的逻辑字节；passthrough 也必须计算。
  - `request_bytes_upstream`：实际写给上游的请求体线上字节。
  - `request_content_encoding_downstream`：下游实际编码，归一化为 `identity`、`gzip`、`deflate`、`zstd`。
  - `request_content_encoding_upstream`：实际发往上游的编码。
  - `request_compression_algorithm`：有效策略，取值 `follow`、`identity`、`gzip`、`deflate`、`zstd`。
  - `request_compression_mode`：`identity`、`passthrough`、`recompressed`。
  - `request_compression_level`：重新编码时使用的预设；未重新编码时为 `null`。
  - `request_body_rewritten`：请求体是否因模型映射等逻辑被改写。
- 用量事件 MUST 记录终态尝试的以下响应字段：
  - `response_bytes_upstream`：从上游实际读取的响应体线上字节。
  - `response_bytes_decoded`：core 实际解码或旁路计数时的逻辑字节；passthrough 也通过独立流式解码副本计数，无法解码时为 `null`。
  - `response_bytes_downstream`：实际写回下游的响应体线上字节。
  - `response_content_encoding_upstream`：上游实际编码。
  - `response_content_encoding_downstream`：下游实际编码。
  - `response_compression_mode`：`identity`、`passthrough`、`decoded`。
- 既有 `request_bytes` MUST 保持为 `request_bytes_downstream` 的兼容别名；既有 `response_bytes` MUST 保持为 `response_bytes_downstream` 的兼容别名。所有既有统计与图表不得因新字段改变口径。
- 多候选重试时，上述字段 MUST 描述产生终态的那次尝试，不聚合不同尝试；与 `upstream_id`、`attempt_*` 的口径一致。
- 导入历史或缺失数据 MUST 以 `null` 表示，不得补零。
- 实时快照 MUST 至少暴露请求侧三个字节数、有效算法、模式与级别；响应侧字段在可知后更新。
- 记录查询与详情 API MUST 暴露全部上述字段；保留与归档链路 MUST 持久化这些字段，MUST NOT 静默丢弃；历史导入链路 MUST 接受字段缺失并持久化为 `null`。
- 记录详情界面 MUST 由 `*_bytes_upstream / *_bytes_decoded` 计算请求/响应压缩比；任一侧缺失时显示 `—`，不得补零。
- Inputs: 终态尝试的压缩事实。
- Outputs: 用量事件、实时快照、记录 API 与持久化列。

### REQ-HC-010

- 控制面 MUST 为 data-plane settings 与上游 API 增加相应字段、校验、审计和迁移；迁移只增加可空列，不回填。
- 管理界面 MUST 提供全局默认算法与级别；上游只提供算法覆盖，未覆盖 MUST 明确显示为继承，级别 MUST 显示为全局值。
- 控制面 MUST 在 core 未声明 `http_compression` 能力时省略压缩快照字段；该 core MUST 继续以 `identity` + `balanced` 工作，不得因未知字段启动失败。
- core MUST 在 `/internal/v1/meta` 的 features 中声明 `http_compression`，并在配置快照解析中校验有效策略。
- 配置快照 MUST NOT 包含无法识别的算法或级别；控制面发布前 MUST 拒绝无效值，且 MUST NOT 在 snapshot 上游携带级别。
- Inputs: 管理请求、迁移、core 能力声明。
- Outputs: 持久化配置、快照字段、能力门禁结果。

### REQ-HC-011

- 验收 MUST 覆盖：三种算法 × 三种级别的请求重编码；`follow` 的 passthrough/重编码/400；请求体改写后的重编码；`Content-Length` 与 chunked；空体与 GET/HEAD。
- 验收 MUST 覆盖：identity/gzip/deflate/zstd 上游响应；下游接受时透传、不接受时解码；SSE 压缩流；编码链与 `br` 的 502；解码失败的 502；无响应体响应。
- 验收 MUST 覆盖：压缩炸弹 413、请求解码失败 400、下游无可用编码 406。
- 验收 MUST 覆盖：三个请求字节数、三个响应字节数、算法/模式/级别字段的准确性；既有 `request_bytes`/`response_bytes` 口径不变。
- 验收 MUST 覆盖：图片二进制 payload 在透传路径字节不变；SSE 在透传与解码路径语义事件一致。
- Inputs: 测试夹具、真实压缩字节。
- Outputs: 可重复的自动化验收。

## Related ADRs

None
