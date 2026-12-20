//! Once deletion has been requested, normal discovery may not select a sibling
//! key or default to unlimited. Persist state before the one allowed POST,
//! and independently verify the completed profile before forgetting its cap.
use super::{
    AccountWork, Attempt, Failure, Inventory, Ledger, ManagedDecision, ManagedError,
    ManagedResolver, ManagedSnapshot, Problem, Result, Tool, now, protocol,
};
use std::{path::Path, sync::MutexGuard};
use xingmang_cli_config::{
    key_options::KeyStatus,
    managed::{
        ManagedSource,
        replacement::{self, Pending, Phase},
    },
    post_install::{Scope, Source},
};

pub(crate) struct KeyWrite<'a>(pub(super) MutexGuard<'a, Ledger>);

impl KeyWrite<'_> {
    pub(crate) fn manages(&self, tool: Tool, id: u64) -> bool {
        self.0.cache.iter().any(|r| r.tool == tool && r.id == id)
            && self.0.pending.iter().all(|p| p.tool != tool)
    }

    pub(crate) fn forget(&mut self, id: u64) {
        self.0.cache.retain(|entry| entry.id != id);
    }
}

impl AccountWork {
    pub(crate) fn key_source(
        &self,
        root: &Path,
        scope: Scope,
        tool: Tool,
    ) -> std::result::Result<(Source, Option<u64>), Failure> {
        self.1
            .replacement_source(root, scope, tool)
            .map_err(|_| Failure::StorageUnavailable)
    }

    /// Only an explicit, verified account selection can resolve a skipped
    /// profile. The old record must be the exact one seen before saving.
    pub(super) fn complete_selection(
        &self,
        root: &Path,
        scope: Scope,
        record: Pending,
        applied: u64,
    ) -> std::result::Result<(), &'static str> {
        if !matches!(record.phase, Phase::Removed | Phase::Issued { .. }) {
            return Ok(());
        }
        const CHANGED: &str = "已保存配置，但换新进度有变化，请刷新核对。";
        let (source, id) = self
            .key_source(root, scope, record.tool)
            .map_err(|_| CHANGED)?;
        if id != Some(applied)
            || source != Source::Matched(scope.account)
            || record.old_id == applied
            || !self.key_current(applied)
        {
            return Err(CHANGED);
        }
        replacement::change(root, scope.account, Some(record), None).map_err(|_| CHANGED)
    }

    /// Called only after a verified save and positive profile read-back.
    pub(crate) fn complete_replacement(
        &self,
        root: &Path,
        scope: Scope,
        tool: Tool,
        applied: u64,
    ) -> Result<()> {
        if !xingmang_cli_config::TOOLS.contains(&tool) {
            return Ok(());
        }
        let Some(record) =
            replacement::get(root, scope.account, tool).map_err(|_| Problem::Replacement)?
        else {
            return Ok(());
        };
        if record.phase != (Phase::Issued { id: applied }) || !self.key_current(applied) {
            return Err(Problem::Replacement);
        }
        let (source, id) = self.key_source(root, scope, tool)?;
        if id != Some(applied)
            || !matches!(source, Source::Managed(a)|Source::Matched(a) if a==scope.account)
        {
            return Err(Problem::Replacement);
        }
        replacement::change(root, scope.account, Some(record), None)
            .map_err(|_| Problem::Replacement)
    }
}

impl Attempt<'_> {
    pub(super) fn replacing(
        &self,
        root: &Path,
        inv: &mut Inventory,
        user: &str,
        ledger: &mut Ledger,
        expected: Option<Pending>,
    ) -> Result<Option<ManagedDecision>> {
        if !xingmang_cli_config::TOOLS.contains(&self.tool) {
            return Ok(None);
        }
        let account = self.account();
        let current =
            replacement::get(root, account, self.tool).map_err(|_| Problem::Replacement)?;
        if expected.is_some() && current != expected {
            return Err(Problem::Replacement);
        }
        let Some(mut pending) = current else {
            return Ok(None);
        };
        let scope = Scope {
            account,
            generation: self.scope.revision,
        };
        let (source, id) = self
            .permit
            .provisioning
            .key_source(root, scope, self.tool)?;
        if source != Source::Missing
            && (source != Source::Managed(account) || id != Some(pending.old_id))
        {
            return Err(Problem::Replacement);
        }
        if ledger.pending.iter().any(|p| p.tool == self.tool)
            || inv.rows.iter().any(|r| r.id == pending.old_id)
        {
            return Err(Problem::Replacement);
        }
        self.check()?;
        let advance = |pending: &mut Pending, phase| -> Result<()> {
            let next = Pending { phase, ..*pending };
            replacement::change(root, account, Some(*pending), Some(next))
                .map_err(|_| Problem::Replacement)?;
            *pending = next;
            Ok(())
        };
        if pending.phase == Phase::Revoking {
            // The full, authenticated inventory proves that it is absent.
            advance(&mut pending, Phase::Removed)?;
        }
        let records = self.records(inv, user, None)?;
        let snapshot = ManagedSnapshot {
            session: self.scope,
            groups: &inv.listing,
            total: inv.rows.len(),
            rows: &records,
        };
        let resolver = ManagedResolver::new(self.scope, self.tool, user)?;
        let request = resolver.replacement(&snapshot, pending, now() / 1000)?;
        let mut known = None;
        if pending.phase == Phase::Removed {
            let op = protocol::create(self.realm(), &inv.groups, &request, now() / 1000)?;
            let prior_max = inv
                .rows
                .iter()
                .map(|row| row.id)
                .fold(pending.old_id, u64::max);
            self.check()?;
            advance(&mut pending, Phase::Issuing { prior_max })?;
            self.check()?;
            self.issue(op, &request, inv, &mut known)
                .map_err(|error| match error {
                    Problem::Account(
                        Failure::Stale | Failure::SessionLost | Failure::WrongRealm,
                    ) => error,
                    _ => Problem::Unconfirmed,
                })?;
            *inv = self.list()?;
        }
        let mut candidates = inv.rows.iter().filter(|r| match pending.phase {
            Phase::Issuing { prior_max } => {
                r.id > prior_max && r.name == request.name && r.group == request.group
            }
            Phase::Issued { id } => r.id == id,
            _ => false,
        });
        let row = candidates.next().ok_or(Problem::Unconfirmed)?;
        if candidates.next().is_some()
            || known.is_some_and(|id| id != row.id)
            || row.name != request.name
            || row.group != request.group
            || row.account != account
            || row.status != KeyStatus::Enabled
            || row.restricted
            || row.limits != request.limits
            || !self.permit.provisioning.key_current(row.id)
            || row.limits.expires_at.is_some_and(|end| end <= now() / 1000)
        {
            return Err(ManagedError::Conflict.into());
        }
        self.check()?;
        if matches!(pending.phase, Phase::Issuing { .. }) {
            advance(&mut pending, Phase::Issued { id: row.id })?;
        }
        Ok(Some(ManagedDecision::Ready {
            id: row.id,
            group: row.group.clone(),
            source: ManagedSource::ReadBack,
        }))
    }
}
