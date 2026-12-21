//! Bridge from the account switch selection to the isolated CLI profiles.
//! The old host is used only to inspect potential targets. A new host always
//! takes its own login permit. Neither the selection nor reports contain a
//! credential or retain the previous account's authorization.
use crate::{Failure as AccountFailure, installation::Installation, provision::Problem};
use std::{
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};
use xingmang_cli_config::{
    TOOLS,
    managed::{ManagedError, replacement},
    post_install::{Scope, Status},
    switch_sync::{Failure, Host, Profile, ReadBack, Running, Target},
};
use xingmang_install_core::Tool;
mod clients;
pub use clients::{ClientLinks, ClientStatus};

#[cfg(test)]
mod tests;

/// The caller supplies the current login generation, verified installation
/// state and optional running state of its preview workspace. These callbacks
/// must be non-blocking and must not open a profile or acquire its transaction
/// lock. Unknown installations, cached results and failed scans are not proof.
pub trait PreviewChecks: Sync {
    fn client_running(&self, _client: xingmang_cli_config::Destination) -> Running {
        Running::Unavailable
    }
    fn scope(&self) -> Option<Scope>;
    fn installed(&self, entry: Tool) -> Status;
    fn running(&self, _entry: Tool) -> Running {
        Running::Unavailable
    }
}

pub struct SwitchHost<'a> {
    clients: Option<&'a ClientLinks>,
    permit: &'a Installation,
    base: &'a Path,
    captured: Scope,
    checks: &'a dyn PreviewChecks,
    stop: &'a AtomicBool,
    stale: AtomicBool,
}

impl Installation {
    /// Only for the application's isolated preview root. The host does not
    /// discover system installations, home directories or external clients.
    pub fn switch_host<'a>(
        &'a self,
        base: &'a Path,
        scope: Scope,
        checks: &'a dyn PreviewChecks,
        stop: &'a AtomicBool,
    ) -> Result<SwitchHost<'a>, Failure> {
        if !base.is_absolute() {
            return Err(Failure::Unavailable);
        }
        let host = SwitchHost {
            clients: None,
            permit: self,
            base,
            captured: scope,
            checks,
            stop,
            stale: AtomicBool::new(false),
        };
        host.require_scope(scope)?;
        Ok(host)
    }
}

fn supported(entry: Tool) -> bool {
    TOOLS.contains(&entry) || entry == Tool::CodexDesktop
}

fn problem(error: Problem) -> Failure {
    match error {
        Problem::Account(
            AccountFailure::Stale | AccountFailure::WrongRealm | AccountFailure::SessionLost,
        )
        | Problem::Selection(ManagedError::AccountChanged) => Failure::AccountChanged,
        Problem::Selection(ManagedError::Expired) => Failure::Expired,
        Problem::Replacement => Failure::Changed,
        _ => Failure::Credential,
    }
}

impl SwitchHost<'_> {
    fn require_scope(&self, scope: Scope) -> Result<(), Failure> {
        if self.scope() != Some(scope) {
            return Err(Failure::AccountChanged);
        }
        Ok(())
    }
    fn verify(&self, target: &Target) -> Result<(), Failure> {
        self.require_scope(target.scope())?;
        let entry = target.entry();
        if !target.matches_base(self.base)
            || !TOOLS.contains(&target.tool())
            || (entry != target.tool()
                && !(entry == Tool::CodexDesktop && target.tool() == Tool::Codex))
        {
            return Err(Failure::Changed);
        }
        if self.installed(entry) != Status::Verified {
            return Err(Failure::Unavailable);
        }
        if !target.current() {
            return Err(Failure::Changed);
        }
        self.require_scope(target.scope())
    }
}

impl Host for SwitchHost<'_> {
    fn follow(&self, update: &xingmang_cli_config::switch_sync::follow::Update<'_>) {
        self.notify_clients(update);
    }

    fn scope(&self) -> Option<Scope> {
        if self.stale.load(Ordering::Acquire)
            || self.stop.load(Ordering::Acquire)
            || !self.permit.current()
            || self.permit.account() != self.captured.account
            || self.checks.scope() != Some(self.captured)
        {
            // Once the login changed this host cannot be revived by a later
            // sign-in of the same user or by resetting a cancellation flag.
            self.stale.store(true, Ordering::Release);
            return None;
        }
        Some(self.captured)
    }

    fn installed(&self, entry: Tool) -> Status {
        if !supported(entry) || self.scope().is_none() {
            return Status::Untrusted;
        }
        let status = self.checks.installed(entry);
        if self.scope().is_some() {
            status
        } else {
            Status::Untrusted
        }
    }

    fn running(&self, entry: Tool) -> Running {
        if !supported(entry) || self.scope().is_none() {
            return Running::Unavailable;
        }
        let running = self.checks.running(entry);
        if self.scope().is_some() {
            running
        } else {
            Running::Unavailable
        }
    }

    fn profile(&self, tool: Tool, previous: Scope) -> Result<Profile, Failure> {
        self.require_scope(self.captured)?;
        if !TOOLS.contains(&tool) {
            return Err(Failure::Unavailable);
        }
        let registry = &self.permit.provisioning;
        if previous == self.captured
            && let Some(id) = registry
                .key_source(self.base, previous, tool)
                .map_err(|_| Failure::Changed)?
                .1
            && !registry.key_current(id)
        {
            return Err(Failure::Changed);
        }
        let profile = Profile::inspect(self.base, tool, previous, registry.ownership())?;
        self.require_scope(self.captured)?;
        Ok(profile)
    }

    fn apply(&self, target: Target) -> Result<ReadBack, Failure> {
        self.verify(&target)?;
        let scope = target.scope();
        let tool = target.tool();
        let entry = target.entry();
        let pending =
            replacement::get(self.base, scope.account, tool).map_err(|_| Failure::Changed)?;
        if pending.is_some_and(|record| {
            record
                .limits
                .expires_at
                .is_some_and(|end| end <= crate::now() / 1000)
        }) {
            return Err(Failure::Expired);
        }
        let material = self
            .permit
            .switch_material(
                self.base,
                scope,
                tool,
                target.preferred_model(),
                self.stop,
                || self.verify(&target).is_ok(),
            )
            .map_err(|e| self.verify(&target).err().unwrap_or_else(|| problem(e)))?;
        self.verify(&target)?;
        let id = material.key_id.ok_or(Failure::Credential)?;
        let registry = &self.permit.provisioning;
        // Target::apply verifies the original pin and commits with read-back.
        // Inside the transaction only consult in-memory state, not the files.
        let current = || {
            self.scope() == Some(scope)
                && self.installed(entry) == Status::Verified
                && registry.key_current(id)
        };
        if !current() {
            return Err(Failure::Changed);
        }
        let result = target.apply(registry.ownership(), self.permit.line(), material, current)?;
        self.require_scope(scope)?;
        if !current() {
            return Err(Failure::ReadBack);
        }
        registry
            .complete_replacement(self.base, scope, tool, id)
            .map_err(|_| Failure::ReadBack)?;
        self.require_scope(scope)?;
        Ok(result)
    }
}
