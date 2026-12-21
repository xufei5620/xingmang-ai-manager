use super::*;
use std::{
    sync::{Condvar, Mutex, atomic::AtomicUsize},
    time::Duration,
};

#[test]
fn workers_overlap_after_serialized_saves_and_never_exceed_three() {
    let (mut queue, mut p) = fixture(8);
    confirm(&mut queue, &mut p);
    let saved = Mutex::new(HashSet::new());
    let in_flight = AtomicUsize::new(0);
    let maximum = AtomicUsize::new(0);
    let started = Mutex::new(0);
    let group = Condvar::new();
    let mut seq = 0;
    let mut saw_progress = false;
    let queue = run(
        queue,
        &mut p,
        &AtomicBool::new(false),
        || {
            seq += 1;
            format!("r{seq}")
        },
        |snapshot| {
            snapshot.validate().unwrap();
            let mut keys = saved.lock().unwrap();
            for shot in reopen(snapshot).shots {
                if let Some(id) = shot.request_id {
                    keys.insert(id);
                }
            }
            true
        },
        |snapshot, _| {
            saw_progress |= snapshot.shots.iter().any(|s| s.progress == Some(55));
        },
        |work, emit| {
            let Work::Send(ticket, request) = work else {
                panic!("unexpected task")
            };
            assert!(saved.lock().unwrap().contains(ticket.request_id()));
            assert_eq!(request.request_id, ticket.request_id());
            let count = in_flight.fetch_add(1, Ordering::AcqRel) + 1;
            maximum.fetch_max(count, Ordering::AcqRel);
            let mut workers = started.lock().unwrap();
            *workers += 1;
            group.notify_all();
            let (_workers, timeout) = group
                .wait_timeout_while(workers, Duration::from_secs(5), |n| *n < 3)
                .unwrap();
            assert!(!timeout.timed_out());
            emit(Stage::Progress(55));
            in_flight.fetch_sub(1, Ordering::AcqRel);
            Ok(asset('a'))
        },
    );
    assert!(saw_progress);
    assert_eq!(maximum.into_inner(), 3);
    assert_eq!(seq, 8);
    assert_eq!(saved.into_inner().unwrap().len(), 8);
    assert!(!queue.save_failed() && !queue.busy());
    assert!(p.shots.iter().all(|s| s.status == ShotStatus::Done));
}

#[test]
fn a_stop_during_save_and_a_failed_save_never_dispatch_or_automatically_retry() {
    for fail in [false, true] {
        let (mut queue, mut p) = fixture(4);
        confirm(&mut queue, &mut p);
        let stop = AtomicBool::new(false);
        let attempts = AtomicUsize::new(0);
        let mut saves = 0;
        let mut queue = run(
            queue,
            &mut p,
            &stop,
            || "one".into(),
            |_snapshot| {
                saves += 1;
                if !fail {
                    stop.store(true, Ordering::Release);
                }
                !fail
            },
            |_, _| {},
            |_, _| {
                attempts.fetch_add(1, Ordering::AcqRel);
                Err(Problem::Rejected(403))
            },
        );
        assert_eq!(attempts.into_inner(), 0);
        assert_eq!(saves, if fail { 1 } else { 2 });
        assert_eq!(queue.save_failed(), fail);
        queue.retry_saved(true);
        assert!(!queue.busy());
        assert!(reopen(&p).shots.iter().all(|s| s.request_id.is_none()));
    }
}

#[test]
fn stopping_an_active_submission_resumes_the_same_id_without_another_send() {
    let (mut queue, mut p) = fixture(1);
    confirm(&mut queue, &mut p);
    let stop = AtomicBool::new(false);
    let sends = AtomicUsize::new(0);
    let lookups = AtomicUsize::new(0);
    let queue = run(
        queue,
        &mut p,
        &stop,
        || "paid".into(),
        |_| true,
        |_, _| {},
        |work, emit| match work {
            Work::Send(ticket, _) => {
                sends.fetch_add(1, Ordering::AcqRel);
                emit(Stage::Processing);
                stop.store(true, Ordering::Release);
                let start = std::time::Instant::now();
                while !ticket.stop().load(Ordering::Acquire) {
                    assert!(start.elapsed() < Duration::from_secs(5));
                    std::thread::yield_now();
                }
                Err(Problem::StoppedAfterSend)
            }
            Work::Resume(ticket) => {
                assert_eq!(ticket.request_id(), "paid");
                assert!(!ticket.stop().load(Ordering::Acquire));
                lookups.fetch_add(1, Ordering::AcqRel);
                Ok(asset('q'))
            }
            Work::Save(_) => panic!("a save must not reach a worker"),
        },
    );
    assert!(!queue.busy());
    assert_eq!(sends.into_inner(), 1);
    assert_eq!(lookups.into_inner(), 1);
    assert_eq!(p.shots[0].status, ShotStatus::Done);
}

#[test]
fn reopening_many_projects_never_generates_a_new_order() {
    for project_id in ["a", "b"] {
        let mut p = fixture(5).1;
        for (i, shot) in p.shots.iter_mut().enumerate() {
            shot.status = ShotStatus::Generating;
            shot.request_id = Some(format!("r{i}"));
            shot.unrecorded = i == 4;
        }
        let mut queue = Queue::new(owner(), project_id);
        queue.recover(&mut p);
        let calls = AtomicUsize::new(0);
        let queue = run(
            queue,
            &mut p,
            &AtomicBool::new(false),
            || panic!(),
            |_| true,
            |_, _| {},
            |work, _| {
                let Work::Resume(ticket) = work else { panic!() };
                assert_eq!(ticket.project_id(), project_id);
                calls.fetch_add(1, Ordering::AcqRel);
                match ticket.request_id() {
                    "r0" => Ok(asset('a')),
                    "r1" => Err(Problem::Unconfirmed),
                    "r2" => Err(Problem::PollInterrupted),
                    _ => Err(Problem::Missing),
                }
            },
        );
        assert!(!queue.busy());
        assert_eq!(calls.into_inner(), 5);
        assert_eq!(p.shots[0].status, ShotStatus::Done);
        assert!(p.shots[1].unconfirmed);
        assert_eq!(p.shots[2].request_id.as_deref(), Some("r2"));
        assert_eq!(p.shots[3].status, ShotStatus::Idle);
        assert!(p.shots[4].unconfirmed);
    }
}
