//! Readers for existing Electron records. The host supplies bounded bytes.
//! Never infer a local account from a portable export, read paths from it,
//! replay a request or remove migration sources from this layer.

use super::*;
use std::collections::{BTreeMap, BTreeSet};

mod load;
mod merge;
mod original;
mod recover;

#[cfg(test)]
mod tests;

pub use load::{
    HistorySource, HistorySources, LoadedHistory, UnreadableConversation, UnreadableReason,
};

/// Electron's data-transfer.json and history file limits. The merged native
/// workspace must also fit MAX_SNAPSHOT_BYTES before it can replace live state.
pub const MAX_TRANSFER_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_HISTORY_TOTAL_BYTES: usize = 256 * 1024 * 1024;

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct ImportReport {
    pub added: usize,
    pub updated: usize,
    pub skipped: usize,
    pub phrases_added: usize,
    pub phrases_existing: usize,
    pub phrases_skipped: usize,
}

/// Opaque candidate. Keep this off the filesystem until apply_import accepts it.
#[must_use]
pub struct PendingImport {
    session: Arc<()>,
    page: Option<Arc<()>>,
    phrases: Arc<Vec<String>>,
    revision: u64,
    candidate: History,
    next_id: u64,
    report: ImportReport,
}

impl PendingImport {
    pub fn report(&self) -> ImportReport {
        self.report
    }
}

/// This may contain personal text even after automatic redaction. Only use
/// file_name as a suggestion in a native save dialog, never as a path.
pub struct ConversationExport {
    pub file_name: String,
    pub text: String,
}

impl Workspace {
    /// Only for a user-selected xingmang-data-transfer v1 package. These
    /// original exports have no owner and can be moved between machines.
    /// Use load_history for account-bound local files instead.
    pub fn import_transfer(&mut self, bytes: &[u8]) -> Result<ImportReport> {
        let pending = self.import_transfer_job()(bytes)?;
        self.apply_import(pending)
    }

    /// Capture shared handles before a file dialog or background read. Parsing,
    /// merging, validation and the final size check all happen on the worker.
    pub fn import_transfer_job(
        &self,
    ) -> impl FnOnce(&[u8]) -> Result<PendingImport> + Send + 'static + use<> {
        let session = self.session.clone();
        let page = self.page.clone();
        let revision = self.revision;
        let state = self.state.clone();
        let next_id = self.next_id;
        move |bytes| {
            let phrases = state.phrases.clone();
            let mut work = Self::from_state(state, next_id);
            if work.busy_count() != 0 {
                return Err(ChatError::Busy);
            }
            work.revision = revision;
            let report = merge::transfer(&mut work, bytes)?;
            work.snapshot()?;
            Ok(PendingImport {
                session,
                page,
                phrases,
                revision,
                candidate: work.state,
                next_id: work.next_id,
                report,
            })
        }
    }

    /// Commit once, without replacing the user's current selection. A phrase
    /// edit or page switch need not increase the transcript's revision.
    pub fn apply_import(&mut self, pending: PendingImport) -> Result<ImportReport> {
        let same_page = match (&self.page, &pending.page) {
            (Some(current), Some(old)) => Arc::ptr_eq(current, old),
            (None, None) => true,
            _ => false,
        };
        if !Arc::ptr_eq(&self.session, &pending.session)
            || !same_page
            || self.revision != pending.revision
            || !Arc::ptr_eq(&self.state.phrases, &pending.phrases)
            || self.state.active_id != pending.candidate.active_id
            || self.state.blank.id != pending.candidate.blank.id
        {
            return Err(ChatError::Stale);
        }
        let report = pending.report;
        if report.added + report.updated + report.phrases_added != 0 {
            self.state = pending.candidate;
            self.next_id = pending.next_id;
            self.revision += 1;
            self.activate(self.state.active_id);
        }
        Ok(report)
    }

    pub fn conversation_export(&self, id: u64) -> Result<ConversationExport> {
        let title = &self.idle(id)?.title;
        let text = self.export_text(id)?;
        Ok(ConversationExport {
            file_name: file_name(title),
            text,
        })
    }

    pub fn conversation_export_job(
        &self,
        id: u64,
    ) -> impl FnOnce() -> Result<ConversationExport> + Send + 'static + use<> {
        let state = self.state.clone();
        let next_id = self.next_id;
        move || Self::from_state(state, next_id).conversation_export(id)
    }
}

fn file_name(title: &str) -> String {
    let cleaned = privacy::redact(title)
        .replace(|c: char| c.is_control() || "<>:\"/\\|?*".contains(c), " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let base = clip_units(&cleaned, 60).trim_end_matches([' ', '.']);
    let stem = base
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.starts_with("COM") || stem.starts_with("LPT"))
            && matches!(
                &stem[3..],
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            );
    if base.is_empty() || reserved {
        return "星芒聊天记录.txt".to_owned();
    }
    format!("{base}.txt")
}
