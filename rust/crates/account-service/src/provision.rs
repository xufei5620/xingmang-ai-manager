//! Account-bound CLI setup. Workers can request a link but never obtain the
//! login or tool credential as an API result. Sample and HTTPS clients run
//! the same selection, usage-limit, model and file checks.
use crate::{
    AccountId, Call, Client, Failure, Line, Realm, installation::Installation, now,
    reports::ReportKind, transport::Body,
};
use decode::{Groups, Row};
use std::{
    collections::HashSet,
    path::Path,
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use xingmang_cli_config::{
    auto_apply::{self, Material},
    codex_prefs::{ConfiguredLocale, Locale, isolated},
    groups::{GroupListing, managed_cli_profile, managed_key_name, resolve_group_listing},
    managed::{
        CachedManaged, ManagedCreation, ManagedDecision, ManagedError, ManagedOwner, ManagedRecord,
        ManagedResolver, ManagedSession, ManagedSnapshot, replacement::Pending as Replacement,
    },
    model_choices::{self, ModelChoices},
    post_install::Request,
};
use xingmang_install_core::Tool;

pub(crate) mod decode;
mod picker;
pub(crate) mod protocol;
mod replacement;
pub use picker::{KeyMenu, LaunchReview, ModelMenu, VerifiedLaunch};
pub(crate) use protocol::Op;
pub(crate) use replacement::KeyWrite;
#[cfg(test)]
mod tests;

#[derive(Default)]
pub(crate) struct AccountWork(
    Mutex<Ledger>,
    auto_apply::Ownership,
    pub(crate) crate::keys::State,
    pub(crate) crate::chat::State,
    pub(crate) crate::pricing::State,
    crate::topup::State,
    #[cfg(any(test, feature = "sample"))] crate::orders::State,
);

impl AccountWork {
    pub(crate) fn topup(&self) -> &crate::topup::State {
        &self.5
    }

    #[cfg(any(test, feature = "sample"))]
    pub(crate) fn orders(&self) -> &crate::orders::State {
        &self.6
    }

    pub(crate) fn ownership(&self) -> &auto_apply::Ownership {
        &self.1
    }

    // Hold the same lock as automatic provisioning while changing a key.
    // A busy worker is never a reason to retry a paid-account write.
    pub(crate) fn key_write(&self) -> std::result::Result<KeyWrite<'_>, Failure> {
        self.0.try_lock().map(KeyWrite).map_err(|_| Failure::Busy)
    }

    pub(crate) fn managed_id(
        &self,
        root: &Path,
        scope: xingmang_cli_config::post_install::Scope,
        tool: Tool,
    ) -> Option<u64> {
        let (source, Some(id)) = self.key_source(root, scope, tool).ok()? else {
            return None;
        };
        if source != xingmang_cli_config::post_install::Source::Managed(scope.account) {
            return None;
        }
        if !self.key_current(id) {
            return None;
        }
        self.0
            .try_lock()
            .ok()?
            .cache
            .iter()
            .any(|r| r.tool == tool && r.id == id)
            .then_some(id)
    }
}

#[derive(Default)]
struct Ledger {
    // Only public references are cached. Every use re-reads server metadata.
    cache: Vec<Reference>,
    pending: Vec<Pending>,
}
struct Reference {
    tool: Tool,
    id: u64,
    group: String,
}
struct Pending {
    tool: Tool,
    resolver: ManagedResolver,
    issued: Option<u64>,
}
struct Inventory {
    groups: Groups,
    listing: GroupListing,
    rows: Vec<Row>,
}
struct Attempt<'a> {
    permit: &'a Installation,
    scope: ManagedSession,
    tool: Tool,
    line: Line,
    stop: &'a AtomicBool,
    start: Instant,
}

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum Problem {
    Account(Failure),
    Selection(ManagedError),
    Models,
    Unconfirmed,
    Replacement,
}

impl Problem {
    pub fn message(self, realm: Realm) -> &'static str {
        match self {
            Self::Models => "未能核对这把密钥的可用型号，未写入配置。请检查线路和分组。",
            Self::Unconfirmed => "密钥创建结果待核对，请稍后重新检查。不会再提交一次创建。",
            Self::Replacement => "无法核对密钥换新进度或原额度，请到个人中心核对。",
            Self::Selection(err) => err.message(realm),
            Self::Account(Failure::SessionLost | Failure::Stale | Failure::WrongRealm) => {
                "登录已改变，请重新确认当前账号。"
            }
            Self::Account(Failure::Restricted) => "账号或所选密钥暂不可用，未写入工具配置。",
            Self::Account(Failure::Busy) => "账号工具配置正在同步，请稍后再试。",
            Self::Account(_) => "没有读到完整账号数据，未修改工具配置。请稍后重试。",
        }
    }
}
impl From<Failure> for Problem {
    fn from(f: Failure) -> Self {
        Self::Account(f)
    }
}
impl From<ManagedError> for Problem {
    fn from(e: ManagedError) -> Self {
        Self::Selection(e)
    }
}
type Result<T> = std::result::Result<T, Problem>;

pub struct LinkResult {
    pub outcome: auto_apply::Outcome,
    pub problem: Option<Problem>,
}

const STALE_LOCALE: &str = "登录已改变，请重新确认当前账号。";

impl Installation {
    /// Read only the language choice from the shared trial profile. A permit
    /// can expire during local I/O, including while waiting for a writer.
    pub fn read_codex_locale(
        &self,
        root: &Path,
    ) -> std::result::Result<ConfiguredLocale, &'static str> {
        if !self.current() {
            return Err(STALE_LOCALE);
        }
        let locale = isolated::read_locale(root);
        if !self.current() {
            return Err(STALE_LOCALE);
        }
        locale
    }

    /// Change only the Desktop locale in the preview area. Reuse this
    /// session's ownership registry without requesting account material.
    pub fn apply_codex_locale(
        &self,
        root: &Path,
        generation: u64,
        choice: Locale,
        stop: &AtomicBool,
    ) -> std::result::Result<bool, &'static str> {
        if !self.current() {
            return Err(STALE_LOCALE);
        }
        if stop.load(Ordering::Acquire) {
            return Err("已取消保存 Codex 桌面端语言设置。");
        }
        let scope = xingmang_cli_config::post_install::Scope {
            account: self.account(),
            generation,
        };
        let current = || self.current() && !stop.load(Ordering::Acquire);
        let changed = self
            .provisioning
            .1
            .apply_codex_locale(root, scope, choice, current)?;
        if !current() {
            return Err("任务或登录状态已变化，请重新读取 Codex 桌面端语言设置。");
        }
        Ok(changed)
    }

    /// Change only a verified tool's route, without any account API writes.
    pub fn follow_profile(
        &self,
        root: &Path,
        tool: Tool,
        scope: xingmang_cli_config::post_install::Scope,
        line: Line,
        stop: &AtomicBool,
    ) -> std::result::Result<Option<xingmang_cli_config::Summary>, &'static str> {
        let current =
            || self.current() && self.account() == scope.account && !stop.load(Ordering::Acquire);
        let line = if self.account().realm() == Realm::Legacy {
            self.line()
        } else {
            line
        };
        if !current() {
            return Err(STALE_LOCALE);
        }
        if xingmang_cli_config::TOOLS.contains(&tool)
            && xingmang_cli_config::managed::replacement::get(root, scope.account, tool)?.is_some()
        {
            return Ok(None);
        }
        self.provisioning.1.follow(root, scope, tool, line, current)
    }

    /// Only call after an explicit confirmation for this account and tool.
    /// A pre-existing, unowned profile stops the operation before any network I/O.
    pub fn link(&self, root: &Path, request: Request, line: Line, stop: &AtomicBool) -> LinkResult {
        self.link_checked(root, request, line, stop, None)
    }

    pub(crate) fn link_checked(
        &self,
        root: &Path,
        request: Request,
        line: Line,
        stop: &AtomicBool,
        expected: Option<Replacement>,
    ) -> LinkResult {
        let mut problem = None;
        let selected = std::cell::Cell::new(None::<u64>);
        let current = || {
            request.scope.is_some_and(|s| s.account == self.account())
                && self.current()
                && selected
                    .get()
                    .is_none_or(|id| self.provisioning.key_current(id))
        };
        let line = if self.account().realm() == Realm::Legacy {
            self.line()
        } else {
            line
        };
        let outcome = self
            .provisioning
            .1
            .sync(root, request, line, current, stop, || {
                let scope = request.scope.ok_or("请先登录。")?;
                let attempt = Attempt {
                    permit: self,
                    scope: ManagedSession {
                        account: scope.account,
                        revision: scope.generation,
                    },
                    tool: request.tool,
                    line,
                    stop,
                    start: Instant::now(),
                };
                attempt
                    .material(root, expected, None, &current)
                    .inspect(|m| selected.set(m.key_id))
                    .map_err(|e| {
                        problem = Some(e);
                        e.message(self.account().realm())
                    })
            });
        if outcome.report.linked()
            && current()
            && let (Some(scope), Some(id)) = (request.scope, selected.get())
            && let Err(e) = self
                .provisioning
                .complete_replacement(root, scope, request.tool, id)
        {
            problem = Some(e);
        }
        LinkResult { outcome, problem }
    }

    /// Only the account-switch host receives this transient material. The
    /// old login is never used to authorize the new account's requests.
    pub(crate) fn switch_material(
        &self,
        root: &Path,
        scope: xingmang_cli_config::post_install::Scope,
        tool: Tool,
        preferred: Option<&str>,
        stop: &AtomicBool,
        current: impl Fn() -> bool,
    ) -> Result<Material> {
        if self.account() != scope.account
            || !xingmang_cli_config::TOOLS.contains(&tool)
            || !current()
        {
            return Err(Failure::Stale.into());
        }
        let expected = xingmang_cli_config::managed::replacement::get(root, scope.account, tool)
            .map_err(|_| Problem::Replacement)?;
        Attempt {
            permit: self,
            scope: ManagedSession {
                account: scope.account,
                revision: scope.generation,
            },
            tool,
            line: self.line(),
            stop,
            start: Instant::now(),
        }
        .material(root, expected, preferred, &current)
    }
}

impl Attempt<'_> {
    fn check(&self) -> Result<()> {
        if self.stop.load(Ordering::Acquire)
            || self.scope.account != self.permit.account()
            || !self.permit.current()
        {
            return Err(Failure::Stale.into());
        }
        if self.start.elapsed() > Duration::from_secs(90) {
            return Err(Failure::Timeout.into());
        }
        Ok(())
    }
    fn client(&self) -> &Client {
        &self.permit.owner
    }
    fn account(&self) -> AccountId {
        self.scope.account
    }
    fn realm(&self) -> Realm {
        self.account().realm()
    }
    fn send(&self, client: &Client, call: Call<'_>) -> Result<Body> {
        self.check()?;
        let response = client.request(call)?;
        self.check()?;
        match response.status {
            200..=299 => Ok(response.body),
            401 => Err(Failure::SessionLost.into()),
            402 | 403 => Err(Failure::Restricted.into()),
            429 => Err(Failure::RateLimited.into()),
            _ => Err(Failure::Network.into()),
        }
    }
    fn op(&self, operation: Op) -> Result<Body> {
        let auth = self.permit.authorized()?;
        if self.client().wire.practice_keys() {
            let op = crate::keys::Operation::new(
                auth.account,
                crate::keys::Action::Common(operation),
                &self.permit.provisioning.2,
            );
            return self.send(self.client(), Call::Keys(&auth, op));
        }
        self.send(self.client(), Call::Tool(&auth, operation))
    }

    fn list(&self) -> Result<Inventory> {
        let account = self.account();
        let groups = decode::groups(account, &self.op(Op::Groups)?)?;
        let plans = if self.realm() == Realm::Legacy {
            let auth = self.permit.authorized()?;
            decode::subscriptions(
                account,
                &groups,
                &self.send(
                    self.client(),
                    Call::Report(&auth, ReportKind::Subscriptions),
                )?,
            )?
        } else {
            Vec::new()
        };
        let listing = resolve_group_listing(
            self.realm(),
            self.client().realm(),
            Some(&groups.candidates),
            Some(&plans),
            None,
            now() / 1000,
        )
        .ok_or(ManagedError::GroupUnavailable)?;
        let mut rows = Vec::new();
        let mut ids = HashSet::new();
        let mut total = None;
        for n in 1..=1000 {
            let page = decode::page(account, &groups, n, &self.op(Op::Page(n))?)?;
            if total.replace(page.total).is_some_and(|t| t != page.total)
                || page.rows.iter().any(|r| !ids.insert(r.id))
                || rows.len() + page.rows.len() > page.total
                || (page.rows.is_empty() && page.total > rows.len())
            {
                return Err(ManagedError::Incomplete.into());
            }
            rows.extend(page.rows);
            if rows.len() == page.total {
                self.check()?;
                return Ok(Inventory {
                    groups,
                    listing,
                    rows,
                });
            }
        }
        Err(ManagedError::Incomplete.into())
    }

    fn records<'a>(
        &self,
        inv: &'a Inventory,
        user: &str,
        cache: Option<CachedManaged<'_>>,
    ) -> Result<Vec<ManagedRecord<'a>>> {
        let realm = self.realm();
        let profile = managed_cli_profile(self.tool, realm).ok_or(ManagedError::UnsupportedTool)?;
        let mut result = Vec::with_capacity(inv.rows.len());
        for row in &inv.rows {
            // Match only records from this account's authenticated listing.
            // Never classify a chat key, a mask, or a value from disk as managed.
            if row.account != self.account() {
                return Err(Failure::Stale.into());
            }
            let matching = managed_key_name(self.tool, realm, user, &row.group);
            let fixed = row.name == profile.key_name;
            let name = matching.as_ref() == Some(&row.name);
            let prior = cache.is_some_and(|c| c.id == row.id && c.group == row.group);
            let legacy = realm == Realm::Legacy;
            let owned = if legacy {
                fixed && row.group_id.is_some() && row.group_id == inv.groups.legacy_id(&row.group)
            } else {
                fixed || name || prior
            };
            let owner = if owned {
                ManagedOwner::Confirmed(self.tool)
            } else if fixed || name {
                ManagedOwner::Unconfirmed
            } else {
                ManagedOwner::Other
            };
            result.push(row.managed(owner));
        }
        Ok(result)
    }

    fn select(&self, inv: &Inventory, user: &str, ledger: &mut Ledger) -> Result<ManagedDecision> {
        let cache = ledger
            .cache
            .iter()
            .find(|entry| entry.tool == self.tool)
            .map(|entry| CachedManaged {
                account: self.account(),
                tool: self.tool,
                id: entry.id,
                group: &entry.group,
                all_tools_cached: xingmang_cli_config::TOOLS
                    .iter()
                    .all(|tool| ledger.cache.iter().any(|c| c.tool == *tool)),
            });
        if let Some(old) = cache
            && !inv.rows.iter().any(|r| r.id == old.id)
        {
            return Err(ManagedError::Incomplete.into());
        }
        let records = self.records(inv, user, cache)?;
        let snapshot = ManagedSnapshot {
            session: self.scope,
            groups: &inv.listing,
            total: inv.rows.len(),
            rows: &records,
        };
        self.check()?;
        if let Some(index) = ledger.pending.iter().position(|op| op.tool == self.tool) {
            let pending = &mut ledger.pending[index];
            let result = pending.resolver.read_back(
                Some(self.scope),
                &snapshot,
                pending.issued,
                now() / 1000,
            )?;
            ledger.pending.swap_remove(index);
            return Ok(result);
        }
        let mut resolver = ManagedResolver::new(self.scope, self.tool, user)?;
        let decision = resolver.resolve(Some(self.scope), &snapshot, cache, now() / 1000)?;
        if let ManagedDecision::Create(request) = &decision {
            let op = protocol::create(self.realm(), &inv.groups, request, now() / 1000)?;
            self.check()?;
            // Retain a pending read-back even on a timeout or disconnect. A
            // second click must not automatically create another paid key.
            ledger.pending.push(Pending {
                tool: self.tool,
                resolver,
                issued: None,
            });
            let slot = ledger.pending.last_mut().ok_or(Problem::Unconfirmed)?;
            self.issue(op, request, inv, &mut slot.issued)
                .map_err(|_| Problem::Unconfirmed)?;
        }
        Ok(decision)
    }

    fn issue(
        &self,
        op: Op,
        request: &ManagedCreation,
        inv: &Inventory,
        issued: &mut Option<u64>,
    ) -> Result<()> {
        let raw = self.op(op)?;
        if self.realm() == Realm::Xingmang {
            return Ok(protocol::new_receipt(self.account(), &raw)?);
        }
        let row = protocol::legacy_receipt(self.account(), &inv.groups, &raw)?;
        if row.name != request.name
            || row.group != request.group
            || row.restricted
            || row.limits.quota != request.limits.quota
            || inv.rows.iter().any(|r| r.id == row.id)
        {
            return Err(ManagedError::Conflict.into());
        }
        *issued = Some(row.id);
        if let Some(op) = protocol::end_time(&row, request, now() / 1000)? {
            let updated = protocol::legacy_receipt(self.account(), &inv.groups, &self.op(op)?)?;
            if updated.id != row.id
                || updated.group_id != row.group_id
                || updated.name != row.name
                || updated.limits != request.limits
                || updated.restricted
            {
                return Err(ManagedError::Conflict.into());
            }
        }
        Ok(())
    }
    fn material(
        &self,
        root: &Path,
        expected: Option<Replacement>,
        preferred: Option<&str>,
        current: &dyn Fn() -> bool,
    ) -> Result<Material> {
        let check = || -> Result<()> {
            self.check()?;
            current().then_some(()).ok_or(Failure::Stale.into())
        };
        check()?;
        let mut ledger = self
            .permit
            .provisioning
            .0
            .lock()
            .map_err(|_| Failure::Busy)?;
        check()?;
        let auth = self.permit.authorized()?;
        let profile = self.client().get_profile(&auth)?;
        if profile.account != self.account() {
            return Err(Failure::Stale.into());
        }
        check()?;
        let mut inv = self.list()?;
        check()?;
        let mut decision =
            match self.replacing(root, &mut inv, &profile.name, &mut ledger, expected)? {
                Some(decision) => decision,
                None => self.select(&inv, &profile.name, &mut ledger)?,
            };
        if matches!(decision, ManagedDecision::Create(_)) {
            inv = self.list()?;
            check()?;
            decision = self.select(&inv, &profile.name, &mut ledger)?;
        }
        let ManagedDecision::Ready { id, group, .. } = decision else {
            return Err(Problem::Unconfirmed);
        };
        let row = inv
            .rows
            .iter()
            .find(|r| r.id == id && r.group == group)
            .ok_or(ManagedError::Incomplete)?;
        check()?;
        if !self.permit.provisioning.key_current(id) {
            return Err(Failure::Stale.into());
        }
        let raw = self.op(Op::Detail(id))?;
        let key = protocol::credential(&inv.groups, row, &raw, now() / 1000)?;
        check()?;
        // Never use a login bearer as a model credential, even if repeated
        // by a malformed key-detail response with or without the sk- prefix.
        let raw_key = key.strip_prefix("sk-").unwrap_or(&key);
        let login = auth.token.strip_prefix("sk-").unwrap_or(&auth.token);
        if raw_key == login {
            return Err(Failure::Restricted.into());
        }
        // Keep only an ID/group hint. It must still be revalidated on next use.
        ledger.cache.retain(|r| r.tool != self.tool);
        ledger.cache.push(Reference {
            tool: self.tool,
            id,
            group,
        });
        let mut client = self.client().clone();
        client.route.line = self.line;
        let body = self
            .send(&client, Call::Models(self.realm(), &key))
            .map_err(|_| Problem::Models)?;
        let (model, menu) = if self.tool == Tool::AntigravityCli {
            let menu = model_choices::antigravity_menu(&body).map_err(|_| Problem::Models)?;
            (menu.first().cloned(), menu)
        } else {
            let choices = ModelChoices::parse(self.tool, &body).map_err(|_| Problem::Models)?;
            let chosen = preferred
                .and_then(|wanted| {
                    choices
                        .interactive_ids()
                        .into_iter()
                        .find(|id| id == wanted)
                })
                .or_else(|| choices.recommended().map(str::to_owned));
            (chosen, Vec::new())
        };
        let model = model.ok_or(Problem::Models)?;
        if model.contains(&*key) || menu.iter().any(|m| m.contains(&*key)) {
            return Err(Problem::Models);
        }
        check()?;
        if !self.permit.provisioning.key_current(id) {
            return Err(Failure::Stale.into());
        }
        Ok(Material {
            key_id: Some(id),
            key,
            model: Some(model),
            menu,
        })
    }
}
