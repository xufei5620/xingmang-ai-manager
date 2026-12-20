//! A writer always captures its own account and the bytes read from its slot.
//! Only one worker can replace that slot at a time. A last edit queued before
//! logout still goes to the old account, never to its successor.
use super::{AccountId, Realm, Workspace, now};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use xingmang_records::conversations::ChatError;
use xingmang_storage::workspace_state::{self, Slot};

#[derive(Clone)]
pub(super) struct Archive {
    base: PathBuf,
    account: AccountId,
}

impl Archive {
    pub(super) fn new(base: PathBuf, account: AccountId) -> Self {
        Self { base, account }
    }

    fn owner(&self) -> String {
        let site = match self.account.realm() {
            Realm::Xingmang => "xm-account",
            Realm::Legacy => "api-account",
        };
        format!("{site}:{}", self.account.user_id())
    }

    pub(super) fn load(self, previous: bool) -> Result<(Workspace, Option<Arc<Writer>>), String> {
        let slot = Slot::Conversation(self.account);
        let owner = self.owner();
        if previous {
            let bytes = workspace_state::read_previous(&self.base, slot)?
                .ok_or("暂时没有可以查看的上一份记录。")?;
            let workspace = Workspace::restore(&owner, &bytes).map_err(|e| e.to_string())?;
            return Ok((workspace, None));
        }
        let current = workspace_state::load(&self.base, slot)?;
        let workspace = match &current {
            Some(bytes) => Workspace::restore(&owner, bytes),
            None => Workspace::new(&owner, now()),
        }
        .map_err(|e| e.to_string())?;
        Ok((
            workspace,
            Some(Arc::new(Writer {
                archive: self,
                state: Mutex::new(Writes {
                    current,
                    ..Writes::default()
                }),
            })),
        ))
    }
}

type Snapshot = Box<dyn FnOnce() -> Result<Vec<u8>, ChatError> + Send>;

#[derive(Default)]
struct Writes {
    current: Option<Vec<u8>>,
    next: Option<Snapshot>,
    working: bool,
    failed: bool,
}

pub(super) struct Writer {
    archive: Archive,
    state: Mutex<Writes>,
}

impl Writer {
    /// Returns true only when the caller needs to start a worker. Replacing
    /// the queued closure coalesces edits even during a slow atomic write.
    pub(super) fn queue(&self, workspace: &Workspace, retry: bool) -> bool {
        let mut writes = self.state.lock().expect("chat writer lock");
        if writes.failed && !retry {
            return false;
        }
        writes.failed = false;
        writes.next = Some(Box::new(workspace.snapshot_job()));
        if writes.working {
            return false;
        }
        writes.working = true;
        true
    }

    /// Keep the lock out of both serialization and file I/O. The UI is free
    /// to queue an edit while either operation is in progress.
    pub(super) fn run(&self) -> Result<(), String> {
        loop {
            let (job, prior) = {
                let mut writes = self.state.lock().expect("chat writer lock");
                let Some(job) = writes.next.take() else {
                    writes.working = false;
                    return Ok(());
                };
                (job, writes.current.take())
            };
            let result = job().map_err(|e| e.to_string()).and_then(|bytes| {
                workspace_state::replace(
                    &self.archive.base,
                    Slot::Conversation(self.archive.account),
                    &bytes,
                    prior.as_deref(),
                )?;
                Ok(bytes)
            });
            let mut writes = self.state.lock().expect("chat writer lock");
            match result {
                Ok(bytes) => writes.current = Some(bytes),
                Err(error) => {
                    writes.current = prior;
                    writes.next = None;
                    writes.working = false;
                    writes.failed = true;
                    return Err(error);
                }
            }
        }
    }
}
