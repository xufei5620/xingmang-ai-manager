use super::*;

enum Behavior {
    RejectFirst,
    SwitchDuringFirst,
    RetirePreferred,
}

struct Script {
    state: Arc<Preview>,
    count: Arc<AtomicUsize>,
    behavior: Behavior,
}

impl Exchange for Script {
    fn practice_keys(&self) -> bool {
        true
    }
    fn send(&self, route: Route, call: Call<'_>) -> Result<Response, AccountFailure> {
        if let Call::Models(..) = &call {
            let first = self.count.fetch_add(1, Ordering::AcqRel) == 0;
            match self.behavior {
                Behavior::RejectFirst if first => return Err(AccountFailure::Network),
                Behavior::SwitchDuringFirst if first => self.state.change(),
                Behavior::RetirePreferred => {
                    return Ok(Response {
                        status: 200,
                        body: crate::transport::Body::new(br#"{"data":["gpt-6-astra"]}"#.to_vec()),
                    });
                }
                _ => {}
            }
        }
        Offline.send(route, call)
    }
}

fn scripted(entries: &[Tool], behavior: Behavior) -> (Session, Arc<Preview>, Arc<AtomicUsize>) {
    let mut session = login(Realm::Legacy);
    let state = Arc::new(Preview::new(&session, 2, entries));
    let calls = Arc::new(AtomicUsize::new(0));
    session.owner.wire = Arc::new(Script {
        state: state.clone(),
        count: calls.clone(),
        behavior,
    });
    (session, state, calls)
}

#[test]
fn first_model_lookup_failure_does_not_cancel_later_tools_or_switch_the_account_back() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path();
    let chosen = prepare(base, &TOOLS);
    let first = Pin::start(base, Tool::Claude).unwrap();
    let (session, state, calls) = scripted(&TOOLS, Behavior::RejectFirst);
    let permit = session.installation().unwrap();
    let stop = AtomicBool::new(false);
    let host = permit
        .switch_host(base, state.initial, state.as_ref(), &stop)
        .unwrap();
    let report = chosen.finish(state.initial, &host);
    assert_eq!(report.items.len(), 3);
    assert_eq!(
        report.items[0].outcome,
        Outcome::Failed(Failure::Credential)
    );
    assert!(
        report.items[1..].iter().all(|r| r.configured()),
        "{report:?}"
    );
    assert_eq!(calls.load(Ordering::Acquire), 3);
    assert_eq!(host.scope(), Some(state.initial));
    assert!(report.needs_attention());
    assert!(report.restart_hint().is_empty());
    first.current().unwrap();
}

#[test]
fn second_switch_during_model_lookup_preserves_every_pin_and_stops_the_remaining_queries() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path();
    let chosen = prepare(base, &TOOLS);
    let pins = TOOLS.map(|t| Pin::start(base, t).unwrap());
    let (session, state, calls) = scripted(&TOOLS, Behavior::SwitchDuringFirst);
    let permit = session.installation().unwrap();
    let stop = AtomicBool::new(false);
    let host = permit
        .switch_host(base, state.initial, state.as_ref(), &stop)
        .unwrap();
    let report = chosen.finish(state.initial, &host);
    assert_eq!(report.items.len(), 3);
    assert!(
        report
            .items
            .iter()
            .all(|item| item.outcome == Outcome::Failed(Failure::AccountChanged))
    );
    assert_eq!(calls.load(Ordering::Acquire), 1);
    assert_eq!(state.scans.load(Ordering::Acquire), 0);
    assert!(host.scope().is_none());
    for pin in pins {
        pin.current().unwrap();
    }
}

#[test]
fn disappeared_model_uses_the_new_account_recommendation_only_after_a_fresh_lookup() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path();
    let chosen = prepare(base, &[Tool::Codex]);
    let (session, state, calls) = scripted(&[Tool::Codex], Behavior::RetirePreferred);
    let permit = session.installation().unwrap();
    let stop = AtomicBool::new(false);
    let host = permit
        .switch_host(base, state.initial, state.as_ref(), &stop)
        .unwrap();
    let report = chosen.finish(state.initial, &host);
    assert!(report.items[0].configured(), "{report:?}");
    assert_eq!(calls.load(Ordering::Acquire), 1);
    let launch = session
        .installation()
        .unwrap()
        .review_launch(base, Tool::Codex, 2)
        .unwrap();
    assert_eq!(launch.model(), "gpt-6-astra");
}

#[test]
fn replacement_stays_bound_to_the_target_account_and_expiry_never_becomes_an_unlimited_issuance() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path();
    let chosen = prepare(base, &[Tool::Codex]);
    let old = Pin::start(base, Tool::Codex).unwrap();
    let (session, state, calls) = scripted(&[Tool::Codex], Behavior::RejectFirst);
    let pending = Pending {
        tool: Tool::Codex,
        old_id: 101,
        phase: Phase::Removed,
        limits: ManagedLimits {
            quota: ManagedQuota::Remaining(1),
            expires_at: Some(1),
        },
    };
    replacement::change(base, state.initial.account, None, Some(pending)).unwrap();
    let permit = session.installation().unwrap();
    let stop = AtomicBool::new(false);
    let host = permit
        .switch_host(base, state.initial, state.as_ref(), &stop)
        .unwrap();
    let report = chosen.finish(state.initial, &host);
    assert_eq!(report.items[0].outcome, Outcome::Failed(Failure::Expired));
    assert!(replacement::get(base, state.initial.account, Tool::Codex).unwrap() == Some(pending));
    assert_eq!(state.scans.load(Ordering::Acquire), 0);
    assert_eq!(calls.load(Ordering::Acquire), 0);
    old.current().unwrap();
}

#[test]
fn installation_removed_between_inspection_and_finish_is_skipped_before_account_data() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path();
    let chosen = prepare(base, &[Tool::Grok]);
    let old = Pin::start(base, Tool::Grok).unwrap();
    let (session, state, calls) = scripted(&[], Behavior::RejectFirst);
    let permit = session.installation().unwrap();
    let stop = AtomicBool::new(false);
    let host = permit
        .switch_host(base, state.initial, state.as_ref(), &stop)
        .unwrap();
    let report = chosen.finish(state.initial, &host);
    assert_eq!(report.items.len(), 1);
    assert!(matches!(report.items[0].outcome, Outcome::Skipped(_)));
    assert_eq!(calls.load(Ordering::Acquire), 0);
    assert_eq!(state.scans.load(Ordering::Acquire), 0);
    old.current().unwrap();
}
