//! A full-record PUT is assembled only from a fresh, authenticated detail
//! and explicit edits. Never send a returned key, user ID, or unknown fields.
use super::{
    Action, Changes, Failure, Groups, Key, KeyManager, Limit, MAX_ID, MAX_TIME, NewKey, Problem,
    Realm, Result, ToolLimit, decode, editor, now, protocol,
};
use crate::encode;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use std::path::Path;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use xingmang_cli_config::managed::{ManagedLimits, ManagedQuota};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EnableResult {
    Enabled,
    AlreadyEnabled,
}

fn group<'a>(groups: &Groups, selected: &'a str) -> Result<&'a str> {
    let value = editor::group(selected)?;
    if !groups.candidates.iter().any(|entry| entry.name == value) {
        return Err(Problem::Group);
    }
    Ok(value)
}

#[derive(Deserialize)]
struct Status {
    id: u64,
    #[serde(default, deserialize_with = "decode::present")]
    user_id: Option<u64>,
    status: u8,
    expired_time: i64,
    remain_quota: i64,
    unlimited_quota: bool,
}

impl KeyManager {
    fn quota(&self, limit: &Limit) -> Result<ManagedQuota> {
        limit.with_unit(self.realm(), || self.unit())
    }

    /// After explicit submission only. On a missing receipt refresh the list
    /// before deciding whether to submit another create request.
    pub fn create(&self, input: &NewKey) -> Result<()> {
        self.check()?;
        let name = editor::name(self.realm(), &input.name)?;
        let selected = editor::group(&input.group)?;
        let expires_at = input.expiry.resolve(now() / 1000)?;
        let _guard = self.permit.provisioning.key_write()?;
        self.hide();
        let quota = self.quota(&input.limit)?;
        let limits = ManagedLimits { quota, expires_at };
        let groups = self.directory()?;
        let selected = group(&groups, selected)?;
        let op = protocol::create_key(self.realm(), &groups, name, selected, limits, now() / 1000)?;
        let body = self.send(Action::Common(op))?;
        if self.realm() == Realm::Xingmang {
            return protocol::new_receipt(self.account(), &body).map_err(|_| Problem::Unconfirmed);
        }
        let row = protocol::legacy_receipt(self.account(), &groups, &body)
            .map_err(|_| Problem::Unconfirmed)?;
        if row.name != name
            || row.group != selected
            || row.limits.quota != quota
            || (expires_at.is_none() && row.limits.expires_at.is_some())
        {
            return Err(Problem::Unconfirmed);
        }
        if let Some(op) = protocol::precise_expiry(&row, name, selected, limits, now() / 1000)
            .map_err(|_| Problem::ExpiryUnconfirmed)?
        {
            let exact = self.send(Action::Common(op)).map_err(|e| match e {
                Problem::Service(Failure::Stale | Failure::SessionLost) => e,
                _ => Problem::ExpiryUnconfirmed,
            })?;
            let applied = protocol::legacy_receipt(self.account(), &groups, &exact)
                .map_err(|_| Problem::ExpiryUnconfirmed)?;
            if applied.id != row.id
                || applied.group_id != row.group_id
                || applied.name != name
                || applied.limits != limits
            {
                return Err(Problem::ExpiryUnconfirmed);
            }
        }
        self.check()
    }

    pub fn edit(&self, key: &Key, changes: &Changes) -> Result<()> {
        self.owns(key)?;
        let name = changes
            .name
            .as_deref()
            .filter(|s| *s != key.name)
            .map(|v| editor::name(self.realm(), v))
            .transpose()?;
        let selected = changes
            .group
            .as_deref()
            .filter(|s| *s != key.group)
            .map(editor::group)
            .transpose()?;
        if name.is_none()
            && selected.is_none()
            && changes.limit.is_none()
            && changes.expiry.is_none()
        {
            return Ok(());
        }
        let end = changes
            .expiry
            .map(|value| value.resolve(now() / 1000))
            .transpose()?;
        let _guard = self.permit.provisioning.key_write()?;
        self.owns(key)?;
        self.hide();
        let quota = changes
            .limit
            .as_ref()
            .map(|limit| self.quota(limit))
            .transpose()?;
        let groups = self.directory()?;
        if let Some(next) = selected {
            group(&groups, next)?;
        }
        let body = self.send(Action::Read(key.id))?;
        let raw = decode::payload(self.account(), &body)?;
        if end.flatten().is_some_and(|t| t <= now() / 1000) {
            return Err(Problem::Date);
        }
        let latest = match self.realm() {
            Realm::Xingmang => decode::current_row(self.account(), raw),
            Realm::Legacy => decode::legacy_row(self.account(), &groups, raw),
        }
        .map_err(|e| match e {
            Failure::Stale => e.into(),
            _ => Problem::MissingDetails,
        })?;
        if latest.id != key.id {
            return Err(Failure::Stale.into());
        }
        let name = editor::name(self.realm(), name.unwrap_or(&latest.name))?;
        let selected = group(&groups, selected.unwrap_or(&latest.group))?;
        let limits = ManagedLimits {
            quota: quota.unwrap_or(latest.limits.quota),
            expires_at: end.unwrap_or(latest.limits.expires_at),
        };
        if matches!(
            limits.quota,
            ManagedQuota::Remaining(0) | ManagedQuota::Unknown
        ) {
            return Err(Problem::Amount);
        }
        let change = Update {
            id: key.id,
            name,
            group: selected,
            limits,
        };
        match self.realm() {
            Realm::Xingmang => self.update_current(&change, raw),
            Realm::Legacy => {
                self.update_legacy(&change, &groups, raw, quota.is_some(), end.is_some())
            }
        }
    }

    fn update_current(&self, next: &Update<'_>, raw: &RawValue) -> Result<()> {
        #[derive(Deserialize)]
        struct Preservation<'a> {
            remain_quota: i64,
            unlimited_quota: bool,
            expired_time: i64,
            model_limits_enabled: bool,
            model_limits: String,
            #[serde(borrow)]
            allow_ips: &'a RawValue,
            cross_group_retry: bool,
        }
        #[derive(Serialize)]
        struct Replace<'a> {
            id: u64,
            name: &'a str,
            group: &'a str,
            expired_time: i64,
            remain_quota: i64,
            unlimited_quota: bool,
            model_limits_enabled: bool,
            model_limits: &'a str,
            allow_ips: &'a RawValue,
            cross_group_retry: bool,
        }
        let prior: Preservation<'_> =
            serde_json::from_str(raw.get()).map_err(|_| Problem::MissingDetails)?;
        if prior.expired_time < -1
            || prior.expired_time > MAX_TIME as i64
            || (!prior.unlimited_quota && prior.remain_quota > MAX_ID as i64)
            || serde_json::from_str::<Option<String>>(prior.allow_ips.get()).is_err()
        {
            return Err(Problem::MissingDetails);
        }
        let remaining = match next.limits.quota {
            ManagedQuota::Remaining(n) if (1..=MAX_ID).contains(&n) => n as i64,
            ManagedQuota::Unlimited => prior.remain_quota,
            _ => return Err(Problem::Amount),
        };
        let update = encode(&Replace {
            id: next.id,
            name: next.name,
            group: next.group,
            expired_time: next.limits.expires_at.map_or(-1, |n| n as i64),
            remain_quota: remaining,
            unlimited_quota: next.limits.quota == ManagedQuota::Unlimited,
            model_limits_enabled: prior.model_limits_enabled,
            model_limits: &prior.model_limits,
            allow_ips: prior.allow_ips,
            cross_group_retry: next.group == "auto" && prior.cross_group_retry,
        })?;
        let reply = self.send(Action::Update(next.id, update))?;
        protocol::new_receipt(self.account(), &reply).map_err(|_| Problem::Unconfirmed)
    }

    fn update_legacy(
        &self,
        next: &Update<'_>,
        groups: &Groups,
        raw: &RawValue,
        cap_changed: bool,
        end_changed: bool,
    ) -> Result<()> {
        #[derive(Deserialize)]
        struct Historical<'a> {
            #[serde(borrow)]
            quota: &'a RawValue,
            #[serde(borrow)]
            quota_used: Option<&'a RawValue>,
            #[serde(borrow)]
            expires_at: &'a RawValue,
        }
        #[derive(Serialize)]
        struct Replace<'a> {
            name: &'a str,
            group_id: u64,
            quota: &'a RawValue,
            expires_at: String,
        }
        let prior: Historical<'_> =
            serde_json::from_str(raw.get()).map_err(|_| Problem::MissingDetails)?;
        let group_id = groups.legacy_id(next.group).ok_or(Problem::Group)?;
        let expires_at = if end_changed {
            match next.limits.expires_at {
                None => String::new(),
                Some(t) => OffsetDateTime::from_unix_timestamp(t as i64)
                    .map_err(|_| Problem::Date)?
                    .format(&Rfc3339)
                    .map_err(|_| Problem::Date)?,
            }
        } else {
            serde_json::from_str::<Option<String>>(prior.expires_at.get())
                .map_err(|_| Problem::MissingDetails)?
                .unwrap_or_default()
        };
        // Unchanged caps are copied byte for byte. For a new remaining
        // amount, include the server's latest usage exactly once.
        let updated;
        let quota = if cap_changed {
            let total = match next.limits.quota {
                ManagedQuota::Unlimited => ManagedQuota::Unlimited,
                ManagedQuota::Remaining(amount) => {
                    let used = prior.quota_used.ok_or(Problem::MissingDetails)?;
                    let (spent, _) = decode::micros(used, false)?;
                    let total = spent
                        .checked_add(amount)
                        .filter(|&n| n <= MAX_ID)
                        .ok_or(Problem::Amount)?;
                    ManagedQuota::Remaining(total)
                }
                ManagedQuota::Unknown => return Err(Problem::Amount),
            };
            updated = protocol::dollars(total)?;
            &*updated
        } else {
            decode::micros(prior.quota, false)?;
            prior.quota
        };
        let body = encode(&Replace {
            name: next.name,
            group_id,
            quota,
            expires_at,
        })?;
        let reply = self.send(Action::Update(next.id, body))?;
        let saved = protocol::legacy_receipt(self.account(), groups, &reply)
            .map_err(|_| Problem::Unconfirmed)?;
        if saved.id != next.id
            || saved.group_id != Some(group_id)
            || saved.name != next.name
            || saved.limits.expires_at != next.limits.expires_at
        {
            return Err(Problem::Unconfirmed);
        }
        self.check()
    }

    /// Re-discover the binding before an explicit tool-limit submission.
    /// An empty tool row cannot authorize a creation or a write to another ID.
    pub fn set_tool_limit(
        &self,
        root: Option<&Path>,
        generation: u64,
        tool: &ToolLimit,
        limit: Limit,
    ) -> Result<()> {
        let current = tool.key.as_ref().ok_or(Problem::NoToolKey)?;
        self.owns(current)?;
        let latest = self
            .tool_limits(root, generation)?
            .into_iter()
            .find(|entry| entry.tool == tool.tool)
            .and_then(|entry| entry.key)
            .ok_or(Problem::NoToolKey)?;
        if latest.id != current.id || latest.in_use_by != current.in_use_by {
            return Err(Failure::Stale.into());
        }
        self.edit(
            &latest,
            &Changes {
                limit: Some(limit),
                ..Default::default()
            },
        )
    }

    pub fn enable(&self, key: &Key) -> Result<EnableResult> {
        self.owns(key)?;
        if self.realm() != Realm::Xingmang {
            return Err(Failure::WrongRealm.into());
        }
        let _guard = self.permit.provisioning.key_write()?;
        self.owns(key)?;
        self.hide();
        let body = self.send(Action::Read(key.id))?;
        let raw = decode::payload(self.account(), &body)?;
        let current: Status =
            serde_json::from_str(raw.get()).map_err(|_| Problem::MissingDetails)?;
        if current.id != key.id
            || current
                .user_id
                .is_some_and(|id| id != self.account().user_id())
        {
            return Err(Failure::Stale.into());
        }
        if !(1..=4).contains(&current.status)
            || !(-1..=MAX_TIME as i64).contains(&current.expired_time)
        {
            return Err(Problem::MissingDetails);
        }
        if current.status == 1 {
            return Ok(EnableResult::AlreadyEnabled);
        }
        if current.expired_time != -1 && current.expired_time <= (now() / 1000) as i64 {
            return Err(Problem::Expired);
        }
        if !current.unlimited_quota && current.remain_quota <= 0 {
            return Err(Problem::Exhausted);
        }
        #[derive(Serialize)]
        struct Enable {
            id: u64,
            status: u8,
        }
        let reply = self.send(Action::Enable(encode(&Enable {
            id: key.id,
            status: 1,
        })?))?;
        protocol::new_receipt(self.account(), &reply).map_err(|_| Problem::Unconfirmed)?;
        Ok(EnableResult::Enabled)
    }
}

struct Update<'a> {
    id: u64,
    name: &'a str,
    group: &'a str,
    limits: ManagedLimits,
}
