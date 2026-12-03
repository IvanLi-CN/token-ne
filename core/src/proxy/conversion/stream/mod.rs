mod chat_to_responses;
mod responses_to_chat;

use self::chat_to_responses::ChatToResponses;
use self::responses_to_chat::ResponsesToChat;
use super::{ConversionError, Direction};
use serde_json::Value;

#[derive(Default)]
struct EventFramer {
    buffer: Vec<u8>,
    data: String,
}

impl EventFramer {
    fn feed(&mut self, bytes: &[u8]) -> Vec<String> {
        self.buffer.extend_from_slice(bytes);
        let mut events = Vec::new();
        while let Some(position) = self.buffer.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = self.buffer.drain(..=position).collect();
            self.line(&line[..line.len() - 1], &mut events);
        }
        events
    }

    fn finish(&mut self) -> Vec<String> {
        let mut events = Vec::new();
        if !self.buffer.is_empty() {
            let line = std::mem::take(&mut self.buffer);
            self.line(&line, &mut events);
        }
        if !self.data.is_empty() {
            events.push(std::mem::take(&mut self.data));
        }
        events
    }

    fn line(&mut self, line: &[u8], events: &mut Vec<String>) {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        if line.is_empty() {
            if !self.data.is_empty() {
                events.push(std::mem::take(&mut self.data));
            }
            return;
        }
        if let Some(rest) = line.strip_prefix(b"data:") {
            let rest = rest.strip_prefix(b" ").unwrap_or(rest);
            if !self.data.is_empty() {
                self.data.push('\n');
            }
            self.data.push_str(&String::from_utf8_lossy(rest));
        }
    }
}

pub struct StreamConverter {
    direction: Direction,
    framer: EventFramer,
    chat_to_responses: Option<ChatToResponses>,
    responses_to_chat: Option<ResponsesToChat>,
}

impl StreamConverter {
    pub fn new(direction: Direction) -> Self {
        Self {
            direction,
            framer: EventFramer::default(),
            chat_to_responses: (direction == Direction::ChatToResponses)
                .then(ChatToResponses::default),
            responses_to_chat: (direction == Direction::ResponsesToChat)
                .then(ResponsesToChat::default),
        }
    }

    pub fn feed(&mut self, bytes: &[u8]) -> Result<Vec<u8>, ConversionError> {
        let mut out = Vec::new();
        for data in self.framer.feed(bytes) {
            self.event(&data, &mut out)?;
        }
        Ok(out)
    }

    pub fn finish(&mut self) -> Result<Vec<u8>, ConversionError> {
        let mut out = Vec::new();
        for data in self.framer.finish() {
            self.event(&data, &mut out)?;
        }
        match self.direction {
            Direction::ChatToResponses => {
                self.chat_to_responses.as_mut().unwrap().finish(&mut out)?
            }
            Direction::ResponsesToChat => {
                self.responses_to_chat.as_mut().unwrap().finish(&mut out)?
            }
        }
        Ok(out)
    }

    /// 已提交后的转换失败：合成下游协议的原生错误事件，而不是只截断流。
    pub fn failure(&mut self) -> Vec<u8> {
        let mut out = Vec::new();
        match self.direction {
            Direction::ChatToResponses => {
                if let Some(state) = &mut self.chat_to_responses {
                    state.failure(&mut out);
                }
            }
            Direction::ResponsesToChat => {
                if let Some(state) = &mut self.responses_to_chat {
                    state.failure(&mut out);
                }
            }
        }
        out
    }

    fn event(&mut self, data: &str, out: &mut Vec<u8>) -> Result<(), ConversionError> {
        match self.direction {
            Direction::ChatToResponses => self.chat_to_responses.as_mut().unwrap().event(data, out),
            Direction::ResponsesToChat => self.responses_to_chat.as_mut().unwrap().event(data, out),
        }
    }
}

pub(super) fn push_data(out: &mut Vec<u8>, data: &Value) {
    out.extend_from_slice(b"data: ");
    out.extend_from_slice(serde_json::to_string(data).unwrap_or_default().as_bytes());
    out.extend_from_slice(b"\n\n");
}
