use super::*;
use crate::transport::Body;
use xingmang_storage::{asset_library::Metadata, video_library::MAX_VIDEO_BYTES};

fn fixture() -> (tempfile::TempDir, Session, Videos, Arc<Script>) {
    let root = tempfile::tempdir().unwrap();
    let session = login(Realm::Xingmang);
    let mut videos = service(&session, root.path());
    let script = Arc::<Script>::default();
    videos.gateway = script.clone();
    (root, session, videos, script)
}

#[test]
fn explicit_denials_and_preflight_failures_do_not_leave_paid_intents() {
    let (_root, _session, videos, script) = fixture();
    let stop = AtomicBool::new(false);
    for (i, outcome) in [
        Problem::Offline,
        Problem::Rejected(401),
        Problem::Rejected(422),
        Problem::Rejected(429),
    ]
    .into_iter()
    .enumerate()
    {
        let id = format!("denied-{i}");
        let answer = match outcome {
            Problem::Rejected(status) => Ok(reply(status, json!({"error":{"message":"secret"}}))),
            e => Err(e),
        };
        script.receipts.lock().unwrap().push_back(answer);
        assert_eq!(
            videos.send(request(&id), &stop, |_| {}).unwrap_err(),
            outcome
        );
        assert!(!videos.dispatched(&id));
        assert!(matches!(videos.lookup(&id), Ok(VideoState::Missing)));
    }
    let mut bad = request("missing-library");
    bad.image_asset_ids.push("A".repeat(43));
    assert_eq!(
        videos.send(bad, &stop, |_| {}).unwrap_err(),
        Problem::Source
    );
    assert_eq!(script.posts.load(Ordering::Relaxed), 4);
    assert_eq!(script.polls.load(Ordering::Relaxed), 0);
}

#[test]
fn malformed_duplicate_oversize_and_secret_echo_receipts_remain_unconfirmed() {
    let (_root, session, videos, script) = fixture();
    let stop = AtomicBool::new(false);
    let token = session.auth.as_ref().unwrap().token.as_str();
    for (i, body) in [
        br#"{"id":"a","id":"b"}"#.to_vec(),
        br#"{"id":"a","error":{"message":"no"}}"#.to_vec(),
        br#"[{"id":"task-1"}]"#.to_vec(),
        vec![b'x'; response::MAX_JSON + 1],
        format!(r#"{{"id":"prefix-{token}"}}"#).into_bytes(),
    ]
    .into_iter()
    .enumerate()
    {
        let id = format!("unclear-{i}");
        script.receipts.lock().unwrap().push_back(Ok(Reply {
            status: 200,
            body: Body::new(body),
            relay_id: None,
        }));
        assert_eq!(
            videos.send(request(&id), &stop, |_| {}).unwrap_err(),
            Problem::Unconfirmed
        );
        assert!(videos.dispatched(&id));
    }
    assert_eq!(videos.unconfirmed().unwrap().len(), 5);
    assert!(videos.pending().unwrap().is_empty());
}

#[test]
fn only_a_matching_terminal_state_retires_a_paid_task() {
    let (_root, _session, videos, script) = fixture();
    let stop = AtomicBool::new(false);
    script.states.lock().unwrap().extend([
        Ok(reply(200, json!({"id":"other","status":"failed"}))),
        Ok(reply(200, json!({"id":"task-1","status":"unrecognized"}))),
        Ok(reply(403, json!({"error":"unknown"}))),
        Ok(reply(200, json!({"id":"task-1","status":"cancelled"}))),
    ]);
    let id = "terminal";
    assert_eq!(
        videos.send(request(id), &stop, |_| {}).unwrap_err(),
        Problem::PollRejected
    );
    for _ in 0..2 {
        assert_eq!(
            videos.resume(id, &stop, |_| {}).unwrap_err(),
            Problem::PollRejected
        );
        assert_eq!(videos.pending().unwrap().len(), 1);
    }
    assert_eq!(
        videos.resume(id, &stop, |_| {}).unwrap_err(),
        Problem::Cancelled
    );
    assert_eq!(
        videos.resume(id, &stop, |_| {}).unwrap_err(),
        Problem::Missing
    );
    assert_eq!(script.posts.load(Ordering::Relaxed), 1);
    assert!(script.downloads.lock().unwrap().is_empty());
}

#[test]
fn invalid_descriptors_do_not_publish_and_expired_signed_sources_are_skipped() {
    let (_root, _session, videos, script) = fixture();
    let stop = AtomicBool::new(false);
    let mut states = script.states.lock().unwrap();
    for field in [
        json!({"size_bytes":0}),
        json!({"size_bytes":MAX_VIDEO_BYTES+1}),
        json!({"size_bytes":"123"}),
        json!({"content_type":"text/html"}),
        json!({"sha256":"wrong"}),
        json!({"sha256":"0".repeat(64)}),
        json!({"size_bytes":5}),
    ] {
        let mut packet = json!({"id":"task-1","status":"completed"});
        for (k, v) in field.as_object().unwrap() {
            packet[k] = v.clone();
        }
        states.push_back(Ok(reply(200, packet)));
    }
    states.push_back(Ok(reply(200,json!({"id":"task-1","status":"completed","url":"https://example.test/a","asset_expires_at":1}))));
    drop(states);
    for i in 0..7 {
        let result = if i == 0 {
            videos.send(request("file-checks"), &stop, |_| {})
        } else {
            videos.resume("file-checks", &stop, |_| {})
        };
        assert_eq!(result.unwrap_err(), Problem::Download);
        assert!(videos.library.list().unwrap().is_empty());
        assert_eq!(videos.pending().unwrap().len(), 1);
    }
    videos.resume("file-checks", &stop, |_| {}).unwrap();
    assert_eq!(script.posts.load(Ordering::Relaxed), 1);
    assert_eq!(*script.downloads.lock().unwrap(), [false, false, false]);
}

#[test]
fn extended_poll_outages_and_max_wait_keep_an_existing_receipt_without_wall_clock_sleeps() {
    for failure in [true, false] {
        let (_root, _session, videos, script) = fixture();
        for _ in 0..250 {
            let state = if failure {
                Err(Problem::PollInterrupted)
            } else {
                Ok(reply(200, json!({"id":"task-1","status":"queued"})))
            };
            script.states.lock().unwrap().push_back(state);
        }
        let id = if failure { "outage" } else { "pending" };
        assert_eq!(
            videos
                .send(request(id), &AtomicBool::new(false), |_| {})
                .unwrap_err(),
            Problem::PollInterrupted
        );
        assert_eq!(videos.pending().unwrap().len(), 1);
        assert_eq!(script.posts.load(Ordering::Relaxed), 1);
        let polls = script.polls.load(Ordering::Relaxed);
        assert!(if failure {
            (30..=34).contains(&polls)
        } else {
            (180..=185).contains(&polls)
        });
    }
}

#[test]
fn revoking_a_login_or_stopping_during_save_drops_staging_and_remains_resumable() {
    for logout in [true, false] {
        let (root, session, videos, script) = fixture();
        let mut owner = Some(session);
        let stop = AtomicBool::new(false);
        let result = videos.send(request("late-stop"), &stop, |s| {
            if s == Stage::Saving {
                if logout {
                    owner.take().unwrap().sign_out();
                } else {
                    stop.store(true, Ordering::Release);
                }
            }
        });
        assert_eq!(result.unwrap_err(), Problem::StoppedAfterSend);
        if logout {
            assert!(videos.pending().is_err())
        }
        let later = login(Realm::Xingmang);
        let mut reopened = service(&later, root.path());
        reopened.gateway = script.clone();
        assert!(reopened.library.list().unwrap().is_empty());
        assert_eq!(reopened.pending().unwrap().len(), 1);
        reopened
            .resume("late-stop", &AtomicBool::new(false), |_| {})
            .unwrap();
        assert_eq!(script.posts.load(Ordering::Relaxed), 1);
    }
}

#[test]
fn reentrant_and_other_project_requests_cannot_fetch_the_current_task_twice() {
    let (root, session, mut videos, script) = fixture();
    videos.project = Some("00112233-4455-6677-8899-aabbccddeeff".into());
    let stop = AtomicBool::new(false);
    let other = service(&session, root.path());
    let mut second_window = service(&session, root.path());
    second_window.project = videos.project.clone();
    videos
        .send(request("same-project"), &stop, |s| {
            if s == Stage::Processing {
                assert_eq!(
                    videos.resume("same-project", &stop, |_| {}).unwrap_err(),
                    Problem::Duplicate
                );
                assert_eq!(
                    videos
                        .send(request("same-project"), &stop, |_| {})
                        .unwrap_err(),
                    Problem::Duplicate
                );
                assert!(other.pending().unwrap().is_empty());
                assert!(other.resume("same-project", &stop, |_| {}).is_err());
                assert_eq!(
                    second_window
                        .resume("same-project", &stop, |_| panic!("duplicate resume"))
                        .unwrap_err(),
                    Problem::Duplicate
                );
            }
        })
        .unwrap();
    assert_eq!(script.posts.load(Ordering::Relaxed), 1);
    assert_eq!(script.polls.load(Ordering::Relaxed), 1);
    assert_eq!(script.downloads.lock().unwrap().len(), 1);
}

#[test]
fn a_late_receipt_can_be_recorded_without_reusing_a_revoked_login_or_echoing_its_secret() {
    let (_root, session, videos, _script) = fixture();
    let stop = AtomicBool::new(false);
    let input = request("late-receipt");
    let grant = videos.authorize(&input.group, &input.model, &stop).unwrap();
    let token = session.auth.as_ref().unwrap().token.to_string();
    assert!(session.sign_out());
    assert!(!grant.safe_receipt(&token));
    assert!(grant.safe_receipt("task-123"));
    assert_eq!(grant.check(true), Err(Problem::StoppedAfterSend));
    assert_eq!(
        reply(200, json!({"id":"task-123"}))
            .receipt(&grant)
            .unwrap()
            .0,
        "task-123"
    );
    assert!(reply(200, json!({"id":token})).receipt(&grant).is_err());
}

#[test]
fn only_owned_images_enter_grok_json_and_minimax_form_with_synthetic_filenames() {
    let (root, _session, videos, _script) = fixture();
    let library = AssetLibrary::new(root.path(), videos.account(), || true);
    let png=base64::Engine::decode(&base64::engine::general_purpose::STANDARD,
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=").unwrap();
    let image = library
        .import_bytes(
            png,
            Metadata {
                name: "private-filename.png".into(),
                ..Default::default()
            },
        )
        .unwrap();
    let service = videos.with_sources(library);
    let stop = AtomicBool::new(false);
    let mut input = request("reference");
    let grant = service
        .authorize(&input.group, &input.model, &stop)
        .unwrap();
    input.image_asset_ids.push(image.id.clone());
    input.params.width = Some(1280);
    input.params.height = Some(720);
    let grok = Encoded::build(&service, &input, &grant).unwrap();
    let fields: serde_json::Value = serde_json::from_slice(&grok.body).unwrap();
    assert_eq!(fields["seconds"], "5");
    assert_eq!(fields["width"], 1280);
    assert!(
        fields["image"]
            .as_str()
            .unwrap()
            .starts_with("data:image/png;base64,")
    );
    assert!(!grok.idempotent);
    input.model = "minimax-h3-base".into();
    input.params = xingmang_account_core::video::Parameters {
        mode: Some("i2va".into()),
        ..Default::default()
    };
    let grant = service
        .authorize(&input.group, &input.model, &stop)
        .unwrap();
    let form = Encoded::build(&service, &input, &grant).unwrap();
    assert!(form.idempotent);
    assert!(
        form.content_type
            .starts_with("multipart/form-data; boundary=")
    );
    let text = String::from_utf8_lossy(&form.body);
    assert!(text.contains("name=\"images\"; filename=\"image-1.png\""));
    assert!(!text.contains("private-filename"));
    assert!(!text.contains(&image.id));
    input.image_asset_ids.clear();
    input.params.mode = Some("t2va".into());
    let mini = Encoded::build(&service, &input, &grant).unwrap();
    let fields: serde_json::Value = serde_json::from_slice(&mini.body).unwrap();
    assert!(mini.idempotent);
    assert_eq!(fields["resolution"], "720p");
    assert_eq!(fields["aspect_ratio"], "16:9");
    assert_eq!(fields["prompt_optimization"], false);
}
