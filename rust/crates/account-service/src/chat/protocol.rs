use super::{AccountId, Body, Problem, Realm, decode};
use serde::Serialize;
use xingmang_account_core::chat_models::{Mode, model_mode};

#[derive(Clone)]
pub struct Request {
    pub group: String,
    pub model: String,
    pub messages: Vec<Message>,
    pub parameters: Parameters,
}

#[derive(Clone, Serialize)]
pub struct Message {
    pub role: Role,
    pub content: String,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    User,
    Assistant,
    System,
}

#[derive(Default, Clone, Copy, PartialEq, Debug, Serialize)]
pub struct Parameters {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_p: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frequency_penalty: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub presence_penalty: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seed: Option<i32>,
}

pub(super) fn identifier(value: &str) -> Option<&str> {
    let value = value.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    (decode::label(value, 128) && !value.contains("://")).then_some(value)
}

impl Parameters {
    fn valid(self) -> bool {
        self.temperature.is_none_or(|v| (0.0..=2.0).contains(&v))
            && self.top_p.is_none_or(|v| (0.0..=1.0).contains(&v))
            && self.max_tokens.is_none_or(|v| (1..=131_072).contains(&v))
            && self
                .frequency_penalty
                .is_none_or(|v| (-2.0..=2.0).contains(&v))
            && self
                .presence_penalty
                .is_none_or(|v| (-2.0..=2.0).contains(&v))
    }
}

pub(super) fn image_group(group: &str) -> bool {
    matches!(group, "图片模型" | "生图分组")
}

// Apply the same visibility rules to discovery and dispatch. Permission also
// requires an exact match in the group's authenticated /v1/models response.
pub(super) fn visible_mode(account: AccountId, group: &str, model: &str) -> Option<Mode> {
    match model_mode(model)? {
        Mode::Text if image_group(group) => None,
        Mode::Video if account.realm() == Realm::Legacy => None,
        mode => Some(mode),
    }
}

impl Request {
    pub(super) fn encode(&self, account: AccountId) -> Result<(&str, &str, Body), Problem> {
        let group = identifier(&self.group).ok_or(Problem::Group)?;
        let model = identifier(&self.model).ok_or(Problem::Model)?;
        if visible_mode(account, group, model) != Some(Mode::Text) {
            return Err(Problem::Model);
        }
        if !self.parameters.valid() {
            return Err(Problem::InvalidParameters);
        }
        if self.messages.is_empty() {
            return Err(Problem::InvalidMessages);
        }
        if self.messages.len() > 100 {
            return Err(Problem::InputLimit);
        }
        let mut total = 0;
        for message in &self.messages {
            // The original limits count UTF-16 code units, not UTF-8 bytes.
            let count = message.content.encode_utf16().take(40_001).count();
            total += count;
            if count > 40_000 || total > 120_000 {
                return Err(Problem::InputLimit);
            }
            if message
                .content
                .chars()
                .all(|c| c.is_whitespace() || c == '\u{feff}')
            {
                return Err(Problem::InvalidMessages);
            }
        }
        #[derive(Serialize)]
        struct Wire<'a> {
            model: &'a str,
            messages: &'a [Message],
            stream: bool,
            #[serde(flatten)]
            parameters: Parameters,
        }
        let body = crate::encode(&Wire {
            model,
            messages: &self.messages,
            stream: true,
            parameters: self.parameters,
        })?;
        Ok((group, model, body))
    }
}
