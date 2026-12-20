use super::attachments::prompt_length;
use super::context::{PreparedInput, UserInput};
use super::*;

/// Only the workspace that opened this turn can accept its events. Message IDs
/// are unique within an instance, including after deleting or importing rows.
#[derive(Clone)]
pub struct Request {
    session: Arc<()>,
    conversation_id: u64,
    message_id: u64,
    image: bool,
    input: Arc<PreparedInput>,
}

impl fmt::Debug for Request {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Request")
            .field("image", &self.image)
            .field("usage", &self.input.usage)
            .finish_non_exhaustive()
    }
}

impl Request {
    pub fn messages(&self) -> &[ContextMessage] {
        &self.input.messages
    }
    pub fn parameters(&self) -> &Parameters {
        &self.input.parameters
    }
    pub fn usage(&self) -> ContextUsage {
        self.input.usage
    }
    pub fn group(&self) -> &str {
        &self.input.group
    }
    pub fn model(&self) -> &str {
        &self.input.model
    }
    pub fn is_image(&self) -> bool {
        self.image
    }

    pub fn conversation_id(&self) -> u64 {
        self.conversation_id
    }

    pub fn message_id(&self) -> u64 {
        self.message_id
    }
}

#[derive(Debug)]
pub struct ModelRequest(Arc<()>);

pub(super) fn valid_model(group: &str, model: &str) -> bool {
    [group, model].iter().all(|s| {
        !s.trim().is_empty()
            && s.encode_utf16().count() <= 128
            && !s.chars().any(char::is_control)
            && !s.contains("://")
            && privacy::redact(s) == *s
    })
}

pub(super) fn valid_images(images: &[String]) -> bool {
    images.len() <= MAX_IMAGES
        && images.iter().enumerate().all(|(index, id)| {
            id.len() == 43
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
                && !images[..index].contains(id)
        })
}

pub(super) fn validate_files(files: &[TextFile]) -> Result<()> {
    if files.len() > MAX_FILES
        || files
            .iter()
            .map(|f| f.text.encode_utf16().count())
            .sum::<usize>()
            > MAX_FILE_TEXT
    {
        return Err(ChatError::TooLarge);
    }
    for file in files {
        if !attachments::valid_name(&file.name) || file.text.contains('\0') {
            return Err(ChatError::InvalidInput);
        }
    }
    Ok(())
}

impl Workspace {
    /// Start a lookup for the current selection. A later lookup or a manual
    /// choice supersedes it, even when returning to the same conversation.
    pub fn begin_model_request(&mut self) -> ModelRequest {
        let request = Arc::new(());
        self.model_request = Some(request.clone());
        ModelRequest(request)
    }

    pub fn apply_model(&mut self, request: &ModelRequest, group: &str, model: &str) -> Result<()> {
        if !self
            .model_request
            .as_ref()
            .is_some_and(|r| Arc::ptr_eq(r, &request.0))
        {
            return Err(ChatError::Stale);
        }
        self.set_model(group, model)
    }

    pub fn set_model(&mut self, group: &str, model: &str) -> Result<()> {
        if !valid_model(group, model) {
            return Err(ChatError::InvalidInput);
        }
        self.model_request = None;
        let item = self.edit(self.active().id)?;
        item.group = group.to_owned();
        item.model = model.to_owned();
        Ok(())
    }

    pub fn set_draft_files(&mut self, files: Vec<TextFile>) -> Result<()> {
        validate_files(&files)?;
        if prompt_length(&self.active().draft, &files) > MAX_PROMPT {
            return Err(ChatError::TooLarge);
        }
        self.edit(self.active().id)?.draft_files = files;
        Ok(())
    }

    pub fn set_draft_images(&mut self, images: &[String]) -> Result<()> {
        if !valid_images(images) {
            return Err(ChatError::InvalidInput);
        }
        self.edit(self.active().id)?.draft_images = images.to_vec();
        Ok(())
    }

    /// Record a user message and reserve the assistant slot. The host decides
    /// whether to dispatch work and owns any account/billing checks.
    pub fn begin_reply(&mut self, now_ms: i64) -> Result<Request> {
        self.begin_reply_with_vision(now_ms, true)
    }

    /// The capability comes from the caller's catalog, not model-name guesses.
    pub fn begin_reply_with_vision(&mut self, now_ms: i64, vision: bool) -> Result<Request> {
        self.begin(now_ms, false, vision, None)
    }

    pub fn begin_image_reply(&mut self, now_ms: i64) -> Result<Request> {
        self.begin(now_ms, true, true, None)
    }

    /// Call after confirming replacement of this message and the following
    /// turns. Validate all limits before modifying the original transcript.
    pub fn begin_edited_reply(
        &mut self,
        message_id: u64,
        text: &str,
        now_ms: i64,
    ) -> Result<Request> {
        self.begin(now_ms, false, true, Some((message_id, text)))
    }

    pub fn busy_count(&self) -> usize {
        self.conversations().iter().filter(|c| c.is_busy()).count()
    }

    fn begin(
        &mut self,
        now_ms: i64,
        image: bool,
        vision: bool,
        edit: Option<(u64, &str)>,
    ) -> Result<Request> {
        valid_time(now_ms)?;
        let current = self.active();
        if current.is_busy() {
            return Err(ChatError::Busy);
        }
        if self.busy_count() >= MAX_PARALLEL_REPLIES {
            return Err(ChatError::ParallelLimit);
        }
        let (cut_at, prompt, files, images) = if let Some((id, text)) = edit {
            let index = current
                .messages
                .iter()
                .position(|m| m.role == Role::User && m.id == id)
                .ok_or(ChatError::NotFound)?;
            let user = &current.messages[index];
            (index, text.trim(), &user.files, &user.images)
        } else {
            (
                current.messages.len(),
                current.draft.trim(),
                &current.draft_files,
                &current.draft_images,
            )
        };
        if prompt.is_empty() && (image || files.is_empty() && images.is_empty()) {
            return Err(ChatError::Empty);
        }
        if image && !files.is_empty() {
            return Err(ChatError::InvalidInput);
        }
        if prompt_length(prompt, files) > MAX_PROMPT {
            return Err(ChatError::TooLarge);
        }
        let input = current.prepare_input(
            &current.messages[..cut_at],
            UserInput {
                text: prompt,
                files,
                images,
            },
            image,
            vision,
        )?;
        let prompt = prompt.to_owned();
        let conversation_id = current.id;
        let promote = self.state.active_id.is_none();
        if promote {
            self.require_room()?;
        }
        let message_id = if edit.is_some() {
            self.allocate(1)?
        } else {
            self.allocate(if promote { 3 } else { 2 })? + 1
        };
        if promote {
            self.promote_blank(message_id + 1, now_ms);
            self.activate(Some(conversation_id));
        }
        let item = self.edit(conversation_id)?;
        if item.messages.is_empty() && !item.renamed {
            let source = if !prompt.is_empty() {
                &prompt
            } else if let Some(file) = item.draft_files.first() {
                &file.name
            } else {
                "图片提问"
            };
            item.title = title_of(source, 32);
        }
        item.updated_at = now_ms;
        if edit.is_some() {
            item.messages.truncate(cut_at + 1);
            item.messages[cut_at].text = prompt;
        } else {
            item.draft.clear();
            item.messages.push(
                ChatMessageData {
                    id: message_id - 1,
                    source: None,
                    role: Role::User,
                    text: prompt,
                    reasoning: String::new(),
                    files: std::mem::take(&mut item.draft_files),
                    images: std::mem::take(&mut item.draft_images),
                    status: Status::Complete,
                    created_at: now_ms,
                }
                .into(),
            );
        }
        item.messages.push(
            ChatMessageData {
                id: message_id,
                source: None,
                role: Role::Assistant,
                text: String::new(),
                reasoning: String::new(),
                files: Vec::new(),
                images: Vec::new(),
                status: Status::Pending,
                created_at: now_ms,
            }
            .into(),
        );
        Ok(Request {
            session: self.session.clone(),
            conversation_id,
            message_id,
            image,
            input: Arc::new(input),
        })
    }

    fn pending(&self, request: &Request) -> Result<&ChatMessage> {
        if !Arc::ptr_eq(&self.session, &request.session) {
            return Err(ChatError::Stale);
        }
        self.find(request.conversation_id)
            .and_then(|item| item.messages.last())
            .filter(|m| m.id == request.message_id && m.role == Role::Assistant && m.status.busy())
            .ok_or(ChatError::Stale)
    }

    fn reply_mut(&mut self, request: &Request, now_ms: Option<i64>) -> Result<&mut ChatMessage> {
        self.pending(request)?;
        if let Some(now) = now_ms {
            valid_time(now)?;
        }
        let item = self.edit(request.conversation_id)?;
        if let Some(now) = now_ms {
            item.updated_at = now;
        }
        item.messages.last_mut().ok_or(ChatError::Stale)
    }

    pub fn push_delta(&mut self, request: &Request, delta: &str) -> Result<()> {
        self.push_part(request, delta, false)
    }

    pub fn push_reasoning(&mut self, request: &Request, delta: &str) -> Result<()> {
        self.push_part(request, delta, true)
    }

    fn push_part(&mut self, request: &Request, delta: &str, reasoning: bool) -> Result<()> {
        let message = self.pending(request)?;
        if request.image {
            return Err(ChatError::InvalidInput);
        }
        let used = if reasoning {
            message.reasoning.len()
        } else {
            message.text.len()
        };
        if delta.len() > MAX_REPLY_BYTES - used {
            return Err(ChatError::TooLarge);
        }
        let message = self.reply_mut(request, None)?;
        if reasoning {
            message.reasoning.push_str(delta);
        } else {
            message.text.push_str(delta);
        }
        message.status = Status::Streaming;
        Ok(())
    }

    /// Supply the complete text, or an empty string to keep accumulated deltas.
    pub fn finish_reply(&mut self, request: &Request, text: &str, now_ms: i64) -> Result<()> {
        if request.image {
            return Err(ChatError::InvalidInput);
        }
        if text.len() > MAX_REPLY_BYTES {
            return Err(ChatError::TooLarge);
        }
        let message = self.reply_mut(request, Some(now_ms))?;
        if !text.is_empty() {
            message.text = text.to_owned();
        }
        message.status = Status::Complete;
        Ok(())
    }

    pub fn finish_images(
        &mut self,
        request: &Request,
        images: &[String],
        now_ms: i64,
    ) -> Result<()> {
        self.pending(request)?;
        if !request.image || images.is_empty() || !valid_images(images) {
            return Err(ChatError::InvalidInput);
        }
        let message = self.reply_mut(request, Some(now_ms))?;
        message.images = images.to_vec();
        message.status = Status::Complete;
        Ok(())
    }

    pub fn cancel_reply(&mut self, request: &Request) -> Result<()> {
        self.reply_mut(request, None)?.status = Status::Canceled;
        Ok(())
    }

    /// Retain partial text, never an upstream error body or credentials.
    pub fn fail_reply(&mut self, request: &Request) -> Result<()> {
        self.reply_mut(request, None)?.status = Status::Error;
        Ok(())
    }
}
