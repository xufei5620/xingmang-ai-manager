use super::*;
use crate::{
    Block, Eligibility, Error, Event as QueueEvent, Failure, JobId, Mode, Notice, Operation,
    Outcome, Phase, Platform::*, Policy, Queue, Token, Tool::*,
};

const ALLOWED: Policy = Policy {
    install_enabled: true,
    launch_enabled: true,
    eligibility: Eligibility::Allowed,
};
const INSTALL: Operation = Operation::Install {
    requested: None,
    mode: Mode::Managed,
};
const SIGNER: Publisher<'static> = Publisher::Authenticode("OpenJS Foundation");
const WINDOWS_FILE: Location<'static> = Location::Windows {
    program_files: r"D:\Program Files",
    executable: r"d:\Program Files\nodejs\node.exe",
    protected: true,
};

fn local(version: &str) -> Local<'_> {
    Local {
        node_version: Some(version),
        npm_usable: true,
        ..Local::default()
    }
}

fn managed(version: &str) -> Local<'_> {
    Local {
        using_managed_node: true,
        ..local(version)
    }
}

fn workflow(platform: Platform, initial: Local<'_>) -> Workflow {
    Workflow::start(platform, initial, Purpose::InstallTool, false, false)
}

fn report(flow: &mut Workflow, event: Event<'_>) -> Step {
    flow.report(flow.current().0, event).unwrap()
}

fn checked(publisher: Publisher<'static>) -> Event<'static> {
    Event::Checked {
        publisher,
        version: PINNED_VERSION,
    }
}

fn windows_inspection(active: Local<'_>) -> Event<'_> {
    Event::Inspected {
        location: WINDOWS_FILE,
        publisher: SIGNER,
        installed_version: PINNED_VERSION,
        active,
    }
}

fn install_msi(flow: &mut Workflow, slot: Slot) {
    assert_eq!(report(flow, checked(SIGNER)), Step::RecheckMsi(slot));
    assert_eq!(
        report(flow, checked(SIGNER)),
        Step::Install(Method::Msi(slot))
    );
}

fn dispatch(queue: &mut Queue, id: JobId, expected: Phase) -> Token {
    let Notice::Run(token, phase) = queue.dispatch(|_| ALLOWED).unwrap() else {
        panic!("expected an active job");
    };
    assert_eq!(token.job(), id);
    assert_eq!(phase, expected);
    token
}

#[test]
fn one_preparation_serves_both_tools_and_path_changes_do_not_require_reboot() {
    let mut queue = Queue::with_runtime(Windows, "x86_64", Local::default());
    let first = queue.submit(Claude, INSTALL, ALLOWED).unwrap();
    let token = dispatch(&mut queue, first, Phase::PrepareNode);
    let second = queue.submit(Codex, INSTALL, ALLOWED).unwrap();
    assert_eq!(queue.dispatch(|_| ALLOWED), None);
    let mut flow = workflow(Windows, Local::default());
    install_msi(&mut flow, Slot::First);
    assert_eq!(
        report(&mut flow, Event::Exit(0)),
        Step::Recheck(Method::Msi(Slot::First))
    );
    assert_eq!(
        queue.runtime_finished(token, &flow),
        Err(Error::UnexpectedEvent)
    );
    report(&mut flow, windows_inspection(local(PINNED_VERSION)));
    assert_eq!(
        queue.runtime_finished(token, &flow),
        Ok(Preparation::Finished(vec![]))
    );
    assert_eq!(queue.runtime_finished(token, &flow), Err(Error::Stale));
    let resolve = dispatch(&mut queue, first, Phase::Resolve);
    queue
        .report(resolve, QueueEvent::Failed(Failure::Network), ALLOWED, 0)
        .unwrap();
    dispatch(&mut queue, second, Phase::Resolve);
}

#[test]
fn reboot_releases_only_waiters_and_requires_a_new_post_boot_probe() {
    let mut queue = Queue::with_runtime(Windows, "x86_64", Local::default());
    let ids = [Claude, Codex].map(|tool| queue.submit(tool, INSTALL, ALLOWED).unwrap());
    let token = dispatch(&mut queue, ids[0], Phase::PrepareNode);
    let desktop = queue
        .submit(WorkBuddy, Operation::Launch { native: false }, ALLOWED)
        .unwrap();
    let mut flow = workflow(Windows, Local::default());
    install_msi(&mut flow, Slot::First);
    assert_eq!(
        report(&mut flow, Event::Exit(3010)),
        Step::Done(Completion::RestartRequired)
    );
    assert_eq!(
        queue.runtime_finished(token, &flow),
        Ok(Preparation::RestartRequired(ids.to_vec()))
    );
    assert_eq!(
        queue.submit(Codex, INSTALL, ALLOWED),
        Err(Block::NodeRequired)
    );
    assert!(queue.restart_request(RestartChoice::Now, false).is_err());
    let open = dispatch(&mut queue, desktop, Phase::Launch);
    assert!(queue.restart_request(RestartChoice::Now, false).is_err());
    queue.report(open, QueueEvent::Done, ALLOWED, 0).unwrap();
    assert_eq!(queue.dispatch(|_| ALLOWED), None);
    assert!(!queue.busy());
    assert_eq!(queue.restart_request(RestartChoice::Wait, false), Ok(None));
    assert!(queue.restart_request(RestartChoice::Now, true).is_err());
    assert_eq!(
        queue
            .restart_request(RestartChoice::Now, false)
            .unwrap()
            .unwrap()
            .delay_seconds,
        15
    );
    let mut fresh = Queue::with_runtime(Windows, "x86_64", local(PINNED_VERSION));
    let job = fresh.submit(Codex, INSTALL, ALLOWED).unwrap();
    dispatch(&mut fresh, job, Phase::Resolve);
}

#[test]
fn restart_is_unavailable_off_windows_and_while_installing_or_removing() {
    for platform in [Mac, Linux] {
        let queue = Queue::new(platform, "aarch64", Node::default());
        assert!(queue.restart_request(RestartChoice::Now, false).is_err());
    }
    for op in [INSTALL, Operation::Uninstall { reinstall: false }] {
        let mut queue = Queue::new(Windows, "x86_64", Node::default());
        queue.submit(Codex, op, ALLOWED).unwrap();
        queue.dispatch(|_| ALLOWED).unwrap();
        assert!(queue.restart_request(RestartChoice::Now, false).is_err());
    }
}

#[test]
fn winget_must_pass_independent_path_signer_version_and_npm_checks_or_fall_back() {
    let file = |executable, protected| Location::Windows {
        program_files: r"D:\Program Files",
        executable,
        protected,
    };
    for (location, publisher, installed_version, active) in [
        (
            file(r"D:\Users\tester\node.exe", true),
            SIGNER,
            PINNED_VERSION,
            local(PINNED_VERSION),
        ),
        (
            file(r"D:\Program Files\nodejs\..\node.exe", true),
            SIGNER,
            PINNED_VERSION,
            local(PINNED_VERSION),
        ),
        (
            file(r"D:\Program Files\nodejs\node.exe", false),
            SIGNER,
            PINNED_VERSION,
            local(PINNED_VERSION),
        ),
        (
            WINDOWS_FILE,
            Publisher::Authenticode("Other"),
            PINNED_VERSION,
            local(PINNED_VERSION),
        ),
        (WINDOWS_FILE, SIGNER, "v18.20.0", local(PINNED_VERSION)),
        (WINDOWS_FILE, SIGNER, "unknown", local(PINNED_VERSION)),
        (
            WINDOWS_FILE,
            SIGNER,
            PINNED_VERSION,
            Local {
                npm_usable: false,
                ..local(PINNED_VERSION)
            },
        ),
    ] {
        let mut flow =
            Workflow::start(Windows, Local::default(), Purpose::InstallTool, false, true);
        assert_eq!(
            report(&mut flow, Event::SystemWingetVerified),
            Step::Install(Method::Winget)
        );
        assert_eq!(
            report(&mut flow, Event::Exit(0)),
            Step::Recheck(Method::Winget)
        );
        assert_eq!(
            report(
                &mut flow,
                Event::Inspected {
                    location,
                    publisher,
                    installed_version,
                    active
                }
            ),
            Step::Stage(Slot::First)
        );
        assert_eq!(
            flow.report(2, windows_inspection(local(PINNED_VERSION))),
            Err(Error::Stale)
        );
    }
}

#[test]
fn unusable_msi_installation_exhausts_sources_and_reports_both_waiters() {
    let mut queue = Queue::with_runtime(Windows, "x86_64", local("v18.0.0"));
    let ids = [Claude, Codex].map(|tool| queue.submit(tool, INSTALL, ALLOWED).unwrap());
    let token = dispatch(&mut queue, ids[0], Phase::PrepareNode);
    let mut flow = workflow(Windows, local("v18.0.0"));
    for slot in [Slot::First, Slot::Fallback] {
        install_msi(&mut flow, slot);
        report(&mut flow, Event::Exit(0));
        report(&mut flow, windows_inspection(Local::default()));
    }
    let notices = ids.map(|id| Notice::Finished(id, Outcome::NodeFailed(Failure::NodeUnusable)));
    assert_eq!(
        queue.runtime_finished(token, &flow),
        Ok(Preparation::Finished(notices.to_vec()))
    );
    assert!(queue.dispatch(|_| ALLOWED).is_none());
}

#[test]
fn msi_rechecks_identity_and_does_not_retry_busy_declined_or_cancelled_installs() {
    let mut flow = workflow(Windows, Local::default());
    assert_eq!(flow.report(0, Event::Exit(0)), Err(Error::UnexpectedEvent));
    report(&mut flow, checked(SIGNER));
    assert_eq!(
        report(&mut flow, checked(Publisher::Authenticode("Other"))),
        Step::Stage(Slot::Fallback)
    );
    report(&mut flow, checked(SIGNER));
    assert_eq!(
        report(
            &mut flow,
            Event::Checked {
                publisher: SIGNER,
                version: "v24.0.0"
            }
        ),
        Step::Done(Completion::Failed(Failure::PackageInvalid))
    );
    for (code, outcome) in [
        (1618, Completion::Failed(Failure::ActiveBusy)),
        (1602, Completion::Cancelled),
        (1223, Completion::Cancelled),
    ] {
        let mut flow = workflow(Windows, Local::default());
        install_msi(&mut flow, Slot::First);
        assert_eq!(report(&mut flow, Event::Exit(code)), Step::Done(outcome));
    }
    let mut flow = workflow(Windows, Local::default());
    assert_eq!(
        report(&mut flow, Event::Cancelled),
        Step::Done(Completion::Cancelled)
    );
}

#[test]
fn only_an_active_older_managed_unix_copy_is_refreshed() {
    for platform in [Mac, Linux] {
        for active in [
            local("v20.0.0"),
            managed(PINNED_VERSION),
            managed("v25.2.0"),
        ] {
            let mut queue = Queue::with_runtime(platform, "aarch64", active);
            let id = queue.submit(Grok, INSTALL, ALLOWED).unwrap();
            dispatch(&mut queue, id, Phase::Resolve);
        }
        let old = managed("v20.0.0");
        let mut queue = Queue::with_runtime(platform, "aarch64", old);
        let job = queue.submit(Grok, INSTALL, ALLOWED).unwrap();
        let token = dispatch(&mut queue, job, Phase::PrepareNode);
        let mut flow = workflow(platform, old);
        report(&mut flow, Event::SourceFailed(Failure::Network));
        assert_eq!(
            report(&mut flow, Event::SourceFailed(Failure::Network)),
            Step::RecheckPrevious
        );
        assert_eq!(
            queue.runtime_finished(token, &flow),
            Err(Error::UnexpectedEvent)
        );
        assert!(matches!(
            report(&mut flow, Event::Previous(old)),
            Step::Done(Completion::Ready {
                installed_by: None,
                ..
            })
        ));
        queue.runtime_finished(token, &flow).unwrap();
        dispatch(&mut queue, job, Phase::Resolve);
        let mut failed = workflow(platform, old);
        report(&mut failed, Event::SourceFailed(Failure::DiskFull));
        assert_eq!(
            report(&mut failed, Event::Previous(Local::default())),
            Step::Done(Completion::Failed(Failure::NodeUnusable))
        );
    }
}

#[test]
fn archive_needs_platform_proof_and_pinned_version_and_rolls_back_before_retrying() {
    for (platform, publisher) in [
        (Mac, Publisher::DeveloperId(MAC_TEAM)),
        (Linux, Publisher::PinnedArchive),
    ] {
        let mut flow = workflow(platform, managed("v22.0.0"));
        assert_eq!(
            report(&mut flow, checked(publisher)),
            Step::Install(Method::Archive(Slot::First))
        );
        report(&mut flow, Event::Exit(0));
        let bad = Event::Inspected {
            location: Location::Managed,
            publisher,
            installed_version: "v20.0.0",
            active: managed("v20.0.0"),
        };
        assert_eq!(
            report(&mut flow, bad),
            Step::Restore(Slot::First, Failure::WrongVersion)
        );
        assert_eq!(
            flow.report(flow.current().0, checked(publisher)),
            Err(Error::UnexpectedEvent)
        );
        assert_eq!(
            report(&mut flow, Event::Restored),
            Step::Stage(Slot::Fallback)
        );
        assert_eq!(report(&mut flow, checked(SIGNER)), Step::RecheckPrevious);
    }
}

#[test]
fn certificate_repair_requires_confirmation_then_real_active_version_and_npm() {
    for version in ["v20.11.1", "v22.18.0", "v23.12.0", "v24.5.9"] {
        assert_eq!(local(version).reads_system_certificates(), Some(false));
    }
    for version in ["22.19.0", "v24.6.0", "25.0.0"] {
        assert_eq!(local(version).reads_system_certificates(), Some(true));
    }
    assert_eq!(local("unknown").reads_system_certificates(), None);
    let old = local("v22.18.0");
    assert_eq!(
        old.certificate_hint(Mac, false),
        Some(CertificateHint::Manual)
    );
    assert_eq!(
        old.certificate_hint(Windows, true),
        Some(CertificateHint::Elevated)
    );
    let repair = || Workflow::start(Windows, old, Purpose::UpdateForCertificates, false, false);
    let mut declined = repair();
    assert_eq!(declined.current().1, Step::ConfirmReplacement);
    assert_eq!(
        report(&mut declined, Event::Confirm(false)),
        Step::Done(Completion::Cancelled)
    );
    for active in [old, local(PINNED_VERSION)] {
        let mut flow = repair();
        report(&mut flow, Event::Confirm(true));
        install_msi(&mut flow, Slot::First);
        report(&mut flow, Event::Exit(0));
        let outcome = report(&mut flow, windows_inspection(active));
        if active.node_version == old.node_version {
            assert_eq!(outcome, Step::Done(Completion::Shadowed));
        } else {
            assert!(matches!(
                outcome,
                Step::Done(Completion::Ready {
                    retry_original: true,
                    ..
                })
            ));
        }
    }
    let mut pending = repair();
    report(&mut pending, Event::Confirm(true));
    install_msi(&mut pending, Slot::First);
    assert_eq!(
        report(&mut pending, Event::Exit(3010)),
        Step::Done(Completion::RestartRequired)
    );
}

#[test]
fn detection_failures_are_never_treated_as_missing_runtimes() {
    let failed = Local {
        detection_failed: true,
        ..local(PINNED_VERSION)
    };
    assert_eq!(
        workflow(Windows, failed).current().1,
        Step::Done(Completion::ProbeFailed)
    );
    assert_eq!(failed.node(), Node::default());
    let mut repair = Workflow::start(
        Linux,
        local("v20.1.1"),
        Purpose::UpdateForCertificates,
        false,
        true,
    );
    assert_eq!(
        report(&mut repair, Event::Confirm(true)),
        Step::Stage(Slot::First)
    );
    report(&mut repair, checked(Publisher::PinnedArchive));
    report(&mut repair, Event::Exit(0));
    let state = report(
        &mut repair,
        Event::Inspected {
            location: Location::Managed,
            publisher: Publisher::PinnedArchive,
            installed_version: PINNED_VERSION,
            active: failed,
        },
    );
    assert_eq!(state, Step::Done(Completion::ProbeFailed));
}

#[test]
fn archive_recovery_failure_stops_before_another_download() {
    let mut repair = workflow(Linux, managed("v22.0.0"));
    report(&mut repair, checked(Publisher::PinnedArchive));
    report(&mut repair, Event::Exit(0));
    assert_eq!(
        report(&mut repair, Event::SourceFailed(Failure::PackageInvalid)),
        Step::Restore(Slot::First, Failure::PackageInvalid)
    );
    assert_eq!(
        report(&mut repair, Event::SourceFailed(Failure::ActiveBusy)),
        Step::Done(Completion::RecoveryRequired)
    );
}

#[test]
fn refresh_fallback_is_shared_for_the_batch_and_retried_only_for_a_new_install() {
    let old = managed("v20.0.0");
    let mut queue = Queue::with_runtime(Linux, "x86_64", old);
    let ids = [Claude, Codex].map(|tool| queue.submit(tool, INSTALL, ALLOWED).unwrap());
    let token = dispatch(&mut queue, ids[0], Phase::PrepareNode);
    let mut flow = workflow(Linux, old);
    report(&mut flow, Event::SourceFailed(Failure::DiskFull));
    report(&mut flow, Event::Previous(old));
    queue.runtime_finished(token, &flow).unwrap();
    for id in ids {
        let token = dispatch(&mut queue, id, Phase::Resolve);
        queue
            .report(token, QueueEvent::Failed(Failure::Network), ALLOWED, 0)
            .unwrap();
    }
    let third = queue.submit(Grok, INSTALL, ALLOWED).unwrap();
    let token = dispatch(&mut queue, third, Phase::PrepareNode);
    let mut failed = workflow(Linux, old);
    report(&mut failed, Event::SourceFailed(Failure::DiskFull));
    report(&mut failed, Event::Previous(Local::default()));
    queue.runtime_finished(token, &failed).unwrap();
    let open = queue
        .submit(Grok, Operation::Launch { native: false }, ALLOWED)
        .unwrap();
    assert_eq!(
        queue.dispatch(|_| ALLOWED),
        Some(Notice::Finished(
            open,
            Outcome::Blocked(Block::NodeRequired)
        ))
    );
}

#[test]
fn a_pending_restart_does_not_remove_the_original_tool_during_a_switch() {
    let mut queue = Queue::with_runtime(Windows, "x86_64", Local::default());
    let switch = Operation::Uninstall { reinstall: true };
    let job = queue.submit(Claude, switch.clone(), ALLOWED).unwrap();
    let token = dispatch(&mut queue, job, Phase::PrepareNode);
    let mut flow = workflow(Windows, Local::default());
    install_msi(&mut flow, Slot::First);
    report(&mut flow, Event::Exit(3010));
    assert_eq!(
        queue.runtime_finished(token, &flow),
        Ok(Preparation::RestartRequired(vec![job]))
    );
    assert_eq!(
        queue.submit(Claude, switch, ALLOWED),
        Err(Block::NodeRequired)
    );
    assert!(queue.dispatch(|_| ALLOWED).is_none());
}
