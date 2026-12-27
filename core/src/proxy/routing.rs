use super::egress;
use crate::config::{
    Config, DownstreamKey, MatchType, Model, ModelKind, PolicyAction, Upstream, UpstreamModel,
    UpstreamTier, WireProtocol,
};
use crate::glob;

pub fn allowed(key: &DownstreamKey, model_id: &str) -> bool {
    key.allowed_models == ["*"] || key.allowed_models.iter().any(|m| m == model_id)
}
/// 请求权限：Key 允许请求名本身，或允许它解析到的系统模型。
/// 公开模型名（本身是系统模型）被名称路由改写到其他模型时，允许该名称的 Key
/// 仍可调用它；只允许目标模型的 Key 也能通过别名调用。
pub fn request_allowed(key: &DownstreamKey, requested: &str, resolved: &str) -> bool {
    allowed(key, requested) || allowed(key, resolved)
}
pub fn lookup<'a>(config: &'a Config, id: &str) -> Option<&'a Model> {
    config.models.iter().find(|m| m.model_id == id && m.enabled)
}
/// 上游实际收到的模型名就是绑定的上游模型 ID；`model` 只保留给调用方对齐的参数形状。
pub fn effective_model_name<'a>(_model: &'a Model, capability: &'a UpstreamModel) -> &'a str {
    capability.upstream_model_id.as_str()
}

/// The rule that resolved the requested name. `scope` is `upstream`, `global`
/// or `model_id`; `match_type` is `exact`, `glob` or `model_id`.
#[derive(Clone, Copy)]
pub struct RuleMatch<'a> {
    pub id: Option<&'a str>,
    pub scope: &'static str,
    pub position: Option<u32>,
    pub match_type: &'static str,
}

/// 名称路由结果：目标系统 Model、命中的规则与规则作用域。
#[derive(Clone, Copy)]
pub struct Resolution<'a> {
    pub model: &'a Model,
    pub upstream_id: Option<&'a str>,
    pub rule: RuleMatch<'a>,
}

/// 解析顺序：全部启用规则排成一条确定的尝试序列 —— 上游作用域在前、全局作用域在后；
/// 同一作用域内按 `position`；不同上游作用域之间按 `upstream_id` 稳定升序（请求到达时
/// 尚不知道上游，跨作用域只能有确定性兜底，不能是隐式优先级）。
///
/// 第一条命中即生效：不存在精确优先于 Glob 这一层，系统模型 ID 也不再短路路由，
/// 重复或重叠 pattern 由该顺序裁决。命中上游作用域规则同时把候选限制到该上游；
/// 命中全局规则不限制上游。请求名超长、路由 feature 关闭、规则目标未启用时返回
/// `None`，调用方按 404 处理；目标可用但没有候选时由调用方按 503 处理。
pub fn resolve<'a>(config: &'a Config, requested: &str) -> Option<Resolution<'a>> {
    // 请求名与配置 schema、预览接口一致按 256 标量封顶；超长名字若被 Glob
    // 路由接受，用量事件会被 ingest 以 422 拒绝并丢弃，等于无声漏计费。
    if requested.trim().is_empty() || requested.chars().count() > glob::MAX_CHARS {
        return None;
    }
    // 校验保证 feature 为 false 时路由为空；这里仍显式短路，避免手工构造的配置绕过语义。
    if config.features.model_name_routing {
        let mut rules: Vec<_> = config.model_routes.iter().filter(|r| r.enabled).collect();
        rules.sort_by(|a, b| {
            (
                a.upstream_id.is_none(),
                a.upstream_id.as_deref().unwrap_or_default(),
                a.position,
            )
                .cmp(&(
                    b.upstream_id.is_none(),
                    b.upstream_id.as_deref().unwrap_or_default(),
                    b.position,
                ))
        });
        if let Some(route) = rules.into_iter().find(|r| match r.match_type {
            MatchType::Exact => r.pattern == requested,
            MatchType::Glob => glob::matches(&r.pattern, requested),
        }) {
            let model = config
                .models
                .iter()
                .find(|m| m.model_id == route.target_model_id && m.enabled)?;
            return Some(Resolution {
                model,
                upstream_id: route.upstream_id.as_deref(),
                rule: RuleMatch {
                    id: Some(route.id.as_str()),
                    scope: if route.upstream_id.is_some() {
                        "upstream"
                    } else {
                        "global"
                    },
                    position: Some(route.position),
                    match_type: match route.match_type {
                        MatchType::Exact => "exact",
                        MatchType::Glob => "glob",
                    },
                },
            });
        }
    }
    let model = lookup(config, requested)?;
    Some(Resolution {
        model,
        upstream_id: None,
        rule: RuleMatch {
            id: None,
            scope: "model_id",
            position: None,
            match_type: "model_id",
        },
    })
}

/// 承接策略：命中 deny 优先，其次命中 allow，否则使用 `default_action`；
/// 没有策略行的上游等价于 `allow` 且两个列表为空。
pub fn policy_allows(config: &Config, upstream_id: &str, model_id: &str) -> bool {
    let Some(policy) = config
        .upstream_policies
        .iter()
        .find(|p| p.upstream_id == upstream_id)
    else {
        return true;
    };
    if policy
        .deny_patterns
        .iter()
        .any(|pattern| glob::matches(pattern, model_id))
    {
        return false;
    }
    if policy
        .allow_patterns
        .iter()
        .any(|pattern| glob::matches(pattern, model_id))
    {
        return true;
    }
    policy.default_action == PolicyAction::Allow
}

#[derive(Clone, Copy)]
pub struct Candidate<'a> {
    pub upstream: &'a Upstream,
    pub capability: &'a UpstreamModel,
    pub tier: UpstreamTier,
}
pub fn candidates<'a>(
    config: &'a Config,
    model_id: &str,
    upstream_id: Option<&str>,
) -> Vec<Candidate<'a>> {
    if lookup(config, model_id).is_none() {
        return Vec::new();
    }
    let mut pool: Vec<_> = config
        .upstream_models
        .iter()
        .filter(|r| r.model_id == model_id)
        .filter(|r| upstream_id.is_none_or(|id| id == r.upstream_id))
        .filter(|r| policy_allows(config, &r.upstream_id, model_id))
        .filter_map(|r| {
            let upstream = config
                .upstreams
                .iter()
                .find(|u| u.id == r.upstream_id && egress::routable(config, u))?;
            let tier = r.effective_tier(upstream, config.config_schema_version);
            tier.routable().then_some(Candidate {
                upstream,
                capability: r,
                tier,
            })
        })
        .collect();
    // 档位是唯一的手工顺序；同档位内保持上游 ID 与上游模型 ID 的稳定升序。
    // 亲和目标、MRU 与 Affinity rank 在请求级再调整顺序。
    pool.sort_by(|a, b| {
        (
            a.tier.rank(),
            a.upstream.id.as_str(),
            a.capability.upstream_model_id.as_str(),
        )
            .cmp(&(
                b.tier.rank(),
                b.upstream.id.as_str(),
                b.capability.upstream_model_id.as_str(),
            ))
    });
    pool
}

/// Bindings that did not reach the candidate pool, with the first reason that
/// excluded them. Order follows configuration so a recorded snapshot is stable.
pub fn exclusions(
    config: &Config,
    model_id: &str,
    scope: Option<&str>,
    endpoint: Endpoint,
) -> Vec<crate::proxy::usage::RouteExcluded> {
    let mut out = Vec::new();
    for binding in config
        .upstream_models
        .iter()
        .filter(|binding| binding.model_id == model_id)
    {
        let upstream = config
            .upstreams
            .iter()
            .find(|upstream| upstream.id == binding.upstream_id);
        let binding_routable = upstream.is_some_and(|upstream| {
            binding
                .effective_tier(upstream, config.config_schema_version)
                .routable()
        });
        let reason = if scope.is_some_and(|scope| scope != binding.upstream_id) {
            Some("scope_excluded")
        } else if !binding_routable {
            // Schema 4 distinguishes an explicit binding override from an
            // inherited upstream default; older schemas only have the boolean.
            let explicit_disabled = if config.config_schema_version >= 4 {
                binding.tier.is_some()
            } else {
                !binding.enabled
            };
            if explicit_disabled {
                Some("binding_disabled")
            } else {
                Some("upstream_disabled")
            }
        } else if !policy_allows(config, &binding.upstream_id, model_id) {
            Some("policy_denied")
        } else if !egress::routable(
            config,
            upstream.expect("binding_routable implies an upstream"),
        ) {
            Some("proxy_unavailable")
        } else if endpoint.protocol().is_none()
            && upstream.is_some_and(|upstream| upstream.wire_protocol.is_some())
        {
            Some("protocol_mismatch")
        } else {
            None
        };
        if let Some(reason) = reason {
            out.push(crate::proxy::usage::RouteExcluded {
                upstream_id: binding.upstream_id.clone(),
                upstream_model: binding.upstream_model_id.clone(),
                reason: reason.to_owned(),
            });
        }
    }
    out
}

/// 下游端点要求的线协议。只有 chat 与 responses 参与转换；其余端点只接受未声明固定协议的上游。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Endpoint {
    ChatCompletions,
    Responses,
    Embeddings,
    Images,
}

impl Endpoint {
    pub fn of(path: &str) -> Self {
        match path {
            "/v1/responses" => Self::Responses,
            "/v1/embeddings" => Self::Embeddings,
            "/v1/images/generations" | "/v1/images/edits" => Self::Images,
            _ => Self::ChatCompletions,
        }
    }

    pub fn protocol(self) -> Option<WireProtocol> {
        match self {
            Self::ChatCompletions => Some(WireProtocol::OpenaiChatCompletions),
            Self::Responses => Some(WireProtocol::OpenaiResponses),
            Self::Embeddings | Self::Images => None,
        }
    }
}

/// 在协议不匹配时把无需转换的候选排在前面；组内保持既有稳定顺序。
pub fn candidates_for<'a>(
    config: &'a Config,
    model_id: &str,
    upstream_id: Option<&str>,
    endpoint: Endpoint,
) -> Vec<Candidate<'a>> {
    let mut pool = candidates(config, model_id, upstream_id);
    let Some(downstream) = endpoint.protocol() else {
        pool.retain(|candidate| candidate.upstream.wire_protocol.is_none());
        return pool;
    };
    pool.sort_by_key(|candidate| {
        u8::from(
            candidate
                .upstream
                .wire_protocol
                .is_some_and(|protocol| protocol != downstream),
        )
    });
    pool
}

/// `/v1/models` 只列出 Key 明确允许、且按目录里的 ID 调用能通过权限、名称解析
/// 和候选检查的模型：模型自己的 ID 必须解析到一个已启用的系统模型，且该解析
/// 结果至少存在一个通过绑定、上游档位和承接策略的候选。
pub fn visible_models<'a>(config: &'a Config, key: &DownstreamKey) -> Vec<&'a Model> {
    config
        .models
        .iter()
        .filter(|m| {
            if !m.enabled
                || (m.kind == ModelKind::Image && !config.features.images)
                || !allowed(key, &m.model_id)
            {
                return false;
            }
            let Some(resolution) = resolve(config, &m.model_id) else {
                return false;
            };
            !candidates(config, &resolution.model.model_id, resolution.upstream_id).is_empty()
        })
        .collect()
}
