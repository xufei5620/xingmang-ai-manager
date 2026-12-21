use super::*;
use crate::{Client, Login, Realm, Session};
use serde_json::json;
mod scenarios;
use std::{
    collections::VecDeque,
    path::Path,
    sync::{Mutex, atomic::AtomicUsize},
};

fn login(realm: Realm) -> Session {
    let user = if realm.supports_video() {
        "preview"
    } else {
        "preview@example.test"
    };
    let Login::Verified(session) = Client::sample(realm).login(user, "example", true).unwrap()
    else {
        panic!("expected a sample session")
    };
    session
}

fn service(session: &Session, root: &Path) -> Videos {
    let chat = session.chat().unwrap();
    let owner = chat.account();
    let watch = chat.clone();
    let library = VideoLibrary::new(root, owner, move || watch.current());
    let watch = chat.clone();
    let tasks = VideoTaskStore::new(root, owner, move || watch.current());
    Videos::new(chat, library, tasks, None)
}

fn request(id: &str) -> Request {
    Request {
        request_id: id.into(),
        group: "图片模型".into(),
        model: "grok-imagine-video-1.5".into(),
        prompt: "练习视频".into(),
        ..Default::default()
    }
}

fn reply(status: u16, data: serde_json::Value) -> Reply {
    Reply {
        status,
        body: crate::encode(&data).unwrap(),
        relay_id: None,
    }
}

#[derive(Default)]
struct Script {
    posts: AtomicUsize,
    polls: AtomicUsize,
    receipts: Mutex<VecDeque<Result<Reply, Problem>>>,
    states: Mutex<VecDeque<Result<Reply, Problem>>>,
    downloads: Mutex<Vec<bool>>,
    corrupt_signed: AtomicBool,
}

impl Gateway for Script {
    fn post(
        &self,
        _: &Grant<'_>,
        _: Encoded,
        mark: &mut dyn FnMut() -> Result<(), Problem>,
    ) -> Result<Reply, Problem> {
        mark()?;
        self.posts.fetch_add(1, Ordering::Relaxed);
        self.receipts
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Ok(reply(200, json!({"id":"task-1"}))))
    }

    fn poll(&self, _: &Grant<'_>, id: &str) -> Result<Reply, Problem> {
        self.polls.fetch_add(1, Ordering::Relaxed);
        self.states
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Ok(reply(200, json!({"id":id,"status":"completed"}))))
    }

    fn download(
        &self,
        _: &Grant<'_>,
        target: Target<'_>,
        output: &mut Transfer<'_>,
    ) -> Result<(), Problem> {
        let signed = matches!(target, Target::Signed(_));
        self.downloads.lock().unwrap().push(signed);
        output.start("video/mp4", Some(sample_clip().len() as u64))?;
        if signed && self.corrupt_signed.load(Ordering::Relaxed) {
            let mut bad = sample_clip().to_vec();
            bad[40] ^= 1;
            return output.push(&bad);
        }
        for chunk in sample_clip().chunks(1024) {
            output.push(chunk)?;
        }
        Ok(())
    }

    fn wait(&self, grant: &Grant<'_>, _: Duration) -> Result<(), Problem> {
        grant.check(true)
    }
}

#[test]
fn sample_persists_a_real_test_pattern_and_a_restart_never_reposts() {
    let root = tempfile::tempdir().unwrap();
    let session = login(Realm::Xingmang);
    let videos = service(&session, root.path());
    let stop = AtomicBool::new(false);
    let mut stages = Vec::new();
    let asset = videos
        .send(request("sample-1"), &stop, |stage| stages.push(stage))
        .unwrap();
    assert_eq!(asset.id.len(), 43);
    assert_eq!(
        videos
            .library
            .read_range(&asset.id, 0, sample_clip().len())
            .unwrap(),
        sample_clip()
    );
    assert!(stages.contains(&Stage::Submitting));
    assert_eq!(stages.last(), Some(&Stage::Saving));
    assert!(videos.dispatched("sample-1"));
    let mut reopened = service(&session, root.path());
    let script = Arc::<Script>::default();
    reopened.gateway = script.clone();
    assert_eq!(
        reopened.resume("sample-1", &stop, |_| {}).unwrap().id,
        asset.id
    );
    assert_eq!(
        reopened
            .send(request("sample-1"), &stop, |_| {})
            .unwrap_err(),
        Problem::Duplicate
    );
    assert_eq!(script.posts.load(Ordering::Relaxed), 0);
    assert_eq!(script.polls.load(Ordering::Relaxed), 0);
    assert!(reopened.pending().unwrap().is_empty());
    assert!(reopened.unconfirmed().unwrap().is_empty());
}

#[test]
fn an_ambiguous_response_survives_restart_and_blocks_replay() {
    let root = tempfile::tempdir().unwrap();
    let session = login(Realm::Xingmang);
    let script = Arc::<Script>::default();
    let mut videos = service(&session, root.path());
    videos.gateway = script.clone();
    let stop = AtomicBool::new(false);
    for (index, response) in [
        Err(Problem::Unconfirmed),
        Ok(reply(502, json!({"id":"ignored"}))),
        Ok(reply(200, json!({"id":"../broken"}))),
        Ok(reply(200, json!({"id":"sk-do-not-store"}))),
        Ok(reply(200, json!({"status":"received"}))),
        Ok(reply(408, json!({"error":"timeout"}))),
    ]
    .into_iter()
    .enumerate()
    {
        let id = format!("ambiguous-{index}");
        script.receipts.lock().unwrap().push_back(response);
        assert_eq!(
            videos.send(request(&id), &stop, |_| {}).unwrap_err(),
            Problem::Unconfirmed
        );
        let mut restarted = service(&session, root.path());
        restarted.gateway = script.clone();
        assert!(matches!(restarted.lookup(&id), Ok(VideoState::Unconfirmed)));
        assert_eq!(
            restarted.send(request(&id), &stop, |_| {}).unwrap_err(),
            Problem::Unconfirmed
        );
        assert_eq!(
            restarted.resume(&id, &stop, |_| {}).unwrap_err(),
            Problem::Unconfirmed
        );
        assert_eq!(script.posts.load(Ordering::Relaxed), index + 1);
    }
    assert_eq!(script.polls.load(Ordering::Relaxed), 0);
}

#[test]
fn cancellation_before_and_after_post_have_distinct_receipts() {
    let root = tempfile::tempdir().unwrap();
    let session = login(Realm::Xingmang);
    let mut videos = service(&session, root.path());
    let script = Arc::<Script>::default();
    videos.gateway = script.clone();
    let stop = AtomicBool::new(false);
    let result = videos.send(request("stop-before"), &stop, |s| {
        if s == Stage::Submitting {
            stop.store(true, Ordering::Release)
        }
    });
    assert_eq!(result.unwrap_err(), Problem::Stopped);
    assert_eq!(script.posts.load(Ordering::Relaxed), 0);
    assert!(matches!(
        videos.lookup("stop-before"),
        Ok(VideoState::Missing)
    ));
    stop.store(false, Ordering::Release);
    let result = videos.send(request("stop-after"), &stop, |s| {
        if s == Stage::Processing {
            stop.store(true, Ordering::Release)
        }
    });
    assert_eq!(result.unwrap_err(), Problem::StoppedAfterSend);
    assert_eq!(videos.pending().unwrap().len(), 1);
    assert_eq!(script.polls.load(Ordering::Relaxed), 0);
    stop.store(false, Ordering::Release);
    let mut restarted = service(&session, root.path());
    restarted.gateway = script.clone();
    let asset = restarted.resume("stop-after", &stop, |_| {}).unwrap();
    assert_eq!(asset.task_id, "task-1");
    assert_eq!(script.posts.load(Ordering::Relaxed), 1);
    assert_eq!(script.polls.load(Ordering::Relaxed), 1);
}

#[test]
fn legacy_and_mismatched_storage_are_rejected_before_any_authorization_or_send() {
    let root = tempfile::tempdir().unwrap();
    let primary = login(Realm::Xingmang);
    let old = login(Realm::Legacy);
    let stop = AtomicBool::new(false);
    let legacy = service(&old, root.path());
    assert!(!legacy.current());
    assert!(legacy.send(request("other"), &stop, |_| panic!()).is_err());
    let mut videos = service(&primary, root.path());
    videos.library = legacy.library;
    assert!(videos.send(request("other"), &stop, |_| panic!()).is_err());
    let mut videos = service(&primary, root.path());
    videos.tasks = legacy.tasks;
    assert!(videos.send(request("other"), &stop, |_| panic!()).is_err());
    assert!(videos.pending().is_err());
    let videos = service(&primary, root.path());
    let mut bad = request("other");
    bad.group = "GPT".into();
    assert!(
        videos
            .send(bad, &stop, |stage| assert_eq!(stage, Stage::Preparing))
            .is_err()
    );
    assert!(videos.unconfirmed().unwrap().is_empty());
}

#[test]
fn polling_recovers_from_outages_and_a_bad_signed_file_uses_a_fresh_relay_writer() {
    let root = tempfile::tempdir().unwrap();
    let session = login(Realm::Xingmang);
    let mut videos = service(&session, root.path());
    let script = Arc::<Script>::default();
    videos.gateway = script.clone();
    script.states.lock().unwrap().extend([
        Err(Problem::PollInterrupted),
        Ok(reply(503,json!({}))),
        Ok(reply(429,json!({}))),
        Ok(reply(200,json!({"id":"task-1","status":"processing","progress":41,"progress_detail":{"health":"delayed"}}))),
        Ok(reply(200,json!({
            "id":"task-1","status":"completed","url":"https://example.test/file?sig=test",
            "sha256":SAMPLE_HASH, "size_bytes":sample_clip().len(), "content_type":"video/mp4"
        }))),
    ]);
    script.corrupt_signed.store(true, Ordering::Release);
    let mut stages = Vec::new();
    let result = videos
        .send(request("recover"), &AtomicBool::new(false), |s| {
            stages.push(s)
        })
        .unwrap();
    assert!(stages.contains(&Stage::Progress(41)));
    assert!(stages.contains(&Stage::Delayed));
    assert_eq!(script.posts.load(Ordering::Relaxed), 1);
    assert_eq!(*script.downloads.lock().unwrap(), [true, false]);
    assert_eq!(
        videos
            .library
            .read_range(&result.id, 0, sample_clip().len())
            .unwrap(),
        sample_clip()
    );
}
