# 记录筛选与共享筛选条件 主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。单次任务流水账不放这里，规范正文仍以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 新增主题，`Lifecycle=active`，无被替代 spec。
- `live.records` 的 `filters` 字段从标量扩展为数组，并继续接受旧标量输入；`/api/requests` 在原有 `model`/`upstream`/`status` 多值基础上新增 `downstream_key` 与 `outcome` 多值，`status` 在历史接口继续表示 HTTP 状态码。
- 共享 URL 使用 `status` 承载结果分类（沿用实时旧参数名），`http_status` 承载 HTTP 状态码；历史查询在客户端完成到服务端参数名的转换。

## Replacements / Background

- 背景：实时记录原先需要「应用筛选」才生效；两页检索字段与多选/单选形态不一致，切换模式丢失条件；历史页缺少解析后模型、下游 Key、结果分类与来源。
- 与既有主题的关系：`realtime-dashboard` 拥有实时记录面板行为与 `live.records` 入口；`request-detail` 拥有请求详情与历史分页；`record-table-columns` 拥有列注册表与输出速度列。本主题只拥有两页共享的筛选条件与交互。
- 术语：`outcome` 表示终态结果分类；`http_status` 表示 HTTP 状态码；响应时间口径由 `GLOSSARY.md` 的 **Response time** 定义，归 `record-table-columns`/`request-detail` 使用。

## Related Changes

- None. Record PR, commit, review, and compatibility references here; do not add task history to `SPEC.md`.

## References

- `./SPEC.md`
- `./IMPLEMENTATION.md`
