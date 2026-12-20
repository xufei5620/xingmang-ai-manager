use super::*;
use std::borrow::Cow;

pub const MAX_CONTEXT_MESSAGES: usize = 100;
pub const MAX_CONTEXT_CHARACTERS: usize = 120_000;
pub const MAX_PARALLEL_REPLIES: usize = 4;
const MAX_CONTEXT_IMAGES: usize = 8;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ContextRole {
    System,
    User,
    Assistant,
}

pub struct ContextMessage {
    pub role: ContextRole,
    pub content: String,
    /// Still local IDs. Resolving and authorizing media belongs to the host.
    pub images: Vec<String>,
}

#[derive(Default, Clone, Copy, Debug, Eq, PartialEq)]
pub struct ContextUsage {
    pub messages: usize,
    pub characters: usize,
    pub longest_message: usize,
    pub images: usize,
}

impl ContextUsage {
    pub fn share(self) -> f64 {
        (self.messages as f64 / MAX_CONTEXT_MESSAGES as f64)
            .max(self.characters as f64 / MAX_CONTEXT_CHARACTERS as f64)
    }

    pub fn over_limit(self) -> bool {
        self.messages > MAX_CONTEXT_MESSAGES || self.characters > MAX_CONTEXT_CHARACTERS
    }
}

pub(super) struct UserInput<'a> {
    pub text: &'a str,
    pub files: &'a [TextFile],
    pub images: &'a [String],
}

impl UserInput<'_> {
    fn content(&self) -> Cow<'_, str> {
        if self.files.is_empty() {
            Cow::Borrowed(self.text)
        } else {
            Cow::Owned(message_with_files(self.text, self.files))
        }
    }
}

pub(super) struct PreparedInput {
    pub messages: Vec<ContextMessage>,
    pub parameters: Parameters,
    pub group: String,
    pub model: String,
    pub usage: ContextUsage,
}

// Counting and preparing the outbound context must walk precisely the same
// rows. Metrics-only calls don't copy the full contents of prior replies.
#[derive(Default)]
struct Context {
    collect: bool,
    usage: ContextUsage,
    messages: Vec<ContextMessage>,
}

impl Context {
    fn push(&mut self, role: ContextRole, text: Cow<'_, str>, images: &[String]) {
        if images.is_empty() && text.trim().is_empty() {
            return;
        }
        let length = units(&text);
        self.usage.messages += 1;
        self.usage.characters += length;
        self.usage.longest_message = self.usage.longest_message.max(length);
        self.usage.images += images.len();
        if self.collect && !self.usage.over_limit() && self.usage.longest_message <= MAX_PROMPT {
            self.messages.push(ContextMessage {
                role,
                content: text.into_owned(),
                images: images.to_vec(),
            });
        }
    }

    fn push_user(&mut self, input: UserInput<'_>, include_images: bool) {
        let mut content = input.content();
        if !include_images && !input.images.is_empty() {
            let note = format!(
                "（此处曾附带 {} 张图片，本次未发送给 AI）",
                input.images.len()
            );
            if content.trim().is_empty() {
                content = Cow::Owned(note);
            } else {
                content.to_mut().push('\n');
                content.to_mut().push_str(&note);
            }
        }
        self.push(
            ContextRole::User,
            content,
            if include_images { input.images } else { &[] },
        );
    }
}

impl Conversation {
    fn history_context(
        &self,
        history: &[ChatMessage],
        vision: bool,
        pending_images: usize,
        collect: bool,
    ) -> Context {
        let mut context = Context {
            collect,
            ..Context::default()
        };
        let mut budget = if vision {
            MAX_CONTEXT_IMAGES.saturating_sub(pending_images)
        } else {
            0
        };
        let mut kept = Vec::new();
        for m in history.iter().rev() {
            if budget == 0 {
                break;
            }
            if m.role == Role::User && !m.images.is_empty() && m.images.len() <= budget {
                kept.push(m.id);
                budget -= m.images.len();
            }
        }
        context.push(
            ContextRole::System,
            Cow::Borrowed(self.system_prompt.trim()),
            &[],
        );
        for m in history {
            match m.role {
                Role::User => context.push_user(
                    UserInput {
                        text: &m.text,
                        files: &m.files,
                        images: &m.images,
                    },
                    kept.contains(&m.id),
                ),
                Role::Assistant if m.images.is_empty() && m.status != Status::Error => {
                    context.push(ContextRole::Assistant, Cow::Borrowed(&m.text), &[]);
                }
                Role::Assistant => {}
            }
        }
        context
    }

    /// Previous messages and the system prompt, excluding the unsent draft.
    pub fn context_usage(&self) -> ContextUsage {
        self.context_usage_with_vision(true)
    }

    pub fn context_usage_with_vision(&self, vision: bool) -> ContextUsage {
        self.history_context(&self.messages, vision, 0, false).usage
    }

    /// Only display this in text mode. Image turns don't include chat history.
    pub fn should_show_length_notice(&self) -> bool {
        !self.length_notice_dismissed && self.context_usage().share() >= 0.7
    }

    pub(super) fn prepare_input(
        &self,
        history: &[ChatMessage],
        input: UserInput<'_>,
        image: bool,
        vision: bool,
    ) -> Result<PreparedInput> {
        if !image && !vision && !input.images.is_empty() {
            return Err(ChatError::NoVision);
        }
        let mut context = if image {
            Context {
                collect: true,
                ..Context::default()
            }
        } else {
            self.history_context(history, vision, input.images.len(), true)
        };
        context.push_user(input, true);
        if context.usage.longest_message > MAX_PROMPT {
            return Err(ChatError::ReplyTooLong);
        }
        if context.usage.over_limit() {
            return Err(ChatError::ContextTooLong);
        }
        Ok(PreparedInput {
            messages: context.messages,
            parameters: if image {
                Parameters::default()
            } else {
                self.parameters
            },
            group: self.group.clone(),
            model: self.model.clone(),
            usage: context.usage,
        })
    }
}
