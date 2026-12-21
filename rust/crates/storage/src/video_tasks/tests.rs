use super::*;
use serde_json::json;
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use xingmang_account_core::Realm;

const PROJECT: &str = "11111111-1111-4111-8111-111111111111";

fn owner(user: u64) -> AccountId {
    AccountId::new(Realm::Xingmang, user).unwrap()
}

fn request(id: &str) -> VideoRequest {
    VideoRequest {
        request_id: id.into(),
        project_id: None,
        group: "生图分组".into(),
        model: "grok-imagine-video".into(),
        prompt: Some("镜头缓慢推近\n海面".into()),
    }
}

fn clip(id: &str) -> FinishedVideo {
    FinishedVideo {
        task_id: id.into(),
        asset_id: "C".repeat(43),
        width: Some(720),
        height: Some(1280),
        duration_seconds: Some(6.0),
    }
}

fn store(root: &Path) -> VideoTaskStore {
    VideoTaskStore::new(root, owner(7), || true)
}

fn submit(store: &VideoTaskStore, id: &str, task_id: &str) -> VideoTask {
    let mut reservation = store.reserve(request(id)).unwrap();
    reservation.mark_sent().unwrap();
    reservation.accept(task_id).unwrap()
}

fn path(base: &Path) -> PathBuf {
    base.join(disk::ROOT)
        .join("xm-account-user-7")
        .join(disk::FILE)
}

#[test]
fn retains_uncertain_requests_across_restarts_without_resubmission() {
    let root = tempfile::tempdir().unwrap();
    let initial = store(root.path());
    drop(initial.reserve(request("stopped")).unwrap());
    assert_eq!(
        initial.lookup(None, "stopped").unwrap(),
        VideoState::Missing
    );
    let mut sent = initial.reserve(request("lost")).unwrap();
    sent.mark_sent().unwrap();
    assert!(sent.mark_sent().is_err());
    let restarted = store(root.path());
    assert_eq!(
        restarted.lookup(None, "lost").unwrap(),
        VideoState::Unconfirmed
    );
    drop(sent);
    assert!(restarted.reserve(request("lost")).is_err());
    assert_eq!(restarted.unconfirmed().unwrap(), [request("lost")]);
    let mut other = request("lost");
    other.project_id = Some(PROJECT.into());
    assert!(restarted.reserve(other).is_err());
    assert!(restarted.lookup(Some(PROJECT), "lost").is_err());
    let mut refused = restarted.reserve(request("refused")).unwrap();
    refused.mark_sent().unwrap();
    refused.reject().unwrap();
    assert_eq!(
        restarted.lookup(None, "refused").unwrap(),
        VideoState::Missing
    );
    assert_eq!(restarted.unconfirmed().unwrap(), [request("lost")]);
}

#[test]
fn a_late_receipt_is_written_only_to_the_charged_account() {
    let root = tempfile::tempdir().unwrap();
    let live = Arc::new(AtomicBool::new(true));
    let gate = live.clone();
    let original = VideoTaskStore::new(root.path(), owner(7), move || gate.load(Ordering::Acquire));
    let mut sent = original.reserve(request("first")).unwrap();
    let mut stopped = original.reserve(request("second")).unwrap();
    sent.mark_sent().unwrap();
    live.store(false, Ordering::Release);
    assert!(stopped.mark_sent().is_err());
    assert!(original.list().is_err());
    assert!(original.reserve(request("next")).is_err());
    let task = sent.accept("movie_1").unwrap();
    let current = VideoTaskStore::new(root.path(), owner(8), || true);
    assert!(current.list().unwrap().is_empty());
    let other = submit(&current, "first", "movie_1");
    assert!(current.finish(&task, &clip("movie_1")).is_err());
    assert!(current.fail(&task).is_err());
    assert_eq!(current.list().unwrap(), [other]);
    let reopened = store(root.path());
    assert_eq!(reopened.list().unwrap(), std::slice::from_ref(&task));
    assert!(reopened.unconfirmed().unwrap().is_empty());
    reopened.finish(&task, &clip("movie_1")).unwrap();
    assert_eq!(
        store(root.path()).lookup(None, "first").unwrap(),
        VideoState::Finished(clip("movie_1"))
    );
    assert!(reopened.reserve(request("first")).is_err());
    let legacy = VideoTaskStore::new(
        root.path(),
        AccountId::new(Realm::Legacy, 7).unwrap(),
        || true,
    );
    assert!(legacy.reserve(request("first")).is_err());
}

#[test]
fn rejects_duplicate_receipts_and_stale_updates_even_when_ids_are_reused() {
    let root = tempfile::tempdir().unwrap();
    let store = store(root.path());
    let old = submit(&store, "first", "task-1");
    let mut second = store.reserve(request("second")).unwrap();
    second.mark_sent().unwrap();
    assert!(second.accept("task-1").is_err());
    assert!(second.task("task-1").is_err());
    assert_eq!(
        store.lookup(None, "second").unwrap(),
        VideoState::Unconfirmed
    );
    store.fail(&old).unwrap();
    let new = submit(&store, "first", "task-1");
    assert!(store.finish(&old, &clip("task-1")).is_err());
    assert!(store.fail(&old).is_err());
    assert!(store.register(&old).is_err());
    assert_eq!(store.list().unwrap(), std::slice::from_ref(&new));
    assert!(store.finish(&new, &clip("different-task")).is_err());
    store.finish(&new, &clip("task-1")).unwrap();
    let mut different = clip("task-1");
    different.asset_id = "A".repeat(43);
    assert!(store.finish(&new, &different).is_err());
    assert!(store.register(&new).is_err());
    assert!(second.accept("task-1").is_err());
    assert_eq!(
        store.lookup(None, "first").unwrap(),
        VideoState::Finished(clip("task-1"))
    );
}

#[test]
fn a_broken_finished_row_does_not_discard_paid_or_uncertain_work() {
    let root = tempfile::tempdir().unwrap();
    let initial = store(root.path());
    let done = submit(&initial, "first", "task-1");
    initial.finish(&done, &clip("task-1")).unwrap();
    let waiting = submit(&initial, "waiting", "task-2");
    initial
        .reserve(request("unclear"))
        .unwrap()
        .mark_sent()
        .unwrap();
    let file = path(root.path());
    let mut data: serde_json::Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    data["finished"]
        .as_array_mut()
        .unwrap()
        .extend([json!(null), json!({"assetId":"../invalid"})]);
    fs::write(&file, serde_json::to_vec(&data).unwrap()).unwrap();
    let reopened = store(root.path());
    assert_eq!(reopened.list().unwrap(), [waiting]);
    assert_eq!(
        reopened.lookup(None, "unclear").unwrap(),
        VideoState::Unconfirmed
    );
    assert_eq!(
        reopened.lookup(None, "first").unwrap(),
        VideoState::Finished(clip("task-1"))
    );
}

#[test]
fn holds_the_last_slot_across_windows_and_releases_an_unsent_claim() {
    let root = tempfile::tempdir().unwrap();
    let first = store(root.path());
    let second = store(root.path());
    let mut locked = Locked::open(&first, true, None).unwrap().unwrap();
    for i in 0..MAX_VIDEO_TASKS - 1 {
        let attempt = locked.data.next().unwrap();
        locked.data.tasks.push(model::Pending {
            submission: Submission {
                request: request(&format!("req-{i}")),
                attempt,
                correlation: None,
            },
            task_id: format!("video-{i}"),
        });
    }
    locked.commit(|| Ok(())).unwrap();
    let results = std::thread::scope(|scope| {
        let left = scope.spawn(|| first.reserve(request("left")));
        let right = scope.spawn(|| second.reserve(request("right")));
        [left.join().unwrap(), right.join().unwrap()]
    });
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert!(results.iter().any(|r| matches!(r, Err(e) if *e==FULL)));
    drop(results);
    let mut last = first.reserve(request("last")).unwrap();
    last.mark_sent().unwrap();
    assert!(second.reserve(request("late")).is_err());
    last.accept(&"T".repeat(256)).unwrap();
    assert_eq!(second.list().unwrap().len(), MAX_VIDEO_TASKS);
    assert!(second.reserve(request("late")).is_err());
}

#[test]
fn bounds_history_without_eviction_of_uncertain_charges() {
    let root = tempfile::tempdir().unwrap();
    let initial = store(root.path());
    let pending = submit(&initial, "recent", "movie-recent");
    let mut locked = Locked::open(&initial, false, None).unwrap().unwrap();
    for n in 0..MAX_FINISHED_VIDEO_TASKS {
        let attempt = locked.data.next().unwrap();
        locked.data.finished.insert(
            0,
            Finished {
                request_id: format!("done-{n}"),
                project_id: None,
                attempt,
                clip: clip(&format!("movie-{n}")),
            },
        );
    }
    for n in 0..MAX_UNCONFIRMED_VIDEO_REQUESTS {
        let attempt = locked.data.next().unwrap();
        locked.data.unconfirmed.push(Submission {
            request: request(&format!("unknown-{n}")),
            attempt,
            correlation: None,
        });
    }
    locked.commit(|| Ok(())).unwrap();
    initial.finish(&pending, &clip("movie-recent")).unwrap();
    let reopened = store(root.path());
    assert_eq!(
        reopened.lookup(None, "done-0").unwrap(),
        VideoState::Missing
    );
    assert_eq!(
        reopened.lookup(None, "done-1").unwrap(),
        VideoState::Finished(clip("movie-1"))
    );
    assert_eq!(
        reopened.lookup(None, "recent").unwrap(),
        VideoState::Finished(clip("movie-recent"))
    );
    assert!(matches!(
        reopened.reserve(request("other")),
        Err(UNCERTAIN_FULL)
    ));
    assert_eq!(
        reopened.unconfirmed().unwrap().len(),
        MAX_UNCONFIRMED_VIDEO_REQUESTS
    );
    assert_eq!(
        reopened.lookup(None, "unknown-0").unwrap(),
        VideoState::Unconfirmed
    );
}

#[test]
fn can_repair_a_verified_receipt_or_save_a_clip_after_a_temporary_write_failure() {
    for register in [true, false] {
        let root = tempfile::tempdir().unwrap();
        let initial = store(root.path());
        let mut sent = initial.reserve(request("sent")).unwrap();
        sent.mark_sent().unwrap();
        // A competing backup rotation prevents publication, after the
        // receipt has already passed account and uniqueness checks.
        let blocker = crate::backup::Backup::lock(&path(root.path())).unwrap();
        assert!(sent.accept("vid-1").is_err());
        assert!(sent.task("another").is_err());
        assert!(sent.accept("other").is_err());
        let task = sent.task("vid-1").unwrap();
        assert!(sent.reject().is_err());
        drop(blocker);
        assert_eq!(
            initial.lookup(None, "sent").unwrap(),
            VideoState::Unconfirmed
        );
        if register {
            initial.register(&task).unwrap();
            initial.register(&task).unwrap();
            assert_eq!(initial.list().unwrap(), std::slice::from_ref(&task));
        }
        let result = clip("vid-1");
        initial.finish(&task, &result).unwrap();
        initial.finish(&task, &result).unwrap();
        assert_eq!(
            store(root.path()).lookup(None, "sent").unwrap(),
            VideoState::Finished(result)
        );
    }
}

#[test]
fn only_safe_metadata_and_complete_run_correlation_can_be_recorded() {
    let root = tempfile::tempdir().unwrap();
    let initial = store(root.path());
    let mut scoped = request("scoped");
    scoped.project_id = Some(PROJECT.into());
    let mut run = VideoCorrelation {
        run_id: "run-6".into(),
        node_id: "node-2".into(),
        attempt_id: "try-1".into(),
        graph_revision: "a".repeat(64),
    };
    let mut sent = initial
        .reserve_for_run(scoped.clone(), Some(run.clone()))
        .unwrap();
    sent.mark_sent().unwrap();
    for invalid in [
        "../escape",
        "https://invalid.test/v",
        "sk-synthetic",
        "a\nb",
        &"T".repeat(257),
    ] {
        assert!(sent.accept(invalid).is_err());
    }
    let task = sent.accept("task-5").unwrap();
    assert!(initial.lookup(None, "scoped").is_err());
    assert_eq!(
        store(root.path()).lookup(Some(PROJECT), "scoped").unwrap(),
        VideoState::Pending(task)
    );
    run.graph_revision = "a".repeat(63);
    assert!(initial.reserve_for_run(request("bad"), Some(run)).is_err());
    for id in [
        "https://invalid.test",
        "a\0b",
        "x-accessToken",
        &"a".repeat(161),
    ] {
        assert!(initial.reserve(request(id)).is_err());
    }
    for prompt in [
        "Bearer synthetic",
        "sk-synthetic",
        "https://invalid.test/download",
        "a\0b",
        "  ",
        &"🦀".repeat(1001),
    ] {
        let mut bad = request("bad-prompt");
        bad.prompt = Some(prompt.into());
        assert_eq!(bad.clone().without_unsafe_prompt().prompt, None);
        assert!(initial.reserve(bad).is_err());
    }
    assert_eq!(scoped.clone().without_unsafe_prompt(), scoped);
    let mut quoting = request("quoting");
    quoting.prompt = Some("参考 https://invalid.test/board 上的构图".into());
    let mut sent = initial.reserve(quoting.without_unsafe_prompt()).unwrap();
    sent.mark_sent().unwrap();
    assert!(sent.accept("task-6").unwrap().request.prompt.is_none());
    let raw = fs::read_to_string(path(root.path())).unwrap();
    assert!(
        !raw.contains("https://") && !raw.contains("synthetic") && !raw.contains("accessToken")
    );
    assert!(!format!("{scoped:?}").contains("海面"));
}

#[test]
fn refuses_corrupt_unowned_oversized_and_linked_ledgers_without_replacing_them() {
    let root = tempfile::tempdir().unwrap();
    let original = store(root.path());
    submit(&original, "paid", "task-1");
    let file = path(root.path());
    let valid = fs::read(&file).unwrap();
    let mut foreign: serde_json::Value = serde_json::from_slice(&valid).unwrap();
    foreign["owner"] = json!("xm-account-user-8");
    let mut unsupported: serde_json::Value = serde_json::from_slice(&valid).unwrap();
    unsupported["version"] = json!(9999);
    for bytes in [
        b"{broken".to_vec(),
        serde_json::to_vec(&foreign).unwrap(),
        serde_json::to_vec(&unsupported).unwrap(),
        vec![b' '; MAX_FILE_BYTES + 1],
    ] {
        fs::write(&file, &bytes).unwrap();
        assert!(original.reserve(request("next")).is_err());
        assert!(original.list().is_err());
        assert_eq!(fs::read(&file).unwrap(), bytes);
    }
    fs::write(&file, &valid).unwrap();
    fs::hard_link(&file, root.path().join("other")).unwrap();
    assert!(original.reserve(request("next")).is_err());
    assert!(original.list().is_err());
    assert_eq!(fs::read(&file).unwrap(), valid);
}

#[test]
fn refuses_state_changes_between_read_and_commit() {
    let root = tempfile::tempdir().unwrap();
    let initial = store(root.path());
    submit(&initial, "paid", "t-1");
    let locked = Locked::open(&initial, false, None).unwrap().unwrap();
    let file = path(root.path());
    let mut changed = fs::read(&file).unwrap();
    changed.push(b' ');
    fs::write(&file, &changed).unwrap();
    assert_eq!(locked.commit(|| Ok(())), Err(CHANGED));
    assert_eq!(fs::read(&file).unwrap(), changed);
}
