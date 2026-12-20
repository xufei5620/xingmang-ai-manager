use super::*;

fn same_draft(a: &Conversation, b: &Conversation) -> bool {
    a.draft == b.draft
        && a.system_prompt == b.system_prompt
        && a.draft_images == b.draft_images
        && a.draft_files.len() == b.draft_files.len()
        && a.draft_files
            .iter()
            .zip(&b.draft_files)
            .all(|(a, b)| a.name == b.name && a.text == b.text && a.truncated == b.truncated)
}

impl LoadedHistory {
    /// After a previously unreadable index is repaired, include any work made
    /// in the temporary session before replacing it. An error leaves both the
    /// recovered copy and the active session intact. Do not autosave an empty
    /// replacement while an authoritative index is unreadable.
    pub fn merge_session(&mut self, session: &Workspace) -> Result<()> {
        if session.state.owner != self.workspace.state.owner {
            return Err(ChatError::WrongOwner);
        }
        if session.busy_count() != 0 || self.workspace.busy_count() != 0 {
            return Err(ChatError::Busy);
        }
        let mut work = Workspace::from_state(self.workspace.state.clone(), self.workspace.next_id);
        let typed = session.state.blank.has_draft();
        let separate = typed
            && work.state.blank.has_draft()
            && !same_draft(&work.state.blank, &session.state.blank);
        if session.conversations().len() + work.conversations().len() + usize::from(separate)
            > MAX_CONVERSATIONS
        {
            return Err(ChatError::Capacity);
        }

        let mut added = Vec::new();
        if typed || !session.conversations().is_empty() {
            work.state.active_id = None;
        }
        for row in session.conversations() {
            let mut new = row.clone();
            merge::assign(&mut work, &mut new)?;
            new.revision = 0;
            if session.state.active_id == Some(row.id) {
                work.state.active_id = Some(new.id);
            }
            added.push(new);
        }
        if typed {
            let mut blank = session.state.blank.clone();
            blank.id = work.allocate(1)?;
            blank.revision = 0;
            let mut previous = std::mem::replace(&mut work.state.blank, blank);
            if separate {
                if previous.title == NEW_CHAT {
                    let source = if previous.draft.trim().is_empty() {
                        previous
                            .draft_files
                            .first()
                            .map_or(NEW_CHAT, |file| &file.name)
                    } else {
                        &previous.draft
                    };
                    previous.title = title_of(source, 32);
                }
                added.push(previous);
            }
        }
        added.append(&mut work.state.conversations);
        work.state.conversations = added;
        for phrase in session.phrases().iter().rev() {
            work.save_phrase(phrase)?;
        }
        work.snapshot()?;
        self.workspace = work;
        Ok(())
    }
}
