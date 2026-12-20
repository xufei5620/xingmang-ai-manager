//! This module belongs to auto_apply::ownership so that no API for granting
//! or transferring an arbitrary profile pin is exposed to the rest of the app.
use super::{Book, CHANGED, Ownership, Path, Result, Scope, SnapshotPin, Tool, store};
use crate::codex_prefs::{Locale, isolated};

impl Book {
    fn codex_revision(&self, scope: Scope, pin: &SnapshotPin) -> Result<Option<u64>> {
        match self.entries.iter().find(|e| e.tool == Tool::Codex) {
            None => Ok(None),
            Some(e) if e.scope == scope && &e.pin == pin => Ok(Some(e.revision)),
            Some(_) => Err(CHANGED),
        }
    }
}

impl Ownership {
    /// Save a preview-only language choice. Returns false for an unchanged
    /// profile. The caller must check the live session without profile I/O.
    pub fn apply_codex_locale(
        &self,
        base: &Path,
        scope: Scope,
        choice: Locale,
        current: impl Fn() -> bool,
    ) -> Result<bool> {
        if !current() {
            return Err(CHANGED);
        }
        let profile = store(base, Tool::CodexDesktop)?;
        let before = profile.snapshot()?;
        let pin = before.pin();
        let revision = self
            .0
            .lock()
            .map_err(|_| CHANGED)?
            .codex_revision(scope, &pin)?;
        // Never hold the book lock while acquiring the profile lock. Other
        // writers check ownership from inside a profile transaction too.
        let live = || {
            current()
                && self
                    .0
                    .lock()
                    .is_ok_and(|book| book.codex_revision(scope, &pin) == Ok(revision))
        };
        let after = isolated::apply(&profile, &before, choice, live)?;
        // A late session change can happen after a durable commit. Do not
        // report that the files were untouched once the write has completed.
        let conflict = if after.is_some() {
            crate::MISMATCH
        } else {
            CHANGED
        };
        if !current() {
            return Err(conflict);
        }
        let mut book = self.0.lock().map_err(|_| conflict)?;
        if book.codex_revision(scope, &pin) != Ok(revision) {
            return Err(conflict);
        }
        let Some(after) = after else {
            return Ok(false);
        };
        // A file with no verified association stays unowned. A verified one
        // keeps the same account, source, key ID and line. Old reviews expire.
        if let Some(previous) = revision {
            let serial = book.serial.checked_add(1).ok_or(conflict)?;
            let entry = book
                .entries
                .iter_mut()
                .find(|e| e.tool == Tool::Codex && e.revision == previous)
                .ok_or(conflict)?;
            entry.pin = after.pin();
            entry.revision = serial;
            book.serial = serial;
        }
        Ok(true)
    }
}
