use super::*;

#[test]
fn cancellation_racing_a_timeout_rechecks_once_and_preserves_a_known_receipt() {
    let (mut queue, mut p) = fixture(1);
    confirm(&mut queue, &mut p);
    let sent = send(&mut queue, &mut p, "paid").0;
    queue.stop(&mut p);
    queue.finish(&mut p, &sent, Err(Problem::Unconfirmed));
    let lookup = resume(&mut queue, &mut p);
    assert_eq!(lookup.request_id(), "paid");
    queue.finish(&mut p, &lookup, Err(Problem::PollInterrupted));
    assert!(!queue.busy());
    assert!(!p.shots[0].unconfirmed);
    assert_eq!(p.shots[0].request_id.as_deref(), Some("paid"));
    confirm(&mut queue, &mut p);
    let retry = resume(&mut queue, &mut p);
    queue.finish(&mut p, &retry, Ok(asset('r')));
    assert_eq!(p.shots[0].status, ShotStatus::Done);
}

#[test]
fn failed_saves_invalidate_every_unsent_ticket_and_need_fresh_confirmation() {
    let (mut queue, mut p) = fixture(5);
    let plan = queue.plan(&p, Selection::All, &[]).unwrap();
    queue.confirm(&mut p, plan.clone()).unwrap();
    let a = save(&mut queue, &mut p, "a");
    let b = save(&mut queue, &mut p, "b");
    let c = save(&mut queue, &mut p, "c");
    assert!(queue.next(&mut p, || panic!()).is_none());
    assert!(queue.saved(&mut p, &b, false).is_none());
    assert!(queue.save_failed());
    assert!(queue.saved(&mut p, &a, true).is_none());
    assert!(queue.saved(&mut p, &c, true).is_none());
    assert!(
        p.shots
            .iter()
            .all(|s| s.request_id.is_none() && s.status == ShotStatus::Idle)
    );
    queue.retry_saved(false);
    assert_eq!(
        queue.plan(&p, Selection::All, &[]).err().unwrap(),
        SAVE_FAILED
    );
    queue.retry_saved(true);
    assert!(!queue.busy());
    assert!(queue.next(&mut p, || panic!()).is_none());
    assert!(queue.confirm(&mut p, plan).is_err());
    confirm(&mut queue, &mut p);
    assert_eq!(save(&mut queue, &mut p, "new").request_id(), "new");
}

#[test]
fn stop_cancels_unsent_work_only_and_late_sent_receipts_return_to_their_shot() {
    let (mut queue, mut p) = fixture(5);
    p.shots[4].request_id = Some("prior".into());
    p.shots[4].status = ShotStatus::Failed;
    p.shots[4].error = Some("稍后再查".into());
    confirm(&mut queue, &mut p);
    let submitted = send(&mut queue, &mut p, "r1").0;
    let unsent = send(&mut queue, &mut p, "r2").0;
    let saving = save(&mut queue, &mut p, "r3");
    for _ in 0..2 {
        queue.stop(&mut p);
        assert!(submitted.stop().load(Ordering::Acquire));
        assert!(!queue.can_stop());
        assert!(queue.saved(&mut p, &saving, true).is_none());
    }
    queue.finish(&mut p, &unsent, Err(Problem::Stopped));
    queue.finish(&mut p, &submitted, Err(Problem::StoppedAfterSend));
    assert_eq!(queue.checking(), 1);
    assert!(p.shots[0].unrecorded);
    assert!(
        p.shots[1..4]
            .iter()
            .all(|s| s.status == ShotStatus::Idle && s.error.is_none())
    );
    assert_eq!(p.shots[4].request_id.as_deref(), Some("prior"));
    assert_eq!(p.shots[4].error.as_deref(), Some("稍后再查"));
    queue.stop(&mut p);
    let resumed = resume(&mut queue, &mut p);
    assert_eq!(resumed.request_id(), "r1");
    queue.stop(&mut p);
    assert!(!resumed.stop().load(Ordering::Acquire));
    assert!(queue.next(&mut p, || panic!()).is_none());
    queue.finish(&mut p, &submitted, Err(Problem::Stopped));
    assert_eq!(p.shots[0].status, ShotStatus::Generating);
    queue.finish(&mut p, &resumed, Ok(asset('b')));
    assert_eq!(p.shots[0].status, ShotStatus::Done);
    assert!(!queue.busy());
    assert_eq!(queue.checking(), 0);
}

#[test]
fn unknown_charges_survive_reopening_stopping_rejection_and_lost_receipts() {
    let (mut queue, mut p) = fixture(2);
    confirm(&mut queue, &mut p);
    let sent = send(&mut queue, &mut p, "original").0;
    queue.finish(&mut p, &sent, Err(Problem::Unconfirmed));
    queue.stop(&mut p);
    let mut p = reopen(&p);
    let mut queue = Queue::new(owner(), PROJECT);
    queue.recover(&mut p);
    assert!(!queue.busy());
    let plan = queue.plan(&p, Selection::All, &[]).unwrap();
    assert!(plan.requires_ack());
    assert!(plan.message().contains("其中第 1 段"));
    assert!(plan.message().contains("可能产生重复扣费"));
    assert!(queue.confirm(&mut p, plan).is_err());
    for reason in [Problem::Stopped, Problem::Rejected(422)] {
        let mut plan = queue.plan(&p, Selection::One("s1"), &[]).unwrap();
        assert!(plan.requires_ack());
        plan.acknowledge();
        queue.confirm(&mut p, plan).unwrap();
        let (ticket, request) = send(&mut queue, &mut p, "must-not-replace");
        assert_eq!(request.request_id, "original");
        let mut interrupted = reopen(&p);
        assert!(interrupted.shots[0].unrecorded);
        let mut restored = Queue::new(owner(), PROJECT);
        restored.recover(&mut interrupted);
        let query = resume(&mut restored, &mut interrupted);
        restored.finish(&mut interrupted, &query, Err(Problem::Missing));
        assert!(interrupted.shots[0].unconfirmed);
        assert!(!restored.busy());
        queue.finish(&mut p, &ticket, Err(reason));
        assert!(p.shots[0].unconfirmed);
        assert_eq!(p.shots[0].status, ShotStatus::Failed);
        assert_eq!(p.shots[0].request_id.as_deref(), Some("original"));
    }
    let mut plan = queue.plan(&p, Selection::One("s1"), &[]).unwrap();
    plan.acknowledge();
    queue.confirm(&mut p, plan).unwrap();
    let (ticket, _) = send(&mut queue, &mut p, "unused");
    queue.finish(&mut p, &ticket, Ok(asset('a')));
    assert!(!p.shots[0].unconfirmed);
    assert!(p.shots[0].request_id.is_none());
}

#[test]
fn explicit_retry_queries_old_receipt_and_only_missing_permits_a_new_id() {
    let (mut queue, mut p) = fixture(4);
    for (i, shot) in p.shots.iter_mut().enumerate() {
        shot.status = ShotStatus::Failed;
        shot.request_id = Some(format!("old{i}"));
    }
    let plan = queue.plan(&p, Selection::All, &[]).unwrap();
    assert!(
        plan.message()
            .ends_with("其中 4 段将先接回上次已提交的任务，接回成功不再扣费。")
    );
    queue.confirm(&mut p, plan).unwrap();
    let first = resume(&mut queue, &mut p);
    queue.finish(&mut p, &first, Ok(asset('a')));
    let second = resume(&mut queue, &mut p);
    queue.finish(&mut p, &second, Err(Problem::Missing));
    let (new, request) = send(&mut queue, &mut p, "fresh");
    assert_eq!(request.request_id, "fresh");
    assert_eq!(new.shot_id(), "s2");
    queue.finish(&mut p, &new, Ok(asset('b')));
    let third = resume(&mut queue, &mut p);
    queue.finish(&mut p, &third, Err(Problem::Unconfirmed));
    assert!(p.shots[2].unconfirmed);
    let fourth = resume(&mut queue, &mut p);
    queue.stop(&mut p);
    assert!(!fourth.stop().load(Ordering::Acquire));
    queue.finish(&mut p, &fourth, Err(Problem::Missing));
    assert_eq!(p.shots[3].status, ShotStatus::Idle);
    assert!(!queue.busy());
}

#[test]
fn restoration_and_late_callbacks_are_bound_to_attempt_account_and_project() {
    let (mut queue, mut p) = fixture(4);
    let plan = queue.plan(&p, Selection::All, &[]).unwrap();
    queue.confirm(&mut p, plan.clone()).unwrap();
    let ticket = send(&mut queue, &mut p, "same").0;
    let other_account = AccountId::new(Realm::Xingmang, 2).unwrap();
    for (owner, project_id) in [
        (owner(), "other"),
        (other_account, PROJECT),
        (owner(), PROJECT),
    ] {
        let mut restored = Queue::new(owner, project_id);
        let mut copy = reopen(&p);
        restored.recover(&mut copy);
        restored.recover(&mut copy);
        assert_eq!(restored.checking(), 1);
        let lookup = resume(&mut restored, &mut copy);
        assert_eq!(lookup.account(), owner);
        assert_eq!(lookup.project_id(), project_id);
        assert_eq!(lookup.request_id(), "same");
        restored.progress(&mut copy, &ticket, Stage::Saving);
        restored.finish(&mut copy, &ticket, Ok(asset('x')));
        assert!(copy.shots[0].clip.is_none());
        assert!(copy.shots[0].stage.is_none());
        restored.finish(&mut copy, &lookup, Err(Problem::Missing));
        assert!(copy.shots.iter().all(|s| s.status == ShotStatus::Idle));
        assert!(!restored.busy());
    }
    for (account, project_id) in [(owner(), "other"), (other_account, PROJECT)] {
        let mut foreign = Queue::new(account, project_id);
        let mut copy = fixture(4).1;
        assert!(foreign.confirm(&mut copy, plan.clone()).is_err());
    }
    queue.finish(&mut p, &ticket, Ok(asset('a')));
    assert!(p.shots[0].clip.is_some());
}

#[test]
fn invalid_or_reused_identifiers_never_issue_an_ambiguous_paid_request() {
    for id in ["", " / ", "invalid_id", "old"] {
        let (mut queue, mut p) = fixture(2);
        p.shots[0].status = ShotStatus::Failed;
        p.shots[0].request_id = Some("old".into());
        confirm(&mut queue, &mut p);
        let ticket = resume(&mut queue, &mut p);
        queue.finish(&mut p, &ticket, Err(Problem::Missing));
        assert!(queue.next(&mut p, || id.to_string()).is_none());
        assert!(!queue.busy());
        assert_eq!(p.shots[0].status, ShotStatus::Failed);
    }
    let (mut queue, mut p) = fixture(2);
    for shot in &mut p.shots {
        shot.request_id = Some("collision".into());
        shot.status = ShotStatus::Generating;
    }
    queue.recover(&mut p);
    assert!(!queue.busy());
    assert!(p.shots.iter().all(|s| s.unconfirmed));
    assert!(queue.plan(&p, Selection::All, &[]).is_err());
}
