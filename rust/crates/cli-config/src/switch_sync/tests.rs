use super::*;
use crate::{
    Destination,
    auto_apply::{Material, Ownership, launch},
    post_install::{Credential, Request},
};
use follow::{Borrowed, Pending, Progress, Update};
use profile::Pin;
use std::{
    cell::{Cell, RefCell},
    path::Path,
    sync::atomic::AtomicBool,
};
use tempfile::tempdir;
use xingmang_account_core::{AccountId, Realm};
use xingmang_route_policy::Line;
use zeroize::Zeroizing;

fn make_loan<'a>(root: &'a Path, tool: Tool, client: Destination) -> Local<'a> {
    let host = Local::new(root, tool);
    crate::prepare(
        root,
        client,
        Realm::Xingmang,
        Line::Direct,
        FIRST,
        Some(crate::default_model(tool).unwrap()),
    )
    .unwrap()
    .apply()
    .unwrap();
    let loan = host
        .borrow(tool, client, Credential::Configured(tool))
        .unwrap();
    host.loan.replace(Some(loan));
    host
}

#[test]
fn only_borrowed_client_keys_follow_after_verified_exit_without_other_edits() {
    for (tool, client) in [
        (Tool::Claude, Tool::ClaudeDesktop.into()),
        (Tool::Codex, Tool::WorkBuddy.into()),
        (Tool::Codex, Destination::international_workbuddy()),
    ] {
        let dir = tempdir().unwrap();
        let mut host = make_loan(dir.path(), tool, client);
        let store = crate::store(host.root, client).unwrap();
        let before = store.snapshot().unwrap();
        let selection = Selection::inspect(&host).unwrap();
        assert!(host.switch(selection).items[0].configured());
        let mut job = host.pending.take().unwrap();
        assert_eq!(job.client(), client);
        for status in [Running::Open, Running::Unknown, Running::Unavailable] {
            let Progress::Deferred(next) = job
                .resume(&host.owner, || Some(host.scope), || status)
                .unwrap()
            else {
                panic!("client must be confirmed closed")
            };
            assert!(store.snapshot().unwrap() == before);
            job = next;
        }
        let Progress::Verified(next) = job
            .resume(&host.owner, || Some(host.scope), || Running::Closed)
            .unwrap()
        else {
            panic!("client did not follow")
        };
        assert_eq!(next.tool(), tool);
        let after = store.snapshot().unwrap();
        assert!(after.has_backup());
        if client.tool == Tool::ClaudeDesktop {
            assert_eq!(
                after.gateway().unwrap(),
                before.gateway().unwrap().replace(FIRST, SECOND)
            );
            assert_eq!(after.desktop(), before.desktop());
            assert_eq!(after.developer(), before.developer());
            assert_eq!(after.owner(), before.owner());
            assert_eq!(after.metadata(), before.metadata());
        } else {
            assert_eq!(
                after.main().unwrap(),
                before.main().unwrap().replace(FIRST, SECOND)
            );
        }
    }
}

#[test]
fn manual_different_unselected_and_cross_site_clients_keep_all_their_files() {
    let tool = Tool::Claude;
    let client = Destination::from(Tool::ClaudeDesktop);
    for cross_site in [false, true] {
        let dir = tempdir().unwrap();
        let mut host = make_loan(dir.path(), tool, client);
        assert!(
            host.borrow(tool, client, Credential::OtherAccountKey)
                .is_err()
        );
        let store = crate::store(host.root, client).unwrap();
        let before = store.snapshot().unwrap();
        let mut selection = Selection::inspect(&host).unwrap();
        if !cross_site {
            assert!(selection.toggle(tool));
        }
        host.scope = Scope {
            account: AccountId::new(
                if cross_site {
                    Realm::Legacy
                } else {
                    Realm::Xingmang
                },
                2,
            )
            .unwrap(),
            generation: 2,
        };
        let report = selection.finish(host.scope, &host);
        assert_eq!(report.items.len(), usize::from(cross_site));
        assert!(report.items.iter().all(Item::configured));
        assert!(host.pending.take().is_none());
        assert!(store.snapshot().unwrap() == before);
    }
    let dir = tempdir().unwrap();
    let host = Local::new(dir.path(), tool);
    crate::prepare(
        host.root,
        client,
        Realm::Xingmang,
        Line::Direct,
        "synthetic-unrelated",
        None,
    )
    .unwrap()
    .apply()
    .unwrap();
    assert!(
        host.borrow(tool, client, Credential::Configured(tool))
            .is_err()
    );
}

#[test]
fn jobs_do_not_outlive_a_generation_or_overwrite_a_later_edit() {
    let client = Destination::from(Tool::ClaudeDesktop);
    for edit in [None, Some(Tool::Claude), Some(Tool::ClaudeDesktop)] {
        let dir = tempdir().unwrap();
        let mut host = make_loan(dir.path(), Tool::Claude, client);
        let selection = Selection::inspect(&host).unwrap();
        assert!(host.switch(selection).items[0].configured());
        let job = host.pending.take().unwrap();
        if let Some(tool) = edit {
            crate::prepare(
                host.root,
                tool,
                Realm::Xingmang,
                Line::Primary,
                "synthetic-edited",
                None,
            )
            .unwrap()
            .apply()
            .unwrap();
        } else {
            host.scope.generation += 1;
        }
        let store = crate::store(host.root, client).unwrap();
        let before = store.snapshot().unwrap();
        assert!(
            job.resume(&host.owner, || Some(host.scope), || Running::Closed)
                .is_err()
        );
        assert!(store.snapshot().unwrap() == before);
    }
}

fn login(id: u64) -> Scope {
    Scope {
        account: AccountId::new(Realm::Xingmang, id).unwrap(),
        generation: id,
    }
}

#[test]
fn sample_exercises_defaults_manual_override_partial_failure_and_empty_selection() {
    let mut host = SampleHost::new(login(1));
    let mut selected = Selection::inspect(&host).unwrap();
    let choices = selected.candidates();
    assert_eq!(
        choices.iter().map(|row| row.tool).collect::<Vec<_>>(),
        crate::TOOLS
    );
    assert!(choices[0].selected);
    assert!(!choices[1].selected && choices[1].eligible());
    assert!(!choices[2].eligible());
    for ignored in [
        Tool::ClaudeDesktop,
        Tool::WorkBuddy,
        Tool::AntigravityCli,
        Tool::AntigravityDesktop,
        Tool::Grok,
    ] {
        assert!(!selected.toggle(ignored));
    }
    assert!(selected.toggle(Tool::Codex));
    let mut empty = Selection::inspect(&host).unwrap();
    assert!(empty.toggle(Tool::Claude));
    host.switch_to(login(2));
    assert_eq!(empty.finish(login(2), &host), Report::default());
    let report = selected.finish(login(2), &host);
    assert_eq!(report.items.len(), 2);
    assert!(report.items[0].configured());
    assert_eq!(
        report.items[1].outcome,
        Outcome::Failed(Failure::Credential)
    );
    assert_eq!(
        report.restart_hint(),
        "Claude Code 仍在运行，需关闭后重新打开才会使用当前账号。"
    );
    assert!(report.needs_attention());
}

#[derive(Clone, Copy, PartialEq)]
enum Action {
    Normal,
    StopAfterSecond,
    StopDuringProbe,
    Skip,
    BadReadBack,
    FirstFails,
}

struct Fake {
    scope: Cell<Option<Scope>>,
    action: Cell<Action>,
    writes: RefCell<Vec<Tool>>,
    probes: RefCell<Vec<Tool>>,
    checks: RefCell<Vec<Tool>>,
    running: Cell<Running>,
}

impl Fake {
    fn new() -> Self {
        Self {
            scope: Cell::new(Some(login(1))),
            action: Cell::new(Action::Normal),
            writes: RefCell::default(),
            probes: RefCell::default(),
            checks: RefCell::default(),
            running: Cell::new(Running::Closed),
        }
    }

    fn switch(&self, action: Action) -> Report {
        let selected = Selection::inspect(self).unwrap();
        self.scope.set(Some(login(2)));
        self.action.set(action);
        self.checks.borrow_mut().clear();
        selected.finish(login(2), self)
    }
}

impl Host for Fake {
    fn scope(&self) -> Option<Scope> {
        self.scope.get()
    }

    fn installed(&self, tool: Tool) -> Status {
        self.checks.borrow_mut().push(tool);
        match self.action.get() {
            Action::Skip if tool == Tool::Grok => Status::DetectionFailed,
            Action::StopDuringProbe => {
                self.scope.set(None);
                Status::Verified
            }
            _ => Status::Verified,
        }
    }

    fn profile(&self, tool: Tool, previous: Scope) -> Result<Profile, Failure> {
        let (source, revision) = match self.action.get() {
            Action::Skip if tool == Tool::Claude => (Source::Official, 1),
            Action::Skip => (Source::Manual, 2),
            _ => (Source::Managed(previous.account), 1),
        };
        Ok(Profile {
            tool,
            source,
            pin: Pin::Sample(revision),
            base: None,
            model: Some(
                if self.scope.get() == Some(previous) {
                    "old"
                } else {
                    "fresh"
                }
                .into(),
            ),
        })
    }

    fn apply(&self, target: Target) -> Result<ReadBack, Failure> {
        let tool = target.tool();
        assert_eq!(target.preferred_model(), Some("fresh"));
        self.writes.borrow_mut().push(tool);
        let mut result = ReadBack::confirmed(tool, target.scope(), Pin::Sample(2));
        match self.action.get() {
            Action::FirstFails | Action::StopAfterSecond if tool == Tool::Claude => {
                return Err(Failure::Expired);
            }
            Action::StopAfterSecond if tool == Tool::Codex => self.scope.set(Some(login(3))),
            Action::BadReadBack => match tool {
                Tool::Claude => result.facts.relay_matches = false,
                Tool::Codex => result.facts.snapshot.tool = Tool::Grok,
                _ => result.facts.snapshot.scope = Some(login(1)),
            },
            _ => {}
        }
        Ok(result)
    }

    fn running(&self, tool: Tool) -> Running {
        self.probes.borrow_mut().push(tool);
        self.running.get()
    }
}

#[test]
fn wrong_realm_user_generation_and_failed_switch_are_rejected_before_inspection() {
    for wrong in [
        Some(login(1)),
        Some(login(3)),
        None,
        Some(Scope {
            generation: 8,
            ..login(2)
        }),
        Some(Scope {
            account: AccountId::new(Realm::Legacy, 2).unwrap(),
            ..login(2)
        }),
    ] {
        let host = Fake::new();
        let selected = Selection::inspect(&host).unwrap();
        host.checks.borrow_mut().clear();
        host.scope.set(wrong);
        let result = selected.finish(login(2), &host);
        assert!(
            result
                .items
                .iter()
                .all(|r| r.outcome == Outcome::Failed(Failure::AccountChanged))
        );
        assert!(host.checks.borrow().is_empty() && host.writes.borrow().is_empty());
    }
    for stale in [
        login(1),
        Scope {
            generation: 1,
            ..login(2)
        },
    ] {
        let host = Fake::new();
        let selected = Selection::inspect(&host).unwrap();
        host.scope.set(Some(stale));
        assert!(selected.finish(stale, &host).needs_attention());
        assert!(host.writes.borrow().is_empty());
    }
}

#[test]
fn failures_continue_but_a_new_login_stops_the_rest_and_keeps_earlier_results() {
    let host = Fake::new();
    host.running.set(Running::Unknown);
    let report = host.switch(Action::FirstFails);
    assert_eq!(*host.writes.borrow(), crate::TOOLS);
    assert_eq!(report.items[0].outcome, Outcome::Failed(Failure::Expired));
    assert!(report.items[1..].iter().all(Item::configured));
    assert_eq!(
        *host.probes.borrow(),
        [Tool::Codex, Tool::CodexDesktop, Tool::Grok]
    );
    assert!(!report.restart_hint().contains("Claude"));
    assert!(report.restart_hint().starts_with("如 Codex"));
    let host = Fake::new();
    let report = host.switch(Action::StopAfterSecond);
    assert_eq!(*host.writes.borrow(), [Tool::Claude, Tool::Codex]);
    assert_eq!(report.items[0].outcome, Outcome::Failed(Failure::Expired));
    assert!(
        report.items[1..]
            .iter()
            .all(|item| item.outcome == Outcome::Failed(Failure::AccountChanged))
    );
    assert!(host.probes.borrow().is_empty());
    let host = Fake::new();
    let report = host.switch(Action::StopDuringProbe);
    assert!(host.writes.borrow().is_empty());
    assert!(report.needs_attention());
}

#[test]
fn changed_profiles_skips_and_failed_readback_never_trigger_a_restart() {
    for action in [Action::Skip, Action::BadReadBack] {
        let host = Fake::new();
        let report = host.switch(action);
        assert!(report.needs_attention());
        assert!(report.restart_hint().is_empty() && host.probes.borrow().is_empty());
        if action == Action::Skip {
            assert!(host.writes.borrow().is_empty());
            assert!(
                report
                    .items
                    .iter()
                    .all(|r| matches!(r.outcome, Outcome::Skipped(_)))
            );
        } else {
            assert!(
                report
                    .items
                    .iter()
                    .all(|r| r.outcome == Outcome::Failed(Failure::ReadBack))
            );
        }
    }
    let report = Fake::new().switch(Action::Normal);
    assert!(report.items.iter().all(Item::configured));
    assert!(!report.needs_attention());
}

const FIRST: &str = "synthetic-switch-first";
const SECOND: &str = "synthetic-switch-second";

fn material(tool: Tool, first: bool) -> Material {
    Material {
        key_id: Some(if first { 17 } else { 18 }),
        key: Zeroizing::new(if first { FIRST } else { SECOND }.to_owned()),
        model: Some(crate::default_model(tool).unwrap().to_owned()),
        menu: Vec::new(),
    }
}

struct Local<'a> {
    root: &'a Path,
    installed: Vec<Tool>,
    revoked: Option<Tool>,
    scope: Scope,
    owner: Ownership,
    loan: RefCell<Option<Borrowed>>,
    pending: RefCell<Option<Pending>>,
}

impl<'a> Local<'a> {
    fn new(root: &'a Path, tool: Tool) -> Self {
        let host = Self {
            root,
            installed: vec![tool],
            revoked: None,
            scope: login(1),
            owner: Ownership::default(),
            loan: RefCell::default(),
            pending: RefCell::default(),
        };
        let profile = Destination::from(tool).tool;
        let outcome = host.owner.sync(
            root,
            Request::installed(profile, host.scope, 1),
            Line::Direct,
            || true,
            &AtomicBool::new(false),
            || Ok(material(profile, true)),
        );
        assert!(outcome.report.linked());
        host
    }

    fn switch(&mut self, selection: Selection) -> Report {
        self.scope = login(2);
        self.owner = Ownership::default();
        selection.finish(self.scope, self)
    }

    fn borrow(
        &self,
        tool: Tool,
        client: Destination,
        credential: Credential,
    ) -> Result<Borrowed, Failure> {
        let model = crate::default_model(tool).unwrap();
        Borrowed::capture(
            self.root,
            client,
            credential,
            model,
            self.scope,
            &self.owner,
        )
    }
}

impl Host for Local<'_> {
    fn scope(&self) -> Option<Scope> {
        Some(self.scope)
    }
    fn installed(&self, tool: Tool) -> Status {
        if self.installed.contains(&tool) {
            Status::Verified
        } else {
            Status::NotInstalled
        }
    }
    fn profile(&self, tool: Tool, previous: Scope) -> Result<Profile, Failure> {
        Profile::inspect(self.root, tool, previous, &self.owner)
    }
    fn apply(&self, target: Target) -> Result<ReadBack, Failure> {
        assert!(target.matches_base(self.root) && target.current());
        let tool = target.tool();
        target.apply(&self.owner, Line::Primary, material(tool, false), || {
            self.revoked != Some(tool)
        })
    }
    fn follow(&self, update: &Update<'_>) {
        if let Some(loan) = self.loan.take() {
            *self.pending.borrow_mut() = Some(loan.pending(update).unwrap());
        }
    }
}

#[test]
fn revoking_one_tool_permit_does_not_cancel_the_other_tools() {
    let dir = tempdir().unwrap();
    let mut host = Local::new(dir.path(), Tool::Claude);
    host.installed.push(Tool::Grok);
    let seeded = host.owner.sync(
        host.root,
        Request::installed(Tool::Grok, host.scope, 1),
        Line::Direct,
        || true,
        &AtomicBool::new(false),
        || Ok(material(Tool::Grok, true)),
    );
    assert!(seeded.report.linked());
    let selection = Selection::inspect(&host).unwrap();
    let store = crate::store(host.root, Tool::Claude).unwrap();
    let before = store.snapshot().unwrap();
    host.revoked = Some(Tool::Claude);
    let report = host.switch(selection);
    assert_eq!(report.items.len(), 2);
    assert_eq!(
        report.items[0].outcome,
        Outcome::Failed(Failure::Unavailable)
    );
    assert!(report.items[1].configured());
    assert!(store.snapshot().unwrap() == before);
}

#[test]
fn desktop_only_and_shared_codex_use_one_transaction_with_recovery_and_new_ownership() {
    for both in [false, true] {
        let dir = tempdir().unwrap();
        let mut host = Local::new(dir.path(), Tool::CodexDesktop);
        if both {
            host.installed.push(Tool::Codex);
        }
        let selected = Selection::inspect(&host).unwrap();
        assert_eq!(
            selected.candidates().iter().filter(|r| r.selected).count(),
            1
        );
        let report = host.switch(selected);
        assert_eq!(report.items.len(), 1);
        assert!(report.items[0].configured());
        assert_eq!(
            report.items[0].tool,
            if both {
                Tool::Codex
            } else {
                Tool::CodexDesktop
            }
        );
        let cli = launch::capture(host.root, Tool::Codex, host.scope, &host.owner).unwrap();
        assert!(cli.matches_key(SECOND).unwrap());
        assert!(!format!("{report:?}").contains("synthetic"));
        crate::prepare_restore(host.root, Tool::Codex)
            .unwrap()
            .apply()
            .unwrap();
        let restored = crate::store(host.root, Tool::Codex)
            .unwrap()
            .snapshot()
            .unwrap();
        assert_eq!(
            launch::read_key(&restored, Tool::Codex).unwrap().as_str(),
            FIRST
        );
    }
}

#[test]
fn externally_changed_files_lose_default_approval_even_when_still_on_a_valid_relay() {
    let dir = tempdir().unwrap();
    let mut host = Local::new(dir.path(), Tool::Claude);
    let initial = Selection::inspect(&host).unwrap();
    crate::prepare(
        host.root,
        Tool::Claude,
        Realm::Xingmang,
        Line::Direct,
        "synthetic-manual",
        None,
    )
    .unwrap()
    .apply()
    .unwrap();
    let store = crate::store(host.root, Tool::Claude).unwrap();
    let before = store.snapshot().unwrap();
    let mut manual = Selection::inspect(&host).unwrap();
    assert!(manual.candidates()[0].eligible() && !manual.candidates()[0].selected);
    assert!(manual.toggle(Tool::Claude));
    let result = host.switch(initial);
    assert!(matches!(result.items[0].outcome, Outcome::Skipped(_)));
    assert!(store.snapshot().unwrap() == before);
    assert!(manual.finish(host.scope, &host).items[0].configured());
}
