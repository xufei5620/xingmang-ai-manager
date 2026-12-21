//! Optional, in-memory follow-up for clients that explicitly borrowed a
//! configured tool credential. A login change never licenses a manual key.
//! The app supplies actual process observations for its own preview; this
//! module does not poll a process, stop one, or open the system profile.
use super::*;
use std::{path::PathBuf, sync::Mutex};
use xingmang_cli_config::{
    Destination,
    post_install::{Choice, Credential, Source},
    switch_sync::follow::{Borrowed, Pending, Progress, Update},
};

pub struct ClientLinks {
    base: PathBuf,
    entries: Mutex<Vec<Record>>,
}

struct Record {
    client: Destination,
    profile: Tool,
    scope: Scope,
    stage: Stage,
}

enum Stage {
    Following(Borrowed),
    Waiting(Pending),
    Failed(Failure),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ClientStatus {
    Linked,
    Deferred,
    Failed(Failure),
}

impl Record {
    fn status(&self) -> ClientStatus {
        match self.stage {
            Stage::Following(_) => ClientStatus::Linked,
            Stage::Waiting(_) => ClientStatus::Deferred,
            Stage::Failed(error) => ClientStatus::Failed(error),
        }
    }
}

impl ClientLinks {
    pub fn new(base: &Path) -> Result<Self, Failure> {
        if !base.is_absolute() {
            return Err(Failure::Unavailable);
        }
        Ok(Self {
            base: base.to_owned(),
            entries: Mutex::default(),
        })
    }

    pub fn status(&self, client: Destination) -> Result<Option<ClientStatus>, Failure> {
        let entries = self.entries.try_lock().map_err(|_| Failure::Unavailable)?;
        Ok(entries
            .iter()
            .find(|record| record.client == client)
            .map(Record::status))
    }
}

impl<'a> SwitchHost<'a> {
    pub fn with_clients(mut self, links: &'a ClientLinks) -> Result<Self, Failure> {
        self.require_scope(self.captured)?;
        if links.base != self.base {
            return Err(Failure::Changed);
        }
        self.clients = Some(links);
        Ok(self)
    }

    /// The trusted save owner calls this only after actual read-back of the
    /// user's choice. A manual save explicitly forgets a prior borrowing even
    /// if its bytes happen to match. No credential is accepted as input.
    pub fn client_saved(
        &self,
        client: Destination,
        choice: Option<Choice>,
        model: &str,
    ) -> Result<(), Failure> {
        self.require_scope(self.captured)?;
        let links = self.clients.ok_or(Failure::Unavailable)?;
        let mut entries = links.entries.lock().map_err(|_| Failure::Unavailable)?;
        self.require_scope(self.captured)?;
        entries.retain(|row| row.client != client);
        let Some(choice) = choice else {
            return Ok(());
        };
        if choice.scope != self.captured {
            return Err(Failure::AccountChanged);
        }
        let Credential::Configured(profile) = choice.credential else {
            return Ok(());
        };
        let id = self.profile_key(profile)?;
        let loan = Borrowed::capture(
            self.base,
            client,
            choice.credential,
            model,
            choice.scope,
            self.permit.provisioning.ownership(),
        )?;
        self.require_scope(self.captured)?;
        if self.profile_key(profile)? != id {
            return Err(Failure::Changed);
        }
        entries.push(Record {
            client,
            profile,
            scope: self.captured,
            stage: Stage::Following(loan),
        });
        Ok(())
    }

    fn profile_key(&self, tool: Tool) -> Result<u64, Failure> {
        let book = &self.permit.provisioning;
        let (source, id) = book
            .key_source(self.base, self.captured, tool)
            .map_err(|_| Failure::Changed)?;
        if !matches!(source,Source::Managed(a)|Source::Matched(a) if a==self.captured.account) {
            return Err(Failure::Changed);
        }
        id.filter(|id| book.key_current(*id))
            .ok_or(Failure::Changed)
    }

    fn continue_follow(&self, profile: Tool, pending: Pending) -> Result<Stage, Failure> {
        self.require_scope(self.captured)?;
        let id = self.profile_key(profile)?;
        let client = pending.client();
        let registry = &self.permit.provisioning;
        let progress = pending.resume(
            registry.ownership(),
            || self.scope().filter(|_| registry.key_current(id)),
            || self.checks.client_running(client),
        )?;
        self.require_scope(self.captured)?;
        if !registry.key_current(id) {
            return Err(Failure::Changed);
        }
        Ok(match progress {
            Progress::Deferred(next) => Stage::Waiting(next),
            Progress::Verified(loan) => Stage::Following(loan),
        })
    }

    pub(super) fn notify_clients(&self, update: &Update<'_>) {
        let Some(links) = self.clients else {
            return;
        };
        if self.scope() != Some(update.scope()) {
            return;
        }
        let Ok(mut entries) = links.entries.lock() else {
            return;
        };
        for row in entries
            .iter_mut()
            .filter(|record| record.profile == update.tool())
        {
            if self.scope() != Some(update.scope()) {
                break;
            }
            let before = std::mem::replace(&mut row.stage, Stage::Failed(Failure::AccountChanged));
            let Stage::Following(loan) = before else {
                continue;
            };
            row.scope = update.scope();
            row.stage = loan
                .pending(update)
                .and_then(|job| self.continue_follow(row.profile, job))
                .unwrap_or_else(Stage::Failed);
        }
    }

    /// This is invoked explicitly after a process-state event. A deferral is
    /// never a successful save. The job remains bound to the switched login.
    pub fn resume_client(&self, client: Destination) -> Result<ClientStatus, Failure> {
        self.require_scope(self.captured)?;
        let links = self.clients.ok_or(Failure::Unavailable)?;
        let mut entries = links.entries.lock().map_err(|_| Failure::Unavailable)?;
        let row = entries
            .iter_mut()
            .find(|row| row.client == client)
            .ok_or(Failure::Unavailable)?;
        if row.scope != self.captured {
            return Err(Failure::AccountChanged);
        }
        if matches!(row.stage, Stage::Waiting(_)) {
            let Stage::Waiting(pending) =
                std::mem::replace(&mut row.stage, Stage::Failed(Failure::Changed))
            else {
                return Err(Failure::Changed);
            };
            row.stage = self
                .continue_follow(row.profile, pending)
                .unwrap_or_else(Stage::Failed);
        }
        Ok(row.status())
    }
}
