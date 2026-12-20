use super::*;

pub const MAX_PHRASES: usize = 30;
pub const MAX_PHRASE_LENGTH: usize = 2_000;
/// A separate local safety bound. Crossing the 40,000-unit send limit must
/// not silently remove the end of a pasted error log from the editor.
pub const MAX_DRAFT_BYTES: usize = 4 * 1024 * 1024;

/// Match the Electron and relay limits, expressed in UTF-16 code units.
pub(super) fn units(text: &str) -> usize {
    text.encode_utf16().count()
}

pub(super) fn clip_units(text: &str, max: usize) -> &str {
    let mut left = max;
    for (index, c) in text.char_indices() {
        if c.len_utf16() > left {
            return &text[..index];
        }
        left -= c.len_utf16();
    }
    text
}

pub(super) fn serialize_phrases<S: serde::Serializer>(
    items: &[String],
    serializer: S,
) -> std::result::Result<S::Ok, S::Error> {
    items
        .iter()
        .map(|s| privacy::redact(s))
        .collect::<Vec<_>>()
        .serialize(serializer)
}

impl Conversation {
    pub fn draft_length(&self) -> usize {
        attachments::prompt_length(self.draft.trim(), &self.draft_files)
    }

    pub fn draft_length_error(&self) -> Option<String> {
        let length = self.draft_length();
        (length > MAX_PROMPT)
            .then(|| format!("最多 {MAX_PROMPT} 字，当前 {length} 字，请删减后发送。"))
    }
}

impl Workspace {
    pub fn phrases(&self) -> &[String] {
        &self.state.phrases
    }

    pub fn save_phrase(&mut self, text: &str) -> Result<()> {
        let text = clip_units(text.trim(), MAX_PHRASE_LENGTH);
        if text.is_empty() {
            return Ok(());
        }
        let phrases = Arc::make_mut(&mut self.state.phrases);
        if let Some(index) = phrases.iter().position(|s| s == text) {
            phrases.remove(index);
        } else if phrases.len() >= MAX_PHRASES {
            return Err(ChatError::PhraseCapacity);
        }
        phrases.insert(0, text.to_owned());
        Ok(())
    }

    pub fn remove_phrase(&mut self, index: usize) -> Result<()> {
        if index >= self.state.phrases.len() {
            return Err(ChatError::NotFound);
        }
        Arc::make_mut(&mut self.state.phrases).remove(index);
        Ok(())
    }

    pub fn use_phrase(&mut self, index: usize, now_ms: i64) -> Result<()> {
        let phrase = self.phrases().get(index).ok_or(ChatError::NotFound)?;
        let draft = &self.active().draft;
        if units(draft) > MAX_PROMPT {
            return Err(ChatError::TooLarge);
        }
        let combined = if draft.trim().is_empty() {
            phrase.clone()
        } else {
            format!("{}\n{phrase}", draft.trim_end())
        };
        self.set_draft(clip_units(&combined, MAX_PROMPT), now_ms)
    }

    pub fn dismiss_length_notice(&mut self) -> Result<()> {
        self.edit(self.active().id)?.length_notice_dismissed = true;
        Ok(())
    }

    /// A continuation carries only the unsent material, never old messages.
    pub fn continue_in_new(&mut self, now_ms: i64) -> Result<()> {
        self.continue_with(None, now_ms)
    }

    /// The text of an edit belongs to its editor. Carrying it forward must
    /// not consume the different draft waiting in the original conversation.
    pub fn continue_edited_in_new(&mut self, text: &str, now_ms: i64) -> Result<()> {
        if text.len() > MAX_DRAFT_BYTES {
            return Err(ChatError::TooLarge);
        }
        self.continue_with(Some(text), now_ms)
    }

    fn continue_with(&mut self, edited: Option<&str>, now_ms: i64) -> Result<()> {
        valid_time(now_ms)?;
        self.require_room()?;
        let id = self.allocate(1)?;
        let mut next = Conversation::blank(id, now_ms);
        next.inherit_settings(self.active());
        if let Some(text) = edited {
            next.draft = text.to_owned();
        } else {
            let source = self.edit(self.active().id)?;
            next.draft = std::mem::take(&mut source.draft);
            next.draft_files = std::mem::take(&mut source.draft_files);
            next.draft_images = std::mem::take(&mut source.draft_images);
        }
        self.state.conversations.insert(0, next);
        self.activate(Some(id));
        self.revision += 1;
        Ok(())
    }
}
