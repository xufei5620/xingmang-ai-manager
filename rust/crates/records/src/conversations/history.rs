use super::*;
use crate::MAX_EXPORT_BYTES;
use std::collections::BTreeSet;
use std::io::{self, Write};
use time::OffsetDateTime;

/// Matches the host's bounded local file reader. The snapshot is private user
/// data; the host must use its account-scoped, atomic storage path.
pub const MAX_SNAPSHOT_BYTES: usize = 32 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Transfer {
    version: u8,
    owner: [u8; 32],
    conversation: Conversation,
}

struct Output {
    bytes: Vec<u8>,
    limit: usize,
}

impl Write for Output {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > self.limit - self.bytes.len() {
            return Err(io::ErrorKind::FileTooLarge.into());
        }
        self.bytes.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn encode(value: &impl Serialize, limit: usize) -> Result<Vec<u8>> {
    let mut output = Output {
        bytes: Vec::new(),
        limit,
    };
    serde_json::to_writer(&mut output, value).map_err(|_| ChatError::TooLarge)?;
    Ok(output.bytes)
}

fn decode<T: serde::de::DeserializeOwned>(bytes: &[u8], limit: usize) -> Result<T> {
    if bytes.len() > limit {
        return Err(ChatError::TooLarge);
    }
    serde_json::from_slice(bytes).map_err(|_| ChatError::InvalidHistory)
}

fn unique(ids: &mut BTreeSet<u64>, id: u64) -> bool {
    id > 0 && id < ID_LIMIT && ids.insert(id)
}

pub(super) fn validate(item: &Conversation, ids: &mut BTreeSet<u64>) -> Result<()> {
    if !unique(ids, item.id)
        || item.title.trim().is_empty()
        || item.title.encode_utf16().count() > 40
        || item.draft.len() > MAX_DRAFT_BYTES
        || units(&item.system_prompt) > MAX_PROMPT
        || !item.parameters.valid()
        || valid_time(item.created_at).is_err()
        || valid_time(item.updated_at).is_err()
        || replies::validate_files(&item.draft_files).is_err()
        || !replies::valid_images(&item.draft_images)
        || (!(item.group.is_empty() && item.model.is_empty())
            && !replies::valid_model(&item.group, &item.model))
    {
        return Err(ChatError::InvalidHistory);
    }
    for (index, message) in item.messages.iter().enumerate() {
        if !unique(ids, message.id)
            || message.reasoning.len() > MAX_REPLY_BYTES
            || valid_time(message.created_at).is_err()
            || replies::validate_files(&message.files).is_err()
            || !replies::valid_images(&message.images)
            || (message.status.busy() && index + 1 != item.messages.len())
        {
            return Err(ChatError::InvalidHistory);
        }
        match message.role {
            Role::User => {
                if message.status != Status::Complete
                    || attachments::prompt_length(&message.text, &message.files) > MAX_PROMPT
                {
                    return Err(ChatError::InvalidHistory);
                }
            }
            Role::Assistant => {
                if index == 0
                    || item.messages[index - 1].role != Role::User
                    || !message.files.is_empty()
                    || message.text.len() > MAX_REPLY_BYTES
                {
                    return Err(ChatError::InvalidHistory);
                }
            }
        }
    }
    Ok(())
}

impl Workspace {
    /// A snapshot includes the invisible blank draft, but no live requests,
    /// transient dialogs, credentials, search cache or local media paths.
    pub fn snapshot(&self) -> Result<Vec<u8>> {
        encode(&self.state, MAX_SNAPSHOT_BYTES)
    }

    /// Capture a point-in-time save without copying chat text on the UI
    /// thread. Only a bounded list of shared handles and the original account
    /// identity move into the job. The worker runs the same redaction and
    /// bounded encoder as snapshot(). The host owns write ordering per account.
    pub fn snapshot_job(&self) -> impl FnOnce() -> Result<Vec<u8>> + Send + 'static + use<> {
        let state = self.state.clone();
        move || encode(&state, MAX_SNAPSHOT_BYTES)
    }

    pub fn restore(owner: &str, bytes: &[u8]) -> Result<Self> {
        let owner = owner_digest(owner)?;
        let mut state: History = decode(bytes, MAX_SNAPSHOT_BYTES)?;
        if state.owner != owner {
            return Err(ChatError::WrongOwner);
        }
        if state.version != 1
            || state.conversations.len() > MAX_CONVERSATIONS
            || state.phrases.len() > MAX_PHRASES
            || state
                .phrases
                .iter()
                .any(|phrase| phrase.trim().is_empty() || units(phrase) > MAX_PHRASE_LENGTH)
            || !state.blank.messages.is_empty()
            || state.blank.pinned
            || state.blank.renamed
            || state
                .active_id
                .is_some_and(|id| !state.conversations.iter().any(|item| item.id == id))
        {
            return Err(ChatError::InvalidHistory);
        }
        let mut ids = BTreeSet::new();
        let mut seen = BTreeSet::new();
        Arc::make_mut(&mut state.phrases).retain(|phrase| seen.insert(phrase.clone()));
        validate(&state.blank, &mut ids)?;
        for item in &mut state.conversations {
            validate(item, &mut ids)?;
            // After a process restart nobody can finish an in-flight answer.
            // Preserve received text and do not enqueue another paid request.
            if let Some(last) = item.messages.last_mut()
                && last.status.busy()
            {
                last.status = Status::Canceled;
            }
        }
        Ok(Self::from_state(
            state,
            ids.last().copied().unwrap_or(0) + 1,
        ))
    }

    /// Same-account portable copy. No local image capability leaves the host.
    /// This explicit backup includes draft text and attached text files.
    pub fn export_json(&self, id: u64) -> Result<Vec<u8>> {
        let mut conversation = self.idle(id)?.clone();
        conversation.draft_images.clear();
        for message in &mut conversation.messages {
            if !message.images.is_empty() {
                message.images.clear();
                if !message.text.is_empty() {
                    message.text.push_str("\n\n");
                }
                message.text.push_str("[图片未随记录迁移]");
            }
        }
        validate(&conversation, &mut BTreeSet::new()).map_err(|_| ChatError::TooLarge)?;
        encode(
            &Transfer {
                version: 1,
                owner: self.state.owner,
                conversation,
            },
            MAX_EXPORT_BYTES,
        )
    }

    /// Validate first and always allocate fresh IDs. A selected backup cannot
    /// overwrite the target's existing chat, drafts or pending assistant slot.
    pub fn import_json(&mut self, bytes: &[u8], now_ms: i64) -> Result<u64> {
        valid_time(now_ms)?;
        let transfer: Transfer = decode(bytes, MAX_EXPORT_BYTES)?;
        if transfer.owner != self.state.owner {
            return Err(ChatError::WrongOwner);
        }
        let mut item = transfer.conversation;
        if transfer.version != 1
            || item.is_busy()
            || !item.draft_images.is_empty()
            || item.messages.iter().any(|m| !m.images.is_empty())
        {
            return Err(ChatError::InvalidHistory);
        }
        validate(&item, &mut BTreeSet::new())?;
        self.require_room()?;
        let previous_id = self.state.active_id;
        let id = self.allocate(1 + item.messages.len())?;
        item.id = id;
        for (index, message) in item.messages.iter_mut().enumerate() {
            message.id = id + index as u64 + 1;
        }
        self.state.conversations.insert(0, item);
        self.state.active_id = Some(id);
        // The incoming file and the existing snapshot can each fit their
        // limits while their merged result cannot be saved. Roll back before
        // invalidating the current selection's pending work in that case.
        if let Err(error) = self.snapshot() {
            self.state.conversations.remove(0);
            self.state.active_id = previous_id;
            self.next_id = id;
            return Err(error);
        }
        self.activate(Some(id));
        self.revision += 1;
        Ok(id)
    }

    /// A readable transcript excludes unsent text and all file contents.
    pub fn export_text(&self, id: u64) -> Result<String> {
        self.transcript(id, false)
    }

    pub fn export_markdown(&self, id: u64) -> Result<String> {
        self.transcript(id, true)
    }

    fn transcript(&self, id: u64, markdown: bool) -> Result<String> {
        let chat = self.idle(id)?;
        if chat.messages.is_empty() {
            return Err(ChatError::Empty);
        }
        let mut output = Output {
            bytes: Vec::new(),
            limit: MAX_EXPORT_BYTES,
        };
        output
            .render(chat, markdown)
            .map_err(|_| ChatError::TooLarge)?;
        String::from_utf8(output.bytes).map_err(|_| ChatError::InvalidHistory)
    }
}

impl Output {
    fn render(&mut self, chat: &Conversation, markdown: bool) -> io::Result<()> {
        if markdown {
            writeln!(self, "# 对话记录\n")?;
        }
        self.literal(&chat.title, markdown)?;
        for message in &chat.messages {
            let who = if message.role == Role::User {
                "我"
            } else {
                "AI"
            };
            let stamp = OffsetDateTime::from_unix_timestamp(message.created_at / 1000)
                .map_err(|_| io::ErrorKind::InvalidData)?;
            let heading = if markdown { "## " } else { "" };
            writeln!(
                self,
                "\n{heading}{who}（{:04}-{:02}-{:02} {:02}:{:02} UTC）",
                stamp.year(),
                stamp.month() as u8,
                stamp.day(),
                stamp.hour(),
                stamp.minute()
            )?;
            if markdown {
                writeln!(self)?;
            }
            if !message.text.is_empty() {
                self.literal(&message.text, markdown)?;
            }
            for file in &message.files {
                self.literal(&format!("附件：{}", file.name), markdown)?;
            }
            if !message.images.is_empty() {
                self.literal(
                    &format!("[{} 张图片，未包含在此文件中]", message.images.len()),
                    markdown,
                )?;
            }
            match message.status {
                Status::Error => self.literal("[回复失败]", markdown)?,
                Status::Canceled => self.literal("[已停止]", markdown)?,
                _ => {}
            }
        }
        Ok(())
    }

    // Only fixed headings are active Markdown. Treat every user-provided
    // line as literal text, including non-ASCII line separators and lone CR.
    fn literal(&mut self, value: &str, markdown: bool) -> io::Result<()> {
        let indent = if markdown { "    " } else { "" };
        let mut cr = false;
        self.write_all(indent.as_bytes())?;
        for c in privacy::redact(value).chars() {
            match c {
                '\n' if cr => {}
                '\n' | '\r' | '\u{85}' | '\u{2028}' | '\u{2029}' => write!(self, "\n{indent}")?,
                '\t' => self.write_all(b"\t")?,
                c if c.is_control() => self.write_all("\u{fffd}".as_bytes())?,
                c => self.write_all(c.encode_utf8(&mut [0; 4]).as_bytes())?,
            }
            cr = c == '\r';
        }
        writeln!(self)
    }
}
