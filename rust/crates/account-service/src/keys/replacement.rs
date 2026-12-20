//! A confirmation is bound to one login, one exact row and a verified local
//! owner. Neither the name in a table nor a persisted journal grants permission
//! to rewrite an existing profile.
use super::{
    Action, Failure, Key, KeyManager, KeyStatus, MAX_ID, Problem, Realm, Result, decode, now,
};
use crate::provision::KeyWrite;
use serde::Deserialize;
use serde_json::value::RawValue;
use std::{
    path::{Path, PathBuf},
    sync::{Weak, atomic::AtomicBool},
    time::{Duration, Instant},
};
use xingmang_cli_config::{
    TOOLS,
    groups::{managed_cli_profile, managed_key_name},
    managed::{
        ManagedLimits, ManagedQuota,
        replacement::{self as journal, Pending, Phase},
    },
    post_install::{Request, Scope, Source},
};
use xingmang_install_core::Tool;

mod recovery;

#[derive(Clone, Copy, PartialEq, Eq)]
struct Reviewed {
    tool: Option<Tool>,
    limits: ManagedLimits,
    status: KeyStatus,
}

/// Non-cloneable. The host consumes this once on the confirmation button.
pub struct RevokeReview {
    root: Option<PathBuf>,
    generation: u64,
    key: Key,
    details: Reviewed,
    start: Instant,
}

impl RevokeReview {
    pub fn key(&self) -> &Key {
        &self.key
    }

    pub fn tool(&self) -> Option<Tool> {
        self.details.tool
    }
    pub fn name(&self) -> &str {
        &self.key.name
    }
    pub fn expired(&self) -> bool {
        self.details
            .limits
            .expires_at
            .is_some_and(|end| end <= now() / 1000)
    }
}

pub enum RevokeResult {
    Removed,
    Replaced(Tool),
    Pending(Replacement),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReplacementState {
    Retry,
    Expired,
    Configure,
    Unconfirmed,
}

#[derive(Clone)]
pub struct Replacement {
    root: PathBuf,
    generation: u64,
    login: Weak<()>,
    record: Pending,
    state: ReplacementState,
}

impl Replacement {
    pub fn tool(&self) -> Tool {
        self.record.tool
    }
    pub fn state(&self) -> ReplacementState {
        self.state
    }
    pub fn message(&self) -> &'static str {
        match self.state {
            ReplacementState::Retry => "旧密钥已撤销，工具尚未换好新密钥。可以按原额度和期限重试。",
            ReplacementState::Expired => "原密钥已过期。请确认是否保留原额度并换成长期有效的密钥。",
            ReplacementState::Configure => "请到工具配置中核对并保存密钥。不会自动覆盖现有配置。",
            ReplacementState::Unconfirmed => "密钥操作的回执不完整，请先核对结果。不会重复提交。",
        }
    }
}

fn validate_fields(site: Realm, raw: &RawValue, uid: u64, managed: bool) -> Result<()> {
    #[derive(Deserialize)]
    struct Identity {
        user_id: u64,
    }
    let identity: Identity =
        serde_json::from_str(raw.get()).map_err(|_| Problem::MissingDetails)?;
    if identity.user_id != uid {
        return Err(Failure::Stale.into());
    }
    if !managed {
        return Ok(());
    }
    // The lenient list decoder permits partial metadata. Missing fields in a
    // deletion snapshot must not silently turn into "never" or "unlimited".
    #[derive(Deserialize)]
    struct Current<'a> {
        expired_time: i64,
        unlimited_quota: bool,
        remain_quota: i64,
        model_limits_enabled: bool,
        #[serde(borrow)]
        allow_ips: &'a RawValue,
    }
    #[derive(Deserialize)]
    struct Legacy<'a> {
        #[serde(borrow)]
        expires_at: &'a RawValue,
    }
    match site {
        Realm::Xingmang => {
            let data: Current<'_> =
                serde_json::from_str(raw.get()).map_err(|_| Problem::MissingDetails)?;
            if data.expired_time < -1
                || (!data.unlimited_quota && data.remain_quota > MAX_ID as i64)
                || data.model_limits_enabled
                || serde_json::from_str::<Option<&str>>(data.allow_ips.get()).is_err()
            {
                return Err(Problem::MissingDetails);
            }
        }
        Realm::Legacy => {
            let data: Legacy<'_> =
                serde_json::from_str(raw.get()).map_err(|_| Problem::MissingDetails)?;
            serde_json::from_str::<Option<&str>>(data.expires_at.get())
                .map_err(|_| Problem::MissingDetails)?;
        }
    }
    Ok(())
}

impl KeyManager {
    fn scope(&self, generation: u64) -> Scope {
        Scope {
            account: self.account(),
            generation,
        }
    }

    fn source(&self, root: &Path, generation: u64, tool: Tool) -> Result<(Source, Option<u64>)> {
        self.permit
            .provisioning
            .key_source(root, self.scope(generation), tool)
            .map_err(|_| Problem::UncertainSource)
    }

    fn owner_for_revoke(
        &self,
        root: Option<&Path>,
        generation: u64,
        key: &Key,
        guard: &KeyWrite<'_>,
    ) -> Result<Option<Tool>> {
        if root.is_none() && (!self.permit.owner.wire.practice_keys() || key.id < 104) {
            return Err(Problem::UncertainSource);
        }
        let mut owner = None;
        // User + group names can be identical for different tools. A name
        // can rule out an unverified deletion, but cannot identify the owner.
        let mut resembles_managed = false;
        for tool in TOOLS.into_iter().chain([Tool::AntigravityCli]) {
            let profile =
                managed_cli_profile(tool, self.realm()).ok_or(Problem::UncertainSource)?;
            let generated = |group| {
                managed_key_name(tool, self.realm(), &self.username, group).as_ref()
                    == Some(&key.name)
            };
            resembles_managed |=
                key.name == profile.key_name || generated(profile.group) || generated(&key.group);
            let (source, id) = match root {
                Some(root) => self.source(root, generation, tool)?,
                None => (Source::Missing, None),
            };
            let managed = guard.manages(tool, key.id);
            if matches!(source, Source::Unknown | Source::Changed) || managed && id != Some(key.id)
            {
                return Err(Problem::UncertainSource);
            }
            if id != Some(key.id) {
                continue;
            }
            if !TOOLS.contains(&tool)
                || !managed
                || source != Source::Managed(self.account())
                || owner.is_some()
            {
                return Err(Problem::UncertainSource);
            }
            owner = Some(tool);
        }
        if resembles_managed && owner.is_none() {
            return Err(Problem::UncertainSource);
        }
        if let Some(root) = root {
            for row in journal::entries(root, self.account()).map_err(|_| Problem::Storage)? {
                if Some(row.tool) == owner
                    || row.old_id == key.id
                    || row.phase == (Phase::Issued { id: key.id })
                {
                    return Err(Problem::Changed);
                }
            }
        }
        Ok(owner)
    }

    fn verify_target(
        &self,
        root: Option<&Path>,
        generation: u64,
        key: &Key,
        guard: &KeyWrite<'_>,
    ) -> Result<Reviewed> {
        self.owns(key)?;
        let groups = self.directory()?;
        let detail = self.send(Action::Read(key.id))?;
        let raw = decode::payload(self.account(), &detail)?;
        let row = match self.realm() {
            Realm::Xingmang => decode::current_row(self.account(), raw),
            Realm::Legacy => decode::legacy_row(self.account(), &groups, raw),
        }
        .map_err(|e| {
            if e == Failure::Stale {
                Problem::Service(e)
            } else {
                Problem::MissingDetails
            }
        })?;
        if row.id != key.id || row.name != key.name || row.group != key.group {
            return Err(Problem::Changed);
        }
        let tool = self.owner_for_revoke(root, generation, key, guard)?;
        validate_fields(self.realm(), raw, self.account().user_id(), tool.is_some())?;
        if tool.is_some()
            && (row.restricted
                || row.limits.quota == ManagedQuota::Unknown
                || !groups.candidates.iter().any(|g| g.name == row.group)
                || row.status == KeyStatus::Expired
                    && row.limits.expires_at.is_none_or(|at| at > now() / 1000))
        {
            return Err(Problem::MissingDetails);
        }
        self.owns(key)?;
        Ok(Reviewed {
            tool,
            limits: row.limits,
            status: row.status,
        })
    }

    pub fn review_revoke(
        &self,
        root: Option<&Path>,
        generation: u64,
        key: &Key,
    ) -> Result<RevokeReview> {
        let guard = self.permit.provisioning.key_write()?;
        let details = self.verify_target(root, generation, key, &guard)?;
        Ok(RevokeReview {
            root: root.map(Path::to_owned),
            generation,
            key: key.clone(),
            details,
            start: Instant::now(),
        })
    }

    fn block(&self, id: u64, blocked: bool) -> Result<()> {
        let mut ids = self.state().blocked.write().map_err(|_| Failure::Busy)?;
        if blocked {
            ids.insert(id, super::Revocation::Blocked);
            *self.state().display.lock().map_err(|_| Failure::Busy)? = Default::default();
        } else {
            ids.remove(&id);
        }
        Ok(())
    }

    // Personal rows have no durable replacement record. When the DELETE and
    // its first verification both fail, only a later authenticated page that
    // actually contains this ID may reopen it. Invalidate pages requested
    // during the write before making the read-back eligible.
    fn await_personal_read(&self, id: u64) -> Result<()> {
        let mut ids = self.state().blocked.write().map_err(|_| Failure::Busy)?;
        *self.state().display.lock().map_err(|_| Failure::Busy)? = Default::default();
        ids.insert(id, super::Revocation::AwaitingPersonalRead);
        Ok(())
    }

    pub(super) fn accept_personal_read(&self, keys: &[Key]) {
        let Some(first) = keys.first() else {
            return;
        };
        let waiting = |status: Option<&super::Revocation>| {
            matches!(status, Some(super::Revocation::AwaitingPersonalRead))
        };
        if self
            .state()
            .blocked
            .read()
            .is_ok_and(|ids| keys.iter().any(|key| waiting(ids.get(&key.id))))
            && let Ok(mut ids) = self.state().blocked.write()
            && first.page.strong_count() > 0
        {
            for key in keys {
                if waiting(ids.get(&key.id)) {
                    ids.remove(&key.id);
                }
            }
        }
    }

    pub fn revoke(&self, review: RevokeReview) -> Result<RevokeResult> {
        let mut guard = self.permit.provisioning.key_write()?;
        let root = review.root.as_deref();
        let id = review.key.id;
        if review.start.elapsed() > Duration::from_secs(300)
            || self.verify_target(root, review.generation, &review.key, &guard)? != review.details
        {
            return Err(Problem::Changed);
        }
        let saved = if let Some(tool) = review.details.tool {
            let root = root.ok_or(Problem::UncertainSource)?;
            let record = Pending {
                tool,
                old_id: id,
                limits: review.details.limits,
                phase: Phase::Revoking,
            };
            journal::change(root, self.account(), None, Some(record))
                .map_err(|_| Problem::Storage)?;
            Some((root, record))
        } else {
            None
        };
        self.block(id, true)?;
        if let Err(err) = self.send(Action::Revoke(id)) {
            if matches!(
                err,
                Problem::Service(Failure::SessionLost | Failure::Stale | Failure::WrongRealm)
            ) {
                return Err(err);
            }
            match self.listed(id) {
                Ok(true) => {
                    if let Some((root, record)) = saved {
                        journal::change(root, self.account(), Some(record), None)
                            .map_err(|_| Problem::Storage)?;
                    }
                    self.block(id, false)?;
                    return Err(if err == Problem::Unconfirmed {
                        Problem::StillPresent
                    } else {
                        err
                    });
                }
                Err(
                    e @ Problem::Service(
                        Failure::SessionLost | Failure::Stale | Failure::WrongRealm,
                    ),
                ) => return Err(e),
                Err(_) if saved.is_none() => self.await_personal_read(id)?,
                _ => {}
            }
            return match saved {
                Some((root, record)) => self.pending(root, review.generation, record.tool),
                None => Err(Problem::Unconfirmed),
            };
        }
        guard.forget(id);
        let Some((root, record)) = saved else {
            return Ok(RevokeResult::Removed);
        };
        let next = Pending {
            phase: Phase::Removed,
            ..record
        };
        journal::change(root, self.account(), Some(record), Some(next))
            .map_err(|_| Problem::Storage)?;
        drop(guard);
        self.resume(root, review.generation, next)
    }
}
