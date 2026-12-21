//! An external client follows only the CLI that it explicitly borrowed
//! from. The host keeps these opaque pins in memory, never the old secret.
//! This module does not discover, stop, restart or monitor any application.
use super::{Failure, Profile, ReadBack, Running, Scope, Tool, profile::Pin};
use crate::{
    Destination, PreparedFiles,
    auto_apply::{Ownership, launch},
    post_install::Credential,
};
use std::path::{Path, PathBuf};
use xingmang_route_policy::Line;
use xingmang_storage::profile_tx::SnapshotPin;

/// A short-lived proof produced only for a verified same-site change.
pub struct Update<'a> {
    pub(super) previous: Scope,
    pub(super) expected: Scope,
    pub(super) before: &'a Profile,
    pub(super) after: &'a ReadBack,
}

impl Update<'_> {
    pub fn tool(&self) -> Tool {
        self.before.tool
    }

    pub fn scope(&self) -> Scope {
        self.expected
    }
}

pub struct Borrowed {
    base: PathBuf,
    client: Destination,
    profile: Tool,
    scope: Scope,
    line: Line,
    model: String,
    cli_pin: Box<SnapshotPin>,
    client_pin: Box<SnapshotPin>,
}

impl Borrowed {
    /// Record an explicit "use this tool's key" choice immediately after
    /// saving the isolated client. A manually entered key, even one with
    /// identical bytes, must never be recorded as Configured.
    pub fn capture(
        base: &Path,
        client: Destination,
        credential: Credential,
        model: &str,
        scope: Scope,
        owner: &Ownership,
    ) -> Result<Self, Failure> {
        let Credential::Configured(profile) = credential else {
            return Err(Failure::Unavailable);
        };
        if !crate::TOOLS.contains(&profile)
            || !matches!(client.tool, Tool::ClaudeDesktop | Tool::WorkBuddy)
        {
            return Err(Failure::Unavailable);
        }
        let cli = launch::capture(base, profile, scope, owner).map_err(|_| Failure::Changed)?;
        let files = crate::store(base, profile)
            .and_then(|store| store.snapshot())
            .map_err(|_| Failure::Changed)?;
        let pin = files.pin();
        if cli.pin() != &pin {
            return Err(Failure::Changed);
        }
        let key = launch::read_key(&files, profile).ok_or(Failure::Changed)?;
        // An unchanged preview proves the selected credential, model, relay
        // and ownership marker all match. It also rejects any normalization
        // which would alter another setting in a later key-only update.
        for line in [Line::Primary, Line::Direct] {
            let plan = crate::prepare(base, client, scope.account.realm(), line, &key, Some(model))
                .map_err(|_| Failure::Changed)?;
            if plan.unchanged() {
                return Ok(Self {
                    base: base.to_owned(),
                    client,
                    profile,
                    scope,
                    line,
                    model: model.to_owned(),
                    cli_pin: Box::new(pin),
                    client_pin: Box::new(plan.expected.pin()),
                });
            }
        }
        Err(Failure::Changed)
    }

    pub fn tool(&self) -> Tool {
        self.profile
    }

    /// Match both the borrowed profile and the exact replacement, never a
    /// different credential subsequently selected by this same account.
    pub fn pending(self, update: &Update<'_>) -> Result<Pending, Failure> {
        let (Pin::Isolated(before), Pin::Isolated(after)) = (&update.before.pin, &update.after.pin)
        else {
            return Err(Failure::Changed);
        };
        if update.previous != self.scope
            || update.expected.account.realm() != self.scope.account.realm()
            || update.tool() != self.profile
            || self.cli_pin != *before
        {
            return Err(Failure::Changed);
        }
        let next = crate::store(&self.base, self.profile)
            .and_then(|store| store.snapshot())
            .map_err(|_| Failure::Changed)?
            .pin();
        if next != **after {
            return Err(Failure::Changed);
        }
        Ok(Pending {
            loan: self,
            scope: update.expected,
            next: Box::new(next),
        })
    }
}

pub struct Pending {
    loan: Borrowed,
    scope: Scope,
    next: Box<SnapshotPin>,
}

/// The host may retain a deferred job until the client closes. Dropping
/// it, signing out or editing either profile invalidates authorization.
pub enum Progress {
    Deferred(Pending),
    Verified(Borrowed),
}

impl Pending {
    pub fn client(&self) -> Destination {
        self.loan.client
    }

    /// Keep the tool and client serialized while this method runs. The
    /// callbacks must consult live session and process state without taking
    /// either profile lock. Only a confirmed exit permits a client write.
    pub fn resume(
        self,
        owner: &Ownership,
        active: impl Fn() -> Option<Scope>,
        running: impl Fn() -> Running,
    ) -> Result<Progress, Failure> {
        let scope = self.scope;
        let loan = &self.loan;
        if active() != Some(scope) {
            return Err(Failure::AccountChanged);
        }
        if running() != Running::Closed {
            return Ok(Progress::Deferred(self));
        }
        let cli = launch::capture(&loan.base, loan.profile, scope, owner)
            .map_err(|_| Failure::Changed)?;
        let files = crate::store(&loan.base, loan.profile)
            .and_then(|store| store.snapshot())
            .map_err(|_| Failure::Changed)?;
        if *self.next != files.pin() || cli.pin() != self.next.as_ref() {
            return Err(Failure::Changed);
        }
        let key = launch::read_key(&files, loan.profile).ok_or(Failure::Changed)?;
        let plan = crate::prepare(
            &loan.base,
            loan.client,
            scope.account.realm(),
            loan.line,
            &key,
            Some(&loan.model),
        )
        .map_err(|_| Failure::Changed)?;
        if plan.expected.pin() != *loan.client_pin {
            return Err(Failure::Changed);
        }
        let live = || active() == Some(scope) && running() == Running::Closed;
        if !live() || cli.still_owned(scope, owner).is_err() {
            return Err(Failure::Changed);
        }
        if !plan.unchanged() {
            match &plan.files {
                PreparedFiles::ClaudeDesktop(files) => {
                    plan.store
                        .commit_desktop_gateway_if(&plan.expected, &files.gateway, live)
                }
                PreparedFiles::Settings { .. } if loan.client.tool == Tool::WorkBuddy => {
                    plan.save_settings(live)
                }
                _ => return Err(Failure::Unavailable),
            }
            .map_err(|_| Failure::Write)?;
        }
        let after = plan.store.snapshot().map_err(|_| Failure::ReadBack)?;
        if !plan.files.matches(&after)
            || active() != Some(scope)
            || cli.still_owned(scope, owner).is_err()
        {
            return Err(Failure::ReadBack);
        }
        Ok(Progress::Verified(Borrowed {
            scope,
            cli_pin: self.next,
            client_pin: Box::new(after.pin()),
            ..self.loan
        }))
    }
}
