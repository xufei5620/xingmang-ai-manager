use super::*;
mod clients;
mod failures;
use crate::{
    Client, Login, Realm, Session,
    sample::Offline,
    transport::{Call, Exchange, Response, Route},
};
use std::sync::{
    Arc,
    atomic::{AtomicU64, AtomicUsize},
};
use xingmang_cli_config::{
    auto_apply::Selection as Pin,
    managed::{
        ManagedLimits, ManagedQuota,
        replacement::{Pending, Phase},
    },
    post_install::Request,
    switch_sync::{Outcome, Selection},
};
use xingmang_route_policy::Line;

struct Preview {
    initial: Scope,
    generation: AtomicU64,
    installed: Vec<Tool>,
    open: Option<Tool>,
    scans: AtomicUsize,
    client_open: AtomicBool,
}

impl Preview {
    fn new(session: &Session, generation: u64, installed: &[Tool]) -> Self {
        Self {
            initial: Scope {
                account: session.installation().unwrap().account(),
                generation,
            },
            generation: AtomicU64::new(generation),
            installed: installed.into(),
            open: None,
            scans: AtomicUsize::new(0),
            client_open: AtomicBool::new(false),
        }
    }
    fn change(&self) {
        self.generation.fetch_add(1, Ordering::AcqRel);
    }
}

impl PreviewChecks for Preview {
    fn client_running(&self, _client: xingmang_cli_config::Destination) -> Running {
        if self.client_open.load(Ordering::Acquire) {
            Running::Open
        } else {
            Running::Closed
        }
    }
    fn scope(&self) -> Option<Scope> {
        Some(Scope {
            generation: self.generation.load(Ordering::Acquire),
            ..self.initial
        })
    }
    fn installed(&self, entry: Tool) -> Status {
        if self.installed.contains(&entry) {
            Status::Verified
        } else {
            Status::NotInstalled
        }
    }
    fn running(&self, entry: Tool) -> Running {
        self.scans.fetch_add(1, Ordering::AcqRel);
        if self.open == Some(entry) {
            Running::Open
        } else {
            Running::Closed
        }
    }
}

fn login(site: Realm) -> Session {
    let username = if site == Realm::Legacy {
        "preview@example.test"
    } else {
        "preview"
    };
    let Login::Verified(session) = Client::sample(site)
        .login(username, "practice-only", true)
        .unwrap()
    else {
        panic!("practice login expected")
    };
    session
}

fn seed(session: &Session, base: &Path, tool: Tool, scope: Scope) {
    let permit = session.installation().unwrap();
    let result = permit.link(
        base,
        Request::installed(tool, scope, 1),
        permit.line(),
        &AtomicBool::new(false),
    );
    assert!(result.outcome.report.linked());
}

fn inspect(session: &Session, base: &Path, state: &Preview) -> Selection {
    let permit = session.installation().unwrap();
    let stop = AtomicBool::new(false);
    let host = permit
        .switch_host(base, state.initial, state, &stop)
        .unwrap();
    Selection::inspect(&host).unwrap()
}

fn prepare(base: &Path, entries: &[Tool]) -> Selection {
    let old = login(Realm::Xingmang);
    let state = Preview::new(&old, 1, entries);
    for tool in entries {
        seed(&old, base, *tool, state.initial);
    }
    let selection = inspect(&old, base, &state);
    assert!(old.sign_out());
    selection
}

#[test]
fn switching_sites_keeps_a_valid_model_and_only_writes_one_desktop_profile() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path();
    let stop = AtomicBool::new(false);
    let old = login(Realm::Xingmang);
    let before = Preview::new(&old, 1, &[Tool::CodexDesktop]);
    old.installation()
        .unwrap()
        .key_menu(base, Tool::CodexDesktop, 1, Line::Direct, &stop)
        .unwrap()
        .choose(101, &stop)
        .unwrap()
        .confirm("gpt-6-astra", &stop)
        .unwrap();
    let selection = inspect(&old, base, &before);
    assert_eq!(selection.scope(), before.initial);
    let selected: Vec<_> = selection
        .candidates()
        .iter()
        .filter(|c| c.selected)
        .map(|c| c.tool)
        .collect();
    assert_eq!(selected, [Tool::CodexDesktop]);
    assert!(old.sign_out());
    let next = login(Realm::Legacy);
    let mut after = Preview::new(&next, 2, &[Tool::CodexDesktop]);
    after.open = Some(Tool::CodexDesktop);
    let permit = next.installation().unwrap();
    let host = permit
        .switch_host(base, after.initial, &after, &stop)
        .unwrap();
    let report = selection.finish(after.initial, &host);
    assert_eq!(report.items.len(), 1);
    assert!(report.items[0].configured(), "{report:?}");
    assert!(!report.restart_hint().is_empty());
    assert!(!format!("{report:?}").contains("sample-"));
    let launch = next
        .installation()
        .unwrap()
        .review_launch(base, Tool::Codex, 2)
        .unwrap();
    assert_eq!(launch.model(), "gpt-6-astra");
    assert_eq!(launch.realm(), Realm::Legacy);
    launch.verify(&stop).unwrap();
}

#[test]
fn identity_and_generation_are_live_checks_and_cannot_be_revived() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path();
    let session = login(Realm::Xingmang);
    let state = Preview::new(&session, 5, &TOOLS);
    let permit = session.installation().unwrap();
    let stop = AtomicBool::new(false);
    let host = permit
        .switch_host(base, state.initial, &state, &stop)
        .unwrap();
    assert!(host.scope().is_some());
    assert_eq!(host.installed(Tool::AntigravityCli), Status::Untrusted);
    state.change();
    assert!(host.scope().is_none());
    state.generation.store(5, Ordering::Release);
    assert!(host.scope().is_none());
    let cancelled = permit
        .switch_host(base, state.initial, &state, &stop)
        .unwrap();
    stop.store(true, Ordering::Release);
    assert!(Selection::inspect(&cancelled).is_none());
    stop.store(false, Ordering::Release);
    assert!(cancelled.scope().is_none());
    let signed_out = permit
        .switch_host(base, state.initial, &state, &stop)
        .unwrap();
    assert!(session.sign_out());
    assert!(signed_out.scope().is_none());
    assert!(
        permit
            .switch_host(base, state.initial, &state, &stop)
            .is_err()
    );
}

#[test]
fn a_manual_change_after_review_and_an_empty_selection_never_write() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path();
    let requested = prepare(base, &[Tool::Codex]);
    let stop = AtomicBool::new(false);
    Client::sample(Realm::Xingmang)
        .manual_models(base, Tool::Codex, Line::Direct, "preview-manual", &stop)
        .unwrap()
        .confirm("gpt-6-astra", &stop)
        .unwrap();
    let pin = Pin::start(base, Tool::Codex).unwrap();
    let old = login(Realm::Xingmang);
    let unchanged = inspect(&old, base, &Preview::new(&old, 1, &[Tool::Codex]));
    assert!(unchanged.candidates().iter().all(|r| !r.selected));
    assert!(old.sign_out());
    let next = login(Realm::Legacy);
    let state = Preview::new(&next, 2, &[Tool::Codex]);
    let permit = next.installation().unwrap();
    let host = permit
        .switch_host(base, state.initial, &state, &stop)
        .unwrap();
    let changed = requested.finish(state.initial, &host);
    assert!(changed.needs_attention());
    assert!(changed.items.iter().all(|item| !item.configured()));
    assert!(unchanged.finish(state.initial, &host).items.is_empty());
    assert_eq!(state.scans.load(Ordering::Acquire), 0);
    pin.current().unwrap();
}
