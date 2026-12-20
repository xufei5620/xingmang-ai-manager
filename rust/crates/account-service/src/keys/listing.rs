use super::{
    Action, Failure, Groups, KeyManager, KeyStatus, MAX_ID, MAX_TIME, Problem, Realm, Result,
    decode,
};
use serde::Deserialize;
use serde_json::value::RawValue;
use std::{
    collections::HashSet,
    path::Path,
    sync::{Arc, Weak},
    time::{Duration, Instant},
};
use xingmang_billing_core::usage::UsageCost;
use xingmang_cli_config::{
    TOOLS,
    groups::{managed_cli_profile, managed_key_name},
    managed::ManagedQuota,
    post_install::Scope,
};
use xingmang_install_core::Tool;

#[derive(Clone)]
pub struct Query {
    pub page: usize,
    pub page_size: usize,
    pub keyword: String,
}

impl Default for Query {
    fn default() -> Self {
        Self {
            page: 1,
            page_size: 20,
            keyword: String::new(),
        }
    }
}
impl Query {
    pub fn search(mut self, keyword: &str) -> Self {
        self.page = 1;
        self.keyword = keyword.trim().to_owned();
        self
    }

    pub fn page(mut self, page: usize) -> Self {
        self.page = page;
        self
    }

    fn validate(&self) -> Result<()> {
        if !(1..=1_000_000).contains(&self.page)
            || !(1..=100).contains(&self.page_size)
            || self.keyword.encode_utf16().take(65).count() > 64
            || self.keyword.chars().any(char::is_control)
        {
            return Err(Problem::InvalidQuery);
        }
        Ok(())
    }
}

pub struct Page {
    pub page: usize,
    pub page_size: usize,
    pub total: usize,
    pub keys: Vec<Key>,
}

#[derive(Clone)]
pub struct Key {
    pub(super) id: u64,
    pub(super) login: Weak<()>,
    pub(super) page: Weak<()>,
    pub name: String,
    pub group: String,
    pub masked: String,
    pub status: KeyStatus,
    pub unlimited: bool,
    pub remaining: Option<UsageCost>,
    pub used: Option<UsageCost>,
    pub created_at: Option<u64>,
    pub expires_at: Option<u64>,
    pub accessed_at: Option<u64>,
    pub in_use_by: Option<Tool>,
    site: Realm,
}

impl Key {
    pub fn id(&self) -> u64 {
        self.id
    }

    pub fn can_enable(&self) -> bool {
        self.site == Realm::Xingmang
            && matches!(
                self.status,
                KeyStatus::Disabled | KeyStatus::Expired | KeyStatus::Exhausted
            )
    }
}

pub struct ToolLimit {
    pub(super) tool: Tool,
    pub(super) key: Option<Key>,
    pub group: String,
}

impl ToolLimit {
    pub fn tool(&self) -> Tool {
        self.tool
    }
    pub fn key(&self) -> Option<&Key> {
        self.key.as_ref()
    }
}

#[derive(Deserialize, Default)]
struct Batch<'a> {
    #[serde(default, deserialize_with = "decode::present")]
    page: Option<usize>,
    #[serde(default, deserialize_with = "decode::present")]
    page_size: Option<usize>,
    #[serde(default, deserialize_with = "decode::present")]
    total: Option<usize>,
    #[serde(default, deserialize_with = "decode::present")]
    user_id: Option<u64>,
    #[serde(borrow, alias = "tokens", alias = "records", alias = "data")]
    items: Vec<&'a RawValue>,
}

#[derive(Deserialize)]
struct Current {
    status: u8,
    expired_time: i64,
    created_time: Option<u64>,
    accessed_time: Option<u64>,
    used_quota: Option<u64>,
}

#[derive(Deserialize)]
struct Legacy<'a> {
    created_at: Option<&'a str>,
    last_used_at: Option<&'a str>,
    #[serde(borrow)]
    quota_used: Option<&'a RawValue>,
}

fn time(seconds: Option<u64>) -> Result<Option<u64>> {
    if seconds.is_some_and(|t| t > MAX_TIME) {
        return Err(Problem::Incomplete);
    }
    Ok(seconds.filter(|&t| t > 0))
}

struct Inventory<'a> {
    manager: &'a KeyManager,
    groups: Option<Groups>,
    unit: u64,
    page: Weak<()>,
    tools: Vec<(Tool, u64)>,
}

impl Inventory<'_> {
    fn row(&self, raw: &RawValue) -> Result<Key> {
        let account = self.manager.account();
        let (row, created_at, accessed_at, used) = match &self.groups {
            None => {
                let meta: Current =
                    serde_json::from_str(raw.get()).map_err(|_| Problem::Incomplete)?;
                if !(1..=4).contains(&meta.status) || meta.expired_time < -1 {
                    return Err(Problem::Incomplete);
                }
                (
                    decode::current_row(account, raw)?,
                    time(meta.created_time)?,
                    time(meta.accessed_time)?,
                    meta.used_quota,
                )
            }
            Some(groups) => {
                let meta: Legacy<'_> =
                    serde_json::from_str(raw.get()).map_err(|_| Problem::Incomplete)?;
                (
                    decode::legacy_row(account, groups, raw)?,
                    meta.created_at.map(decode::timestamp).transpose()?,
                    meta.last_used_at.map(decode::timestamp).transpose()?,
                    meta.quota_used
                        .map(|n| decode::micros(n, true).map(|m| m.0))
                        .transpose()?,
                )
            }
        };
        let cost = |n| UsageCost::from_quota(n, Some(self.unit));
        let remaining = match row.limits.quota {
            ManagedQuota::Remaining(n) => cost(n),
            _ => None,
        };
        Ok(Key {
            id: row.id,
            login: self.manager.active.clone(),
            page: self.page.clone(),
            name: row.name,
            group: row.group,
            masked: format!("••••••••{}", row.suffix),
            status: row.status,
            unlimited: row.limits.quota == ManagedQuota::Unlimited,
            remaining,
            used: used.and_then(cost),
            created_at,
            expires_at: row.limits.expires_at,
            accessed_at,
            in_use_by: self
                .tools
                .iter()
                .find_map(|&(tool, id)| (id == row.id).then_some(tool)),
            site: account.realm(),
        })
    }

    fn batch(&self, number: usize, size: usize) -> Result<(usize, Vec<Key>)> {
        self.current()?;
        let body = self.manager.send(Action::List(number, size))?;
        let account = self.manager.account();
        let raw = decode::payload(account, &body)?;
        let current = account.realm() == Realm::Xingmang;
        let batch: Batch<'_> = if current && raw.get().starts_with('[') {
            Batch {
                items: serde_json::from_str(raw.get()).map_err(|_| Problem::Incomplete)?,
                ..Batch::default()
            }
        } else {
            serde_json::from_str(raw.get()).map_err(|_| Problem::Incomplete)?
        };
        let count = batch.items.len();
        let total = match batch.total {
            Some(t) => t,
            None if current && number == 1 && count < size => count,
            _ => return Err(Problem::Incomplete),
        };
        if batch.page.is_some_and(|p| p != number)
            || batch
                .page_size
                .is_some_and(|s| s == 0 || s > size || count > s)
            || batch.user_id.is_some_and(|id| id != account.user_id())
            || total as u64 > MAX_ID
            || count > size
            || count > total
        {
            return Err(Problem::Incomplete);
        }
        let mut ids = HashSet::new();
        let mut keys = Vec::with_capacity(count);
        for raw in batch.items {
            let key = self.row(raw)?;
            if !ids.insert(key.id) {
                return Err(Problem::Incomplete);
            }
            keys.push(key);
        }
        self.current()?;
        Ok((total, keys))
    }

    fn current(&self) -> Result<()> {
        self.manager.check()?;
        if self.page.strong_count() == 0 {
            return Err(Failure::Stale.into());
        }
        Ok(())
    }

    // No partial result can prove that a target does not exist. Count actual
    // rows, including on servers that return fewer than 100 per response.
    fn scan(&self, mut accept: impl FnMut(Key)) -> Result<()> {
        let mut seen = HashSet::new();
        let mut expected = None;
        let start = Instant::now();
        for page in 1..=100 {
            if start.elapsed() > Duration::from_secs(90) {
                return Err(Failure::Timeout.into());
            }
            let (total, rows) = self.batch(page, 100)?;
            if total > 10_000
                || expected.replace(total).is_some_and(|n| n != total)
                || seen.len() + rows.len() > total
                || (rows.is_empty() && total != 0)
            {
                return Err(Problem::Incomplete);
            }
            for row in rows {
                if !seen.insert(row.id) {
                    return Err(Problem::Incomplete);
                }
                accept(row);
            }
            if seen.len() == total {
                return self.current();
            }
        }
        Err(Problem::Incomplete)
    }
}

impl KeyManager {
    pub(super) fn listed(&self, id: u64) -> Result<bool> {
        let mut found = false;
        self.inventory(None, false)?
            .scan(|row| found |= row.id == id)?;
        Ok(found)
    }

    fn inventory(&self, tools: Option<(&Path, u64)>, refresh: bool) -> Result<Inventory<'_>> {
        self.check()?;
        let page = if refresh {
            let mut screen = self.state().display.lock().map_err(|_| Failure::Busy)?;
            *screen = Default::default();
            Arc::downgrade(&screen.page)
        } else {
            // The separate limits panel may load concurrently with a page.
            // Its rows do not grant access to the dedicated reveal control.
            self.active.clone()
        };
        let groups = if self.realm() == Realm::Legacy {
            Some(self.directory()?)
        } else {
            None
        };
        let unit = self.unit()?;
        let mut marked = Vec::new();
        if let Some((root, generation)) = tools {
            let scope = Scope {
                account: self.account(),
                generation,
            };
            for tool in TOOLS {
                if let Some(id) = self.permit.provisioning.managed_id(root, scope, tool) {
                    marked.push((tool, id));
                }
            }
        }
        Ok(Inventory {
            manager: self,
            groups,
            unit,
            page,
            tools: marked,
        })
    }

    pub fn list(&self, query: &Query) -> Result<Page> {
        self.read_page(query, None)
    }

    /// Pass the current preview profile root and its login generation. A
    /// missing or externally changed profile omits the marker, never the row.
    pub fn list_for_tools(&self, query: &Query, root: &Path, generation: u64) -> Result<Page> {
        self.read_page(query, Some((root, generation)))
    }

    fn read_page(&self, query: &Query, tools: Option<(&Path, u64)>) -> Result<Page> {
        query.validate()?;
        let inv = self.inventory(tools, true)?;
        let page = query.page;
        let page_size = query.page_size;
        let needle = query.keyword.trim().to_lowercase();
        let offset = (page - 1) * page_size;
        let (total, keys) = if needle.is_empty() {
            let (total, keys) = inv.batch(page, page_size)?;
            if keys.len() != total.saturating_sub(offset).min(page_size) {
                return Err(Problem::Incomplete);
            }
            (total, keys)
        } else {
            let mut matches = 0;
            let mut keys = Vec::new();
            inv.scan(|key| {
                if format!("{} {}", key.name, key.group)
                    .to_lowercase()
                    .contains(&needle)
                {
                    if (offset..offset + page_size).contains(&matches) {
                        keys.push(key);
                    }
                    matches += 1;
                }
            })?;
            (matches, keys)
        };
        inv.current()?;
        self.accept_personal_read(&keys);
        inv.current()?;
        Ok(Page {
            page,
            page_size,
            total,
            keys,
        })
    }

    pub fn tool_limits(&self, root: Option<&Path>, generation: u64) -> Result<Vec<ToolLimit>> {
        let inv = self.inventory(root.map(|path| (path, generation)), false)?;
        let candidates = TOOLS
            .into_iter()
            .filter_map(|tool| {
                let profile = managed_cli_profile(tool, self.realm())?;
                let named = managed_key_name(tool, self.realm(), &self.username, profile.group);
                Some((tool, profile, named))
            })
            .collect::<Vec<_>>();
        let mut limits = candidates
            .iter()
            .map(|(tool, profile, _)| ToolLimit {
                tool: *tool,
                key: None,
                group: profile.group.to_owned(),
            })
            .collect::<Vec<_>>();
        inv.scan(|row| {
            for ((tool, profile, named), limit) in candidates.iter().zip(&mut limits) {
                if row.in_use_by != Some(*tool)
                    && (row.in_use_by.is_some()
                        || (row.name != profile.key_name && named.as_ref() != Some(&row.name)))
                {
                    continue;
                }
                let priority =
                    |k: &Key| (k.in_use_by != Some(*tool), k.group != profile.group, k.id);
                if limit
                    .key
                    .as_ref()
                    .is_none_or(|old| priority(&row) < priority(old))
                {
                    limit.group = if row.group.is_empty() {
                        profile.group.to_owned()
                    } else {
                        row.group.clone()
                    };
                    limit.key = Some(row.clone());
                }
            }
        })?;
        Ok(limits)
    }
}
