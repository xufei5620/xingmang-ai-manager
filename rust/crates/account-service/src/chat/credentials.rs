use super::{
    AccountId, Attempt, Body, Call, Failure, Group, Op, Problem, Realm, Request, decode,
    protocol::{identifier, image_group, visible_mode},
};
use crate::{
    chat_stream::{ChatStream, Outcome, ResponseHead, StreamError},
    provision::{
        decode::{Groups, Row},
        protocol,
    },
};
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex, MutexGuard, TryLockError},
    time::{Duration, Instant},
};
use xingmang_cli_config::{
    groups::{build_account_key_name, recommended_chat_group},
    key_options::KeyStatus,
    managed::{ManagedLimits, ManagedQuota},
};
use zeroize::Zeroizing;

type Secret = Arc<Zeroizing<String>>;

pub(super) struct Prepared {
    pub body: Body,
    pub key: Secret,
    pub key_id: Option<u64>,
}

#[derive(Clone)]
struct Ready {
    id: u64,
    group_id: Option<u64>,
    name: String,
    suffix: String,
    key: Secret,
    models: Vec<String>,
    verified: Instant,
}

#[derive(Default)]
pub(super) struct Cache(Mutex<HashMap<String, Ready>>);

impl<'a> Attempt<'a> {
    pub(super) fn directory(self) -> Result<(Groups, Vec<Group>), Problem> {
        let body = self.op(Op::Groups)?;
        let account = self.chat.account();
        let auth = self.chat.permit.authorized()?;
        let groups = decode::groups(account, &body)?;
        let raw: Value = serde_json::from_str(decode::payload(account, &body)?.get())
            .map_err(|_| Failure::Network)?;
        let recommended =
            recommended_chat_group(account.realm(), &groups.candidates, &Default::default());
        let mut result = Vec::with_capacity(groups.candidates.len());
        for candidate in &groups.candidates {
            let name = &candidate.name;
            if identifier(name) != Some(name.as_str()) || echoes(name, &auth.token) {
                return Err(Problem::Group);
            }
            let ratio = if account.realm() == Realm::Xingmang {
                let value = &raw[name];
                match value {
                    Value::Number(n) => n.as_f64(),
                    Value::Object(_) => value.get("ratio").map_or(Some(1.), ratio),
                    Value::String(_) => Some(1.),
                    _ => None,
                }
            } else {
                let id = groups.legacy_id(name).ok_or(Problem::Group)?;
                raw.as_array()
                    .and_then(|rows| rows.iter().find(|v| v["id"] == id))
                    .and_then(|v| ratio(&v["rate_multiplier"]))
            };
            result.push(Group {
                name: name.clone(),
                recommended: recommended.as_ref() == Some(name),
                image: image_group(name),
                ratio: ratio.filter(|r| r.is_finite() && *r >= 0.),
            });
        }
        #[cfg(any(feature = "sample", test))]
        if self.chat.permit.owner.wire.chat_example()
            && !result.iter().any(|g| g.name == "图片模型")
        {
            result.push(Group {
                name: "图片模型".into(),
                image: true,
                recommended: false,
                ratio: None,
            });
        }
        self.check()?;
        Ok((groups, result))
    }

    pub(super) fn models(self, group: &str) -> Result<Vec<String>, Problem> {
        self.check()?;
        #[cfg(any(feature = "sample", test))]
        if self.chat.permit.owner.wire.chat_example() {
            return super::sample::models(self, group);
        }
        if self.chat.account().realm() == Realm::Legacy {
            return self.resolve(group).map(|v| v.models);
        }
        let auth = self.chat.permit.authorized()?;
        let body = self.read(Call::GroupModels(&auth, group))?;
        let raw = decode::payload(auth.account, &body)?;
        let models = model_ids(raw.get().as_bytes(), auth.account, group, &auth.token, None)?;
        if models.is_empty() && !self.directory()?.1.iter().any(|g| g.name == group) {
            return Err(Problem::Group);
        }
        self.check()?;
        Ok(models)
    }

    pub(super) fn prepare(self, request: &Request) -> Result<Prepared, Problem> {
        self.check()?;
        let (group, model, body) = request.encode(self.chat.account())?;
        let (key, key_id) = self.authorize(group, model)?;
        Ok(Prepared { body, key, key_id })
    }

    pub(super) fn authorize(
        self,
        group: &str,
        model: &str,
    ) -> Result<(Secret, Option<u64>), Problem> {
        #[cfg(any(feature = "sample", test))]
        if self.chat.permit.owner.wire.chat_example() {
            if !super::sample::models(self, group)?
                .iter()
                .any(|id| id == model)
            {
                return Err(Problem::Model);
            }
            self.check()?;
            return Ok((Secret::default(), None));
        }
        let ready = self.resolve(group)?;
        if !ready.models.iter().any(|id| id == model) {
            return Err(Problem::Model);
        }
        self.check()?;
        if !self.chat.permit.provisioning.key_current(ready.id) {
            return Err(Problem::KeyUnavailable);
        }
        Ok((ready.key, Some(ready.id)))
    }

    fn lock(self) -> Result<MutexGuard<'a, HashMap<String, Ready>>, Problem> {
        loop {
            self.check()?;
            match self.chat.shared.credentials.0.try_lock() {
                Ok(guard) => return Ok(guard),
                Err(TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(20)),
                Err(TryLockError::Poisoned(_)) => return Err(Failure::Busy.into()),
            }
        }
    }

    fn resolve(self, group: &str) -> Result<Ready, Problem> {
        // Serialize preparation only. Concurrent turns can share a successful
        // in-flight check, but never a prior turn's authorization or response.
        let mut cache = self.lock()?;
        if let Some(entry) = cache.get(group)
            && entry.verified > self.started
            && self.chat.permit.provisioning.key_current(entry.id)
        {
            return Ok(entry.clone());
        }
        let (groups, available) = self.directory()?;
        if !available.iter().any(|g| g.name == group) {
            return Err(Problem::Group);
        }
        let account = self.chat.account();
        let auth = self.chat.permit.authorized()?;
        let realm = account.realm();
        let previous = cache.remove(group);
        let _guard = self.chat.permit.provisioning.key_write()?;
        let row = self.select(&groups, group)?;
        if !self.chat.permit.provisioning.key_current(row.id) {
            return Err(Problem::KeyUnavailable);
        }
        let key = match previous {
            Some(old)
                if old.id == row.id
                    && old.name == row.name
                    && old.group_id == row.group_id
                    && old.suffix == row.suffix =>
            {
                old.key
            }
            _ => {
                let detail = self.op(Op::Detail(row.id))?;
                Arc::new(protocol::credential(
                    &groups,
                    &row,
                    &detail,
                    crate::now() / 1000,
                )?)
            }
        };
        if !self.chat.permit.provisioning.key_current(row.id)
            || key.trim_start_matches("sk-") == auth.token.trim_start_matches("sk-")
        {
            return Err(Problem::KeyUnavailable);
        }
        self.check()?;
        let probe = self.chat.permit.owner.request(Call::Models(realm, &key));
        self.check()?;
        let response = probe?;
        if !(200..300).contains(&response.status) {
            let now = Instant::now();
            let mut errors = ChatStream::new(realm, now);
            let _ = errors.headers(ResponseHead::new(response.status, "application/json"), now);
            let _ = errors.push(&response.body, now);
            let _ = errors.finish(now);
            return Err(match errors.outcome() {
                Some(Outcome::Failed(StreamError::KeyLimit)) => Problem::Quota,
                Some(Outcome::Failed(StreamError::RateLimited)) => Failure::RateLimited.into(),
                Some(Outcome::Failed(StreamError::ServiceUnavailable)) => Failure::Network.into(),
                _ => Problem::KeyUnavailable,
            });
        }
        #[derive(Deserialize)]
        struct Reply<'a> {
            #[serde(borrow)]
            data: &'a serde_json::value::RawValue,
            #[serde(default, deserialize_with = "decode::present")]
            user_id: Option<u64>,
            #[serde(default, deserialize_with = "decode::present")]
            error: Option<serde::de::IgnoredAny>,
        }
        let reply: Reply<'_> =
            serde_json::from_slice(&response.body).map_err(|_| Failure::Network)?;
        if reply.error.is_some() || reply.user_id.is_some_and(|n| n != account.user_id()) {
            return Err(Problem::KeyUnavailable);
        }
        let models = model_ids(
            reply.data.get().as_bytes(),
            account,
            group,
            &auth.token,
            Some(&key),
        )?;
        self.check()?;
        usable(&row)?;
        if !self.chat.permit.provisioning.key_current(row.id) {
            return Err(Problem::KeyUnavailable);
        }
        let entry = Ready {
            id: row.id,
            name: row.name,
            suffix: row.suffix,
            group_id: row.group_id,
            key,
            models,
            verified: Instant::now(),
        };
        cache.retain(|name, _| available.iter().any(|g| g.name == *name));
        if cache.len() >= 64 {
            cache.clear();
        }
        cache.insert(group.to_owned(), entry.clone());
        Ok(entry)
    }

    fn select(self, groups: &Groups, group: &str) -> Result<Row, Problem> {
        let account = self.chat.account();
        let realm = account.realm();
        let stable = build_account_key_name(&self.chat.username, group, Some("对话"))
            .filter(|name| name.ends_with("-对话"));
        let owned = |row: &Row| {
            row.group == group
                && (row.name == "xingmang-chat"
                    || (realm == Realm::Xingmang
                        && (stable.as_ref() == Some(&row.name)
                            || row.name.starts_with("xingmang-chat-"))))
        };
        let (rows, prior_ids) = self.list(groups, owned)?;
        if let Some(row) = rows.into_iter().max_by_key(|r| r.id) {
            // A newer stopped or exhausted chat key must not silently fall
            // back to an older sibling or create an unrestricted replacement.
            usable(&row)?;
            return Ok(row);
        }
        let name = if realm == Realm::Legacy {
            "xingmang-chat".to_owned()
        } else {
            stable
                .clone()
                .unwrap_or_else(|| format!("xingmang-chat-{}", crate::now()))
        };
        let limits = ManagedLimits {
            quota: ManagedQuota::Unlimited,
            expires_at: None,
        };
        let create =
            protocol::create_key(realm, groups, &name, group, limits, crate::now() / 1000)?;
        let receipt = self.op(create).map_err(|error| match error {
            Problem::Service(
                Failure::Network | Failure::Timeout | Failure::Offline | Failure::Dns,
            ) => Problem::Unconfirmed,
            _ => error,
        })?;
        let issued_id = if realm == Realm::Legacy {
            let row = protocol::legacy_receipt(account, groups, &receipt)
                .map_err(|_| Problem::Unconfirmed)?;
            if row.name != name || row.group != group || row.limits != limits {
                return Err(Problem::Unconfirmed);
            }
            Some(row.id)
        } else {
            protocol::new_receipt(account, &receipt).map_err(|_| Problem::Unconfirmed)?;
            None
        };
        // No retry on an uncertain mutation. Read back the full listing to
        // prove one unambiguous, newly owned record in the requested group.
        let (mut rows, _) = self.list(groups, owned)?;
        if rows.len() != 1 {
            return Err(Problem::Unconfirmed);
        }
        let row = rows.pop().ok_or(Problem::Unconfirmed)?;
        if row.name != name
            || prior_ids.contains(&row.id)
            || issued_id.is_some_and(|id| id != row.id)
            || row.limits != limits
        {
            return Err(Problem::Unconfirmed);
        }
        usable(&row)?;
        Ok(row)
    }

    fn list(
        self,
        groups: &Groups,
        owned: impl Fn(&Row) -> bool,
    ) -> Result<(Vec<Row>, HashSet<u64>), Problem> {
        let mut ids = HashSet::new();
        let mut matches = Vec::new();
        let mut total = None;
        for page in 1..=1000 {
            let raw = self.op(Op::Page(page))?;
            let batch = decode::page(self.chat.account(), groups, page, &raw)?;
            if total
                .replace(batch.total)
                .is_some_and(|old| old != batch.total)
                || batch.rows.iter().any(|row| !ids.insert(row.id))
                || ids.len() > batch.total
            {
                return Err(Problem::KeyUnavailable);
            }
            matches.extend(batch.rows.into_iter().filter(&owned));
            if ids.len() == batch.total {
                return Ok((matches, ids));
            }
        }
        Err(Problem::KeyUnavailable)
    }
}

fn usable(row: &Row) -> Result<(), Problem> {
    if row.status == KeyStatus::Exhausted || row.limits.quota == ManagedQuota::Remaining(0) {
        return Err(Problem::Quota);
    }
    if row.status != KeyStatus::Enabled
        || row.restricted
        || row.limits.quota == ManagedQuota::Unknown
        || row
            .limits
            .expires_at
            .is_some_and(|t| t <= crate::now() / 1000)
    {
        return Err(Problem::KeyUnavailable);
    }
    Ok(())
}

fn ratio(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str().and_then(Group::parse_ratio))
}

fn echoes(value: &str, credential: &str) -> bool {
    let bare = credential.strip_prefix("sk-").unwrap_or(credential);
    !bare.is_empty() && value.contains(bare)
}

fn model_ids(
    raw: &[u8],
    account: AccountId,
    group: &str,
    login: &str,
    key: Option<&str>,
) -> Result<Vec<String>, Problem> {
    let rows = serde_json::from_slice::<Vec<Value>>(raw).map_err(|_| Failure::Network)?;
    let mut ids = Vec::new();
    let mut seen = HashSet::new();
    for value in &rows {
        let Some(id) = value
            .as_str()
            .or_else(|| key.and_then(|_| value["id"].as_str()))
            .and_then(identifier)
        else {
            continue;
        };
        if echoes(id, login) || key.is_some_and(|k| echoes(id, k)) {
            return Err(Problem::KeyUnavailable);
        }
        if seen.insert(id) && visible_mode(account, group, id).is_some() {
            ids.push(id.to_owned());
        }
    }
    Ok(ids)
}
