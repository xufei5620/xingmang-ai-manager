use super::{Failure, Reason, Scope, Source, Tool};
use crate::{
    auto_apply::{self, Material, Ownership, launch},
    post_install,
};
use std::path::{Path, PathBuf};
use xingmang_route_policy::Line;
use xingmang_storage::profile_tx::SnapshotPin;

#[derive(Eq, PartialEq)]
pub(super) enum Pin {
    Isolated(Box<SnapshotPin>),
    Sample(u64),
}

/// Store only a checked model and an opaque version pin. In particular,
/// never retain a copy of the old credential between sessions.
pub struct Profile {
    pub(super) tool: Tool,
    pub(super) source: Source,
    pub(super) model: Option<String>,
    pub(super) pin: Pin,
    pub(super) base: Option<PathBuf>,
}

impl Profile {
    /// Inspect one canonical profile in the isolated workbench. A manual
    /// credential requires the exact same relay checks as an owned one.
    pub fn inspect(
        base: &Path,
        tool: Tool,
        previous: Scope,
        owner: &Ownership,
    ) -> Result<Self, Failure> {
        if !crate::TOOLS.contains(&tool) {
            return Err(Failure::Unavailable);
        }
        let store = crate::store(base, tool).map_err(|_| Failure::Unavailable)?;
        let files = store.snapshot().map_err(|_| Failure::Unavailable)?;
        let model = [Line::Primary, Line::Direct]
            .into_iter()
            .find_map(|line| launch::verified_model(&files, tool, previous.account.realm(), line));
        let source = if model.is_some() {
            let (source, _) = owner
                .replacement_source(base, previous, tool)
                .map_err(|_| Failure::Unavailable)?;
            if store.snapshot().map_err(|_| Failure::Unavailable)? != files {
                return Err(Failure::Changed);
            }
            source
        } else if tool == Tool::Codex
            && files.auth().is_some_and(|auth| {
                crate::claude::parse_json(auth).is_ok_and(|v| {
                    v.get("tokens").is_some() || v["auth_mode"].as_str() == Some("chatgpt")
                })
            })
        {
            Source::Official
        } else if files.main().is_none() {
            Source::Missing
        } else {
            Source::Changed
        };
        Ok(Self {
            tool,
            source,
            model,
            pin: Pin::Isolated(Box::new(files.pin())),
            base: Some(base.to_owned()),
        })
    }

    pub(super) fn reason(&self, previous: Scope) -> Reason {
        match self.source {
            Source::Missing | Source::Empty => Reason::Missing,
            Source::Official => Reason::Official,
            _ if self.model.is_none() => Reason::Other,
            Source::Managed(id) | Source::Matched(id) if id == previous.account => Reason::Account,
            Source::Manual => Reason::Manual,
            Source::Unknown | Source::Changed => Reason::Unconfirmed,
            _ => Reason::Other,
        }
    }

    pub(super) fn compatible(&self, fresh: &Self, previous: Scope) -> bool {
        let before = self.reason(previous);
        let after = fresh.reason(previous);
        // Signing out discards the old ownership book. Only the same pinned
        // files may remain eligible after this loss of ownership information.
        before == after || after == Reason::Unconfirmed
    }
}

/// Only a rechecked selection can create this single-use target. The caller
/// must obtain material through the target account's normal provisioning path.
pub struct Target {
    pub(super) scope: Scope,
    pub(super) entry: Tool,
    pub(super) profile: Profile,
}

impl Target {
    pub fn scope(&self) -> Scope {
        self.scope
    }

    pub fn tool(&self) -> Tool {
        self.profile.tool
    }

    pub fn entry(&self) -> Tool {
        self.entry
    }

    pub fn preferred_model(&self) -> Option<&str> {
        self.profile.model.as_deref()
    }

    pub fn matches_base(&self, base: &Path) -> bool {
        self.profile.base.as_deref() == Some(base)
    }

    /// Call before requesting account data, never from inside the profile lock.
    pub fn current(&self) -> bool {
        let (Some(base), Pin::Isolated(pin)) = (&self.profile.base, &self.profile.pin) else {
            return false;
        };
        crate::store(base, self.tool())
            .and_then(|store| store.snapshot())
            .is_ok_and(|files| files.pin() == **pin)
    }

    /// The guard runs under the store lock before every file publication.
    /// It must be independent of profile I/O. A user-approved switch does not
    /// grant automatic-install rights over the newly selected credential.
    pub fn apply(
        self,
        owner: &Ownership,
        line: Line,
        material: Material,
        current: impl Fn() -> bool,
    ) -> Result<ReadBack, Failure> {
        let tool = self.tool();
        let scope = self.scope;
        let base = self.profile.base.as_deref().ok_or(Failure::Unavailable)?;
        let id = material
            .key_id
            .filter(|&id| id != 0)
            .ok_or(Failure::Credential)?;
        let model = material.model.clone().ok_or(Failure::Credential)?;
        if !crate::model_choices::valid_id(&model) || !material.menu.is_empty() {
            return Err(Failure::Credential);
        }
        // A revoked installation or key blocks only this tool. The caller
        // separately checks the login before stopping the whole selection.
        if !current() {
            return Err(Failure::Unavailable);
        }
        // Start the write transaction first. Its own check then closes the
        // race between this comparison and prepare_checked.
        let selected =
            auto_apply::Selection::start(base, tool).map_err(|_| Failure::Unavailable)?;
        if !self.current() {
            return Err(Failure::Changed);
        }
        selected
            .apply(
                Some((owner, scope)),
                scope.account.realm(),
                line,
                material,
                &current,
            )
            .map_err(|_| Failure::Write)?;
        let launch = launch::capture(base, tool, scope, owner).map_err(|_| Failure::ReadBack)?;
        let actual = crate::store(base, tool)
            .and_then(|store| store.snapshot())
            .map_err(|_| Failure::ReadBack)?;
        let pin = actual.pin();
        if !current() {
            return Err(Failure::ReadBack);
        }
        if launch.pin() != &pin
            || launch.key_id() != Some(id)
            || launch.line() != line
            || launch.model() != model
        {
            return Err(Failure::ReadBack);
        }
        Ok(ReadBack::confirmed(
            tool,
            scope,
            Pin::Isolated(Box::new(pin)),
        ))
    }
}

/// An opaque receipt. Only the isolated write-and-verify path and the
/// in-memory exercise can create one.
pub struct ReadBack {
    pub(super) facts: post_install::ReadBack,
    pub(super) pin: Pin,
}

impl ReadBack {
    pub(super) fn confirmed(tool: Tool, scope: Scope, pin: Pin) -> Self {
        Self {
            pin,
            facts: post_install::ReadBack {
                snapshot: post_install::Snapshot::fresh(
                    tool,
                    scope,
                    0,
                    Source::Matched(scope.account),
                ),
                has_key: true,
                relay_matches: true,
                has_model: true,
                ready: true,
            },
        }
    }

    pub(super) fn verified(&self, tool: Tool, expected: Scope) -> bool {
        let facts = self.facts;
        let state = facts.snapshot;
        state.tool == tool
            && state.scope == Some(expected)
            && state.site == expected.account.realm()
            && state.status == post_install::Status::Verified
            && state.source == Source::Matched(expected.account)
            && !state.official_selected
            && !state.cancelled
            && facts.has_key
            && facts.relay_matches
            && facts.has_model
            && facts.ready
    }
}
