//! OpenAI Responses ↔ Chat Completions 请求、响应与 SSE 转换。
//!
//! 转换损失一律显式失败；工具结果媒体外提到后续 user 消息，不能字符串化。

mod request_to_chat;
mod request_to_responses;
mod response;
mod stream;

#[cfg(test)]
mod tests;

pub use stream::StreamConverter;

use crate::config::WireProtocol;
use crate::proxy::routing::Endpoint;
use serde_json::{Map, Value};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Direction {
    ResponsesToChat,
    ChatToResponses,
}

impl Direction {
    pub fn id(self) -> &'static str {
        match self {
            Self::ResponsesToChat => "openai_responses_to_chat",
            Self::ChatToResponses => "openai_chat_to_responses",
        }
    }

    pub fn path(self) -> &'static str {
        match self {
            Self::ResponsesToChat => "/v1/chat/completions",
            Self::ChatToResponses => "/v1/responses",
        }
    }

    /// 请求方向的反向：上游响应需要转回下游协议。
    pub fn response(self) -> Self {
        match self {
            Self::ResponsesToChat => Self::ChatToResponses,
            Self::ChatToResponses => Self::ResponsesToChat,
        }
    }
}

/// 该候选是否需要转换；协议一致或未声明时返回 `None`。
pub fn direction(endpoint: Endpoint, upstream: WireProtocol) -> Option<Direction> {
    match (endpoint, upstream) {
        (Endpoint::Responses, WireProtocol::OpenaiChatCompletions) => {
            Some(Direction::ResponsesToChat)
        }
        (Endpoint::ChatCompletions, WireProtocol::OpenaiResponses) => {
            Some(Direction::ChatToResponses)
        }
        _ => None,
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConversionError {
    pub param: String,
}

impl ConversionError {
    fn at(param: impl Into<String>) -> Self {
        Self {
            param: param.into(),
        }
    }
}

fn object<'a>(value: &'a Value, param: &str) -> Result<&'a Map<String, Value>, ConversionError> {
    value.as_object().ok_or_else(|| ConversionError::at(param))
}

pub fn request(value: &Value, direction: Direction) -> Result<Value, ConversionError> {
    match direction {
        Direction::ResponsesToChat => request_to_chat::responses_to_chat(value),
        Direction::ChatToResponses => request_to_responses::chat_to_responses(value),
    }
}

pub fn response(value: &Value, direction: Direction) -> Result<Value, ConversionError> {
    match direction {
        Direction::ChatToResponses => response::chat_response_to_responses(value),
        Direction::ResponsesToChat => response::responses_response_to_chat(value),
    }
}
