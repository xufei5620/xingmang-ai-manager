//! The host owns a workspace for the entire account session, including while
//! another page is visible. Drop it on logout. No network, file or billing
//! operations are performed here. All timestamps are Unix milliseconds.

mod attachments;
mod compat;
mod context;
mod history;
mod input;
mod list;
mod parameters;
mod privacy;
mod replies;
mod shared;

#[cfg(test)]
mod input_tests;
#[cfg(test)]
mod snapshot_tests;
#[cfg(test)]
mod tests;

pub use crate::Role;
pub use attachments::{
    FilePick, FileRoom, MAX_FILE_BYTES, TEXT_EXTENSIONS, TextFileInput, decode_text_bytes,
    decode_text_files, file_truncation_notice, is_text_file_name, message_with_files,
};
pub use compat::{
    ConversationExport, HistorySource, HistorySources, ImportReport, LoadedHistory,
    MAX_HISTORY_TOTAL_BYTES, MAX_TRANSFER_BYTES, PendingImport, UnreadableConversation,
    UnreadableReason,
};
pub use context::{
    ContextMessage, ContextRole, ContextUsage, MAX_CONTEXT_CHARACTERS, MAX_CONTEXT_MESSAGES,
    MAX_PARALLEL_REPLIES,
};
pub use history::MAX_SNAPSHOT_BYTES;
pub use input::{MAX_DRAFT_BYTES, MAX_PHRASE_LENGTH, MAX_PHRASES};
use input::{clip_units, units};
pub use list::{CreationFilter, CreationItem, CreationRow, CreationSection, ExtraKind, LocalDays};
pub use parameters::{ParameterDraft, ParameterError, Parameters};
pub use replies::{ModelRequest, Request};

use serde::{Deserialize, Serialize};
use std::fmt;
use std::sync::{Arc, OnceLock};

pub const MAX_CONVERSATIONS: usize = 200;
pub const MAX_PROMPT: usize = 40_000;
pub const MAX_FILES: usize = 3;
pub const MAX_FILE_TEXT: usize = 30_000;
const MAX_IMAGES: usize = 4;
const MAX_REPLY_BYTES: usize = 4 * 1024 * 1024;
const ID_LIMIT: u64 = 1 << 53;
const NEW_CHAT: &str = "新对话";

type Result<T> = std::result::Result<T, ChatError>;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ChatError {
    InvalidOwner,
    WrongOwner,
    InvalidHistory,
    InvalidInput,
    TooLarge,
    Capacity,
    Parameter(&'static str),
    PhraseCapacity,
    FileCount,
    FileFull,
    UnsupportedFile,
    ParallelLimit,
    ContextTooLong,
    ReplyTooLong,
    NoVision,
    NotFound,
    Empty,
    Busy,
    Stale,
}

impl fmt::Display for ChatError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidOwner => "无法确认聊天记录归属。",
            Self::WrongOwner => "聊天记录属于其他账号，未读取或导入。",
            Self::InvalidHistory => "聊天记录格式有误，原记录已保留。",
            Self::InvalidInput => "对话内容或附件格式有误，请检查后重试。",
            Self::TooLarge => "内容超出大小限制，请缩短内容或减少附件。",
            Self::Capacity => "最多保存 200 个对话，请先删除不再需要的对话。",
            Self::Parameter(message) => message,
            Self::PhraseCapacity => "常用语已满 30 条，请先删除不再需要的常用语。",
            Self::FileCount => "每条消息最多附带 3 个文件，请减少选择数量。",
            Self::FileFull => "该消息的字数已达上限，无法添加文件。请先删除部分文字或文件后再添加。",
            Self::UnsupportedFile => "目前仅支持读取文本类文件（txt、md、csv、json、代码、日志）。PDF 和 Word 文件请先复制其中的文字再粘贴。",
            Self::ParallelLimit => "已有 4 个对话正在处理，请等待其中一个完成后再发送。",
            Self::ContextTooLong => "当前对话过长，超出 AI 的处理上限。可将已输入的内容移至新对话，模型和设置保持不变。",
            Self::ReplyTooLong => "当前对话中有一条回复过长，超出 AI 的处理上限。可将已输入的内容移至新对话，模型和设置保持不变。",
            Self::NoVision => "当前模型不支持识别图片，请更换支持图片的模型，或先移除图片。",
            Self::NotFound => "未找到这段对话或消息。",
            Self::Empty => "当前没有可用的消息内容。",
            Self::Busy => "这段对话仍在生成，请等待完成或先停止。",
            Self::Stale => "对话或账号已经变化，请重新操作。",
        })
    }
}

impl std::error::Error for ChatError {}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Pending,
    Streaming,
    Complete,
    Canceled,
    Error,
}

impl Status {
    fn busy(self) -> bool {
        matches!(self, Self::Pending | Self::Streaming)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(remote = "Role", rename_all = "lowercase")]
enum StoredRole {
    User,
    Assistant,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TextFile {
    #[serde(serialize_with = "privacy::serialize")]
    pub name: String,
    #[serde(serialize_with = "privacy::serialize")]
    pub text: String,
    pub truncated: bool,
}

/// A read-compatible handle. Retaining a snapshot only shares the message;
/// appending a stream chunk detaches the changed assistant slot alone.
#[derive(Clone, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ChatMessage(#[serde(with = "shared")] Arc<ChatMessageData>);

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChatMessageData {
    pub id: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source: Option<[u8; 32]>,
    #[serde(with = "StoredRole")]
    pub role: Role,
    #[serde(serialize_with = "privacy::serialize")]
    pub text: String,
    /// Display-only. Never part of the next request's prompt or a text export.
    #[serde(
        default,
        skip_serializing_if = "String::is_empty",
        serialize_with = "privacy::serialize"
    )]
    pub reasoning: String,
    pub files: Vec<TextFile>,
    /// Opaque IDs only. The host must separately check local asset ownership.
    pub images: Vec<String>,
    pub status: Status,
    pub created_at: i64,
}

#[derive(Serialize, Deserialize)]
#[serde(transparent)]
pub struct Conversation {
    #[serde(with = "shared")]
    data: Arc<ConversationData>,
    #[serde(skip)]
    revision: u64,
    #[serde(skip)]
    searchable: OnceLock<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConversationData {
    pub id: u64,
    // Opaque original ID for recognizing subsequent exports from the same
    // branch. The original string may be user-controlled or private.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source: Option<[u8; 32]>,
    #[serde(serialize_with = "privacy::serialize")]
    pub title: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub pinned: bool,
    pub renamed: bool,
    #[serde(serialize_with = "privacy::serialize")]
    pub draft: String,
    pub draft_files: Vec<TextFile>,
    pub draft_images: Vec<String>,
    pub group: String,
    pub model: String,
    #[serde(default, serialize_with = "privacy::serialize")]
    pub system_prompt: String,
    #[serde(default)]
    pub parameters: Parameters,
    #[serde(default)]
    pub length_notice_dismissed: bool,
    pub messages: Vec<ChatMessage>,
}

impl Conversation {
    fn blank(id: u64, now_ms: i64) -> Self {
        Self {
            data: Arc::new(ConversationData {
                id,
                source: None,
                title: NEW_CHAT.to_owned(),
                created_at: now_ms,
                updated_at: now_ms,
                pinned: false,
                renamed: false,
                draft: String::new(),
                draft_files: Vec::new(),
                draft_images: Vec::new(),
                group: String::new(),
                model: String::new(),
                system_prompt: String::new(),
                parameters: Parameters::default(),
                length_notice_dismissed: false,
                messages: Vec::new(),
            }),
            revision: 0,
            searchable: OnceLock::new(),
        }
    }

    pub fn is_busy(&self) -> bool {
        self.messages.last().is_some_and(|m| m.status.busy())
    }

    fn has_draft(&self) -> bool {
        !self.draft.trim().is_empty()
            || !self.draft_files.is_empty()
            || !self.draft_images.is_empty()
    }

    fn inherit_settings(&mut self, other: &Self) {
        self.group.clone_from(&other.group);
        self.model.clone_from(&other.model);
        self.system_prompt.clone_from(&other.system_prompt);
        self.parameters = other.parameters;
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct History {
    version: u8,
    owner: [u8; 32],
    active_id: Option<u64>,
    conversations: Vec<Conversation>,
    blank: Conversation,
    #[serde(
        default,
        serialize_with = "input::serialize_phrases",
        deserialize_with = "shared::deserialize"
    )]
    phrases: Arc<Vec<String>>,
}

/// The runtime markers are intentionally absent from snapshots. Even restoring
/// the same snapshot twice must never resurrect an old asynchronous callback.
pub struct Workspace {
    state: History,
    next_id: u64,
    session: Arc<()>,
    model_request: Option<Arc<()>>,
    page: Option<Arc<()>>,
    revision: u64,
}

impl fmt::Debug for Workspace {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Workspace")
            .field("conversations", &self.state.conversations.len())
            .finish_non_exhaustive()
    }
}

fn owner_digest(owner: &str) -> Result<[u8; 32]> {
    if owner.trim().is_empty()
        || owner.encode_utf16().count() > 256
        || owner.chars().any(char::is_control)
    {
        return Err(ChatError::InvalidOwner);
    }
    Ok(crate::source_digest(owner.as_bytes()))
}

fn title_of(text: &str, max: usize) -> String {
    // Redact before clipping: a partial key at the end can evade recognition.
    clip_units(&privacy::redact(text.trim()), max).to_owned()
}

fn valid_time(ms: i64) -> Result<()> {
    if (0..=253_402_300_799_999).contains(&ms) {
        Ok(())
    } else {
        Err(ChatError::InvalidInput)
    }
}

impl Workspace {
    /// Supply a stable, site-qualified account identity, never a credential.
    pub fn new(owner: &str, now_ms: i64) -> Result<Self> {
        valid_time(now_ms)?;
        Ok(Self::from_state(
            History {
                version: 1,
                owner: owner_digest(owner)?,
                active_id: None,
                conversations: Vec::new(),
                blank: Conversation::blank(1, now_ms),
                phrases: Arc::default(),
            },
            2,
        ))
    }

    fn from_state(state: History, next_id: u64) -> Self {
        Self {
            state,
            next_id,
            session: Arc::new(()),
            model_request: None,
            page: Some(Arc::new(())),
            revision: 0,
        }
    }

    pub fn active(&self) -> &Conversation {
        self.state
            .active_id
            .and_then(|id| self.find(id))
            .unwrap_or(&self.state.blank)
    }

    pub fn conversations(&self) -> &[Conversation] {
        &self.state.conversations
    }

    pub fn find(&self, id: u64) -> Option<&Conversation> {
        self.conversations().iter().find(|item| item.id == id)
    }

    fn idle(&self, id: u64) -> Result<&Conversation> {
        let item = self.find(id).ok_or(ChatError::NotFound)?;
        if item.is_busy() {
            Err(ChatError::Busy)
        } else {
            Ok(item)
        }
    }

    fn edit(&mut self, id: u64) -> Result<&mut ConversationData> {
        let item = if id == self.state.blank.id {
            &mut self.state.blank
        } else {
            self.state
                .conversations
                .iter_mut()
                .find(|item| item.id == id)
                .ok_or(ChatError::NotFound)?
        };
        self.revision += 1;
        item.revision = self.revision;
        Ok(item)
    }

    // Allocate the whole operation before moving a draft or replacing any
    // state. An out-of-range ID would make the next archive unreadable.
    fn allocate(&mut self, count: usize) -> Result<u64> {
        let id = self.next_id;
        self.next_id = id
            .checked_add(count as u64)
            .filter(|&end| end <= ID_LIMIT)
            .ok_or(ChatError::TooLarge)?;
        Ok(id)
    }

    fn require_room(&self) -> Result<()> {
        if self.conversations().len() >= MAX_CONVERSATIONS {
            return Err(ChatError::Capacity);
        }
        Ok(())
    }

    fn promote_blank(&mut self, next_id: u64, now_ms: i64) {
        let mut next = Conversation::blank(next_id, now_ms);
        next.inherit_settings(&self.state.blank);
        let saved = std::mem::replace(&mut self.state.blank, next);
        self.state.conversations.insert(0, saved);
    }

    fn activate(&mut self, id: Option<u64>) {
        self.state.active_id = id;
        self.model_request = None;
        // Selecting away and back must not make an old dialog current again.
        // In-flight replies are deliberately tied to the session, not this page.
        self.page = self.page.as_ref().map(|_| Arc::new(()));
    }

    pub fn select(&mut self, id: u64) -> Result<()> {
        self.find(id).ok_or(ChatError::NotFound)?;
        self.activate(Some(id));
        Ok(())
    }

    /// Dismiss confirmation dialogs on navigation, but keep drafts and pending
    /// replies alive until the account session itself changes.
    pub fn set_page_active(&mut self, active: bool) {
        if active != self.page.is_some() {
            self.page = active.then(|| Arc::new(()));
        }
    }

    pub fn new_chat(&mut self, now_ms: i64) -> Result<()> {
        valid_time(now_ms)?;
        if self.state.active_id.is_none() {
            if self.state.blank.draft.trim().is_empty() {
                return Ok(());
            }
            self.require_room()?;
            let next_id = self.allocate(1)?;
            self.state.blank.title = title_of(&self.state.blank.draft, 32);
            self.promote_blank(next_id, now_ms);
            self.revision += 1;
        } else if !self.state.blank.has_draft() {
            let mut next = Conversation::blank(self.allocate(1)?, now_ms);
            next.inherit_settings(self.active());
            self.state.blank = next;
        }
        self.activate(None);
        Ok(())
    }

    pub fn set_draft(&mut self, text: &str, now_ms: i64) -> Result<()> {
        valid_time(now_ms)?;
        if text.len() > MAX_DRAFT_BYTES {
            return Err(ChatError::TooLarge);
        }
        if self.active().draft != text {
            let blank = self.state.active_id.is_none();
            let item = self.edit(self.active().id)?;
            item.draft = text.to_owned();
            if blank {
                item.updated_at = now_ms;
            }
        }
        Ok(())
    }

    pub fn rename(&mut self, id: u64, title: &str) -> Result<()> {
        self.find(id).ok_or(ChatError::NotFound)?;
        if title.trim().is_empty() {
            return Ok(());
        }
        if title.len() > MAX_PROMPT {
            return Err(ChatError::TooLarge);
        }
        let item = self.edit(id)?;
        item.title = title_of(title, 40);
        item.renamed = true;
        Ok(())
    }

    pub fn pin(&mut self, id: u64, pinned: bool) -> Result<()> {
        if self.find(id).ok_or(ChatError::NotFound)?.pinned != pinned {
            self.edit(id)?.pinned = pinned;
        }
        Ok(())
    }

    pub fn can_clear_all(&self) -> bool {
        self.conversations().len() > 1 && !self.conversations().iter().any(Conversation::is_busy)
    }

    fn deletion_revision(&self, target: DeleteTarget) -> Result<u64> {
        match target {
            DeleteTarget::All => {
                if self.conversations().iter().any(Conversation::is_busy) {
                    return Err(ChatError::Busy);
                }
                if self.conversations().is_empty() && !self.state.blank.has_draft() {
                    return Err(ChatError::Empty);
                }
                Ok(self.revision)
            }
            DeleteTarget::Conversation(id) => Ok(self.idle(id)?.revision),
            DeleteTarget::Clear(id) => {
                let item = self.idle(id)?;
                if item.messages.is_empty() {
                    return Err(ChatError::Empty);
                }
                Ok(item.revision)
            }
            DeleteTarget::Message {
                conversation_id,
                message_id,
            } => {
                let item = self.idle(conversation_id)?;
                if !item.messages.iter().any(|m| m.id == message_id) {
                    return Err(ChatError::NotFound);
                }
                Ok(item.revision)
            }
        }
    }

    /// Keep the returned handle with the open confirmation dialog. Cancel by
    /// dropping it. The handle cannot be retargeted, persisted, or replayed.
    pub fn prepare_delete(&self, target: DeleteTarget) -> Result<DeleteConfirmation> {
        Ok(DeleteConfirmation {
            page: self.page.clone().ok_or(ChatError::Stale)?,
            revision: self.deletion_revision(target)?,
            target,
        })
    }

    pub fn confirm_delete(&mut self, confirmation: DeleteConfirmation, now_ms: i64) -> Result<()> {
        valid_time(now_ms)?;
        if !self
            .page
            .as_ref()
            .is_some_and(|p| Arc::ptr_eq(p, &confirmation.page))
            || self.deletion_revision(confirmation.target)? != confirmation.revision
        {
            return Err(ChatError::Stale);
        }
        match confirmation.target {
            DeleteTarget::Message {
                conversation_id,
                message_id,
            } => {
                let item = self.edit(conversation_id)?;
                let index = item
                    .messages
                    .iter()
                    .position(|m| m.id == message_id)
                    .ok_or(ChatError::NotFound)?;
                item.messages.truncate(index);
            }
            DeleteTarget::Clear(id) => {
                let item = self.edit(id)?;
                item.messages.clear();
                item.title = NEW_CHAT.to_owned();
                item.renamed = false;
            }
            DeleteTarget::Conversation(id) => {
                self.state.conversations.retain(|item| item.id != id);
                if self.state.active_id == Some(id) {
                    self.activate(None);
                }
                self.revision += 1;
            }
            DeleteTarget::All => {
                let mut blank = Conversation::blank(self.allocate(1)?, now_ms);
                blank.inherit_settings(&self.state.blank);
                self.state.blank = blank;
                self.state.conversations.clear();
                self.activate(None);
                self.revision += 1;
            }
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DeleteTarget {
    Message {
        conversation_id: u64,
        message_id: u64,
    },
    Clear(u64),
    Conversation(u64),
    All,
}

#[derive(Debug)]
#[must_use]
pub struct DeleteConfirmation {
    page: Arc<()>,
    revision: u64,
    target: DeleteTarget,
}

impl DeleteConfirmation {
    pub fn target(&self) -> DeleteTarget {
        self.target
    }
}
