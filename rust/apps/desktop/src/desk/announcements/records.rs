//! Only the service's bounded read markers may outlive a signed-in view.
//! Writes for a previous login finish against that login's own workspace slot.
use super::*;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};
use xingmang_storage::workspace_state::{self, Slot};

type Saved = Result<Option<Vec<u8>>, &'static str>;

#[derive(Default)]
pub(super) struct Records(HashMap<AccountId, Record>);

struct Record {
    state: ReadState,
    expected: Option<Vec<u8>>,
    blocked: bool,
    writing: bool,
}

pub(super) fn load(root: Option<&Path>, owner: AccountId) -> Saved {
    match root {
        None => Ok(None),
        Some(root) => workspace_state::load(root, Slot::Announcements(owner)),
    }
}

impl Records {
    pub(super) fn get(&self, owner: AccountId) -> Option<&ReadState> {
        self.0.get(&owner).map(|record| &record.state)
    }

    pub(super) fn state(&mut self, owner: AccountId) -> Option<&mut ReadState> {
        self.0.get_mut(&owner).map(|record| &mut record.state)
    }

    pub(super) fn init(&mut self, owner: AccountId, saved: Saved) {
        self.0.entry(owner).or_insert_with(|| {
            let error = saved.is_err();
            let expected = saved.unwrap_or_default();
            let raw = expected.as_deref().map(std::str::from_utf8).transpose();
            let valid = raw.is_ok();
            let state = ReadState::restore(owner, raw.ok().flatten());
            Record {
                blocked: error || !valid || !state.writable(),
                writing: false,
                state,
                expected,
            }
        });
    }

    pub(super) fn blocked(&self, owner: AccountId) -> bool {
        self.0.get(&owner).is_some_and(|record| record.blocked)
    }

    pub(super) fn saving(&self) -> bool {
        self.0.values().any(|record| record.writing)
    }

    // Re-read idle slots on the next login. An in-flight record is kept only
    // until its most recent change has reached disk, including rapid re-login.
    pub(super) fn retire(&mut self) {
        self.0.retain(|_, record| record.writing);
    }

    fn begin(&mut self, owner: AccountId) -> Option<Write> {
        let record = self.0.get_mut(&owner)?;
        if record.blocked || record.writing {
            return None;
        }
        let bytes = record.state.encode().into_bytes();
        if record.expected.as_deref() == Some(&bytes) {
            return None;
        }
        record.writing = true;
        Some(Write {
            owner,
            expected: record.expected.clone(),
            bytes,
        })
    }

    fn complete(&mut self, owner: AccountId, bytes: Vec<u8>, saved: bool) {
        if let Some(record) = self.0.get_mut(&owner) {
            record.writing = false;
            if saved {
                record.expected = Some(bytes);
            } else {
                // Never replace a corrupted file or a competing window's edit.
                record.blocked = true;
            }
        }
    }
}

struct Write {
    owner: AccountId,
    expected: Option<Vec<u8>>,
    bytes: Vec<u8>,
}

impl Write {
    fn perform(self, root: &Path) -> (Vec<u8>, bool) {
        let ok = workspace_state::replace(
            root,
            Slot::Announcements(self.owner),
            &self.bytes,
            self.expected.as_deref(),
        )
        .is_ok();
        (self.bytes, ok)
    }
}

impl Desk {
    pub(super) fn persist_announcements(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        // All practice sessions, including hidden-window checks, are ephemeral.
        if self.account.connected()
            && let Some(owner) = self.announcements.owner()
            && let Some(root) = self.announcement_root()
        {
            self.flush_announcement_record(owner, root, w, cx);
        }
    }

    fn flush_announcement_record(
        &mut self,
        owner: AccountId,
        root: PathBuf,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(write) = self.announcements.records.begin(owner) else {
            if self.announcements.owner() != Some(owner)
                && !self
                    .announcements
                    .records
                    .0
                    .get(&owner)
                    .is_some_and(|record| record.writing)
            {
                self.announcements.records.0.remove(&owner);
            }
            return;
        };
        cx.spawn_in(w, async move |this, cx| {
            let dir = root.clone();
            let (bytes, ok) = cx
                .background_executor()
                .spawn(async move { write.perform(&dir) })
                .await;
            let _ = this.update_in(cx, |desk, w, c| {
                desk.announcements.records.complete(owner, bytes, ok);
                desk.flush_announcement_record(owner, root, w, c);
                c.notify();
            });
        })
        .detach();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use xingmang_account_core::Realm;

    #[test]
    fn bad_or_unreadable_records_are_never_overwritten() {
        let owner = AccountId::new(Realm::Xingmang, 11).unwrap();
        for bytes in [
            Err("unavailable"),
            Ok(Some(vec![255])),
            Ok(Some(b"{".to_vec())),
        ] {
            let mut records = Records::default();
            records.init(owner, bytes);
            assert!(records.get(owner).is_some());
            assert!(records.blocked(owner));
            assert!(records.begin(owner).is_none());
        }
    }

    #[test]
    fn a_queued_change_uses_the_last_successful_bytes_in_its_own_account_slot() {
        let root = tempfile::tempdir().unwrap();
        let owner = AccountId::new(Realm::Xingmang, 8).unwrap();
        let other = AccountId::new(Realm::Legacy, 8).unwrap();
        let mut records = Records::default();
        records.init(owner, Ok(None));
        let write = records.begin(owner).unwrap();
        records.state(owner).unwrap().hide_bar(1_820_000_000_000);
        assert!(records.begin(owner).is_none());
        records.retire();
        assert!(records.saving());
        let (first, ok) = write.perform(root.path());
        assert!(ok);
        records.complete(owner, first.clone(), ok);
        let write = records.begin(owner).unwrap();
        assert_eq!(write.expected, Some(first));
        let (last, ok) = write.perform(root.path());
        assert!(ok);
        records.complete(owner, last.clone(), ok);
        assert_eq!(load(Some(root.path()), owner).unwrap(), Some(last));
        assert_eq!(load(Some(root.path()), other).unwrap(), None);
        assert!(records.begin(owner).is_none());
        assert!(!records.saving());
    }
}
