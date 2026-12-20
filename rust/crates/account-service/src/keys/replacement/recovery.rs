use super::*;

fn expired(record: Pending) -> bool {
    record
        .limits
        .expires_at
        .is_some_and(|end| end <= now() / 1000)
}

impl KeyManager {
    fn recovery_state(
        &self,
        root: &Path,
        generation: u64,
        record: Pending,
    ) -> Result<ReplacementState> {
        if record.phase == Phase::Revoking {
            return Ok(ReplacementState::Unconfirmed);
        }
        let (source, id) = self.source(root, generation, record.tool)?;
        let recognized = source == Source::Missing
            || source == Source::Managed(self.account()) && id == Some(record.old_id);
        let saved = matches!(record.phase,Phase::Issued{id:new_id} if id==Some(new_id))
            && matches!(source, Source::Managed(a)|Source::Matched(a) if a==self.account());
        if !recognized && !saved {
            return Ok(ReplacementState::Configure);
        }
        if expired(record) {
            return Ok(if record.phase == Phase::Removed {
                ReplacementState::Expired
            } else {
                ReplacementState::Configure
            });
        }
        Ok(if matches!(record.phase, Phase::Issuing { .. }) {
            ReplacementState::Unconfirmed
        } else {
            ReplacementState::Retry
        })
    }

    /// Local-only status. Reading, leaving and reopening the page must not
    /// dismiss any warning or replay a write.
    pub fn replacements(&self, root: Option<&Path>, generation: u64) -> Result<Vec<Replacement>> {
        self.check()?;
        let Some(root) = root else {
            return if self.permit.owner.wire.practice_keys() {
                Ok(vec![])
            } else {
                Err(Problem::Storage)
            };
        };
        let mut items = vec![];
        for record in journal::entries(root, self.account()).map_err(|_| Problem::Storage)? {
            let state = self.recovery_state(root, generation, record)?;
            items.push(Replacement {
                root: root.to_owned(),
                generation,
                login: self.active.clone(),
                record,
                state,
            });
        }
        self.check()?;
        Ok(items)
    }

    pub(super) fn pending(&self, root: &Path, generation: u64, tool: Tool) -> Result<RevokeResult> {
        let item = self
            .replacements(Some(root), generation)?
            .into_iter()
            .find(|r| r.tool() == tool)
            .ok_or(Problem::Changed)?;
        Ok(RevokeResult::Pending(item))
    }

    pub(super) fn resume(
        &self,
        root: &Path,
        generation: u64,
        record: Pending,
    ) -> Result<RevokeResult> {
        self.check()?;
        let tool = record.tool;
        if journal::get(root, self.account(), tool).map_err(|_| Problem::Storage)? != Some(record) {
            return Err(Problem::Changed);
        }
        if matches!(
            self.recovery_state(root, generation, record)?,
            ReplacementState::Configure | ReplacementState::Expired
        ) || record.phase == Phase::Revoking
        {
            return self.pending(root, generation, tool);
        }
        let scope = self.scope(generation);
        if let Phase::Issued { id } = record.phase
            && self.source(root, generation, tool)?.1 == Some(id)
        {
            self.permit
                .provisioning
                .complete_replacement(root, scope, tool, id)
                .map_err(|_| Problem::Storage)?;
            return Ok(RevokeResult::Replaced(tool));
        }
        let result = self.permit.link_checked(
            root,
            Request::installed(tool, scope, 1),
            self.permit.line(),
            &AtomicBool::new(false),
            Some(record),
        );
        self.check()?;
        if let Some(crate::provision::Problem::Account(
            e @ (Failure::Stale | Failure::SessionLost | Failure::WrongRealm),
        )) = result.problem
        {
            return Err(e.into());
        }
        if result.outcome.report.linked()
            && result.problem.is_none()
            && journal::get(root, self.account(), tool)
                .map_err(|_| Problem::Storage)?
                .is_none()
        {
            Ok(RevokeResult::Replaced(tool))
        } else {
            self.pending(root, generation, tool)
        }
    }

    /// One explicitly selected tool. A missing DELETE receipt permits a
    /// read-back only. A missing POST receipt never permits another POST.
    pub fn retry_replacement(
        &self,
        item: &Replacement,
        confirm_expired: bool,
    ) -> Result<RevokeResult> {
        self.check()?;
        if !Weak::ptr_eq(&self.active, &item.login) {
            return Err(Failure::Stale.into());
        }
        let root = &item.root;
        let generation = item.generation;
        let mut guard = self.permit.provisioning.key_write()?;
        let mut record = item.record;
        let tool = record.tool;
        if journal::get(root, self.account(), tool).map_err(|_| Problem::Storage)? != Some(record)
            || self.recovery_state(root, generation, record)? != item.state
        {
            return Err(Problem::Changed);
        }
        if confirm_expired && item.state != ReplacementState::Expired {
            return Err(Problem::Changed);
        }
        if record.phase == Phase::Revoking {
            let present = self.listed(record.old_id)?;
            self.check()?;
            let next = (!present).then_some(Pending {
                phase: Phase::Removed,
                ..record
            });
            journal::change(root, self.account(), Some(record), next)
                .map_err(|_| Problem::Storage)?;
            self.block(record.old_id, !present)?;
            if present {
                return Err(Problem::StillPresent);
            }
            guard.forget(record.old_id);
            return self.pending(root, generation, tool);
        }
        if item.state == ReplacementState::Configure {
            return self.pending(root, generation, tool);
        }
        if item.state == ReplacementState::Expired {
            if !confirm_expired {
                return self.pending(root, generation, tool);
            }
            // Never clear the old expiry solely because an old local file
            // claims a deletion. Read the complete account directory first.
            if self.listed(record.old_id)? {
                return Err(Problem::StillPresent);
            }
            let prior = record;
            record.limits.expires_at = None;
            self.check()?;
            journal::change(root, self.account(), Some(prior), Some(record))
                .map_err(|_| Problem::Storage)?;
        }
        self.block(record.old_id, true)?;
        guard.forget(record.old_id);
        drop(guard);
        self.resume(root, generation, record)
    }
}
