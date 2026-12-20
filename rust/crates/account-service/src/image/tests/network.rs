use super::*;
use std::sync::Barrier;
use std::thread;

fn answer(status: u16, body: Value) -> Reply {
    Reply {
        status,
        body: Body::new(serde_json::to_vec(&body).unwrap()),
        relay_id: None,
    }
}

#[test]
fn errors_are_closed_and_do_not_echo_provider_fields() {
    let classify = |realm, status, body| answer(status, body).entries(realm, "").err().unwrap();
    for status in [200, 302, 500, 503] {
        assert_eq!(
            classify(
                Realm::Xingmang,
                status,
                json!({"message":"private response"})
            ),
            Problem::Unconfirmed
        );
    }
    let billing = json!({"error":{"type":"billing_error","message":"insufficient balance"}});
    assert_eq!(
        classify(Realm::Legacy, 403, billing.clone()),
        Problem::Relay(crate::chat_stream::StreamError::Balance)
    );
    assert_eq!(
        classify(Realm::Xingmang, 403, billing),
        Problem::Relay(crate::chat_stream::StreamError::Forbidden)
    );
    assert_eq!(
        classify(
            Realm::Xingmang,
            400,
            json!({"error":{"code":"moderation_blocked","message":"private response"}})
        ),
        Problem::Moderation
    );
    assert_eq!(
        classify(
            Realm::Xingmang,
            400,
            json!({"message":"file size must be less than 20 MB"})
        ),
        Problem::LargeReference
    );
    assert_eq!(
        classify(Realm::Legacy, 400, json!({"message":"invalid quality"})),
        Problem::Quality
    );
    assert_eq!(
        classify(
            Realm::Legacy,
            200,
            json!({"data":[{"url":"file:///sample.png"}]})
        ),
        Problem::InvalidImage
    );
    assert_eq!(
        classify(Realm::Legacy, 200, json!({"data":[{"b64_json":"AA=="}]})),
        Problem::InvalidImage
    );
    assert_eq!(
        classify(
            Realm::Legacy,
            200,
            json!({"data":[{"url":format!("data:image/jpeg;base64,{SAMPLE_PNG}")}]})
        ),
        Problem::InvalidImage
    );
}

#[test]
fn alternate_inline_forms_are_limited_and_only_image_markdown_is_actionable() {
    let markdown = format!("![picture](data:image/png;base64,{SAMPLE_PNG})").repeat(12);
    let response = answer(200, json!({"choices":[{"message":{"content":markdown}}]}));
    assert_eq!(response.entries(Realm::Legacy, "").unwrap().len(), 8);
    let response = answer(
        200,
        json!({"choices":[{"message":{"content":"![not remote](https://assets.example.test/a)"}}]}),
    );
    assert!(matches!(
        response.entries(Realm::Legacy, ""),
        Err(Problem::Unconfirmed)
    ));
    let response = answer(
        200,
        json!({"data":[{"url":"https://assets.example.test/a?echo=synthetic-secret"}]}),
    );
    assert!(matches!(
        response.entries(Realm::Legacy, "synthetic-secret"),
        Err(Problem::InvalidImage)
    ));
}

struct Mock {
    posts: AtomicUsize,
    reads: AtomicUsize,
    error: Option<Problem>,
    retry: Option<Problem>,
}
impl Gateway for Mock {
    fn post(
        &self,
        _: &ImageAccess,
        _: Encoded,
        _: Instant,
        begin: &mut dyn FnMut() -> Result<(), Problem>,
        emit: &mut dyn FnMut(Stage),
    ) -> Result<Reply, Problem> {
        begin()?;
        self.posts.fetch_add(1, Ordering::AcqRel);
        if let Some(error) = self.error {
            return Err(error);
        }
        emit(Stage::Processing);
        emit(Stage::Downloading);
        Ok(answer(
            200,
            json!({"data":[{"b64_json":SAMPLE_PNG},{"url":"https://assets.example.test/item"},{"b64_json":SAMPLE_PNG}]}),
        ))
    }
    fn download(&self, _: &str, manual: bool) -> Result<Picture, Problem> {
        self.reads.fetch_add(1, Ordering::AcqRel);
        if !manual {
            return Err(Problem::DownloadHeld);
        }
        if let Some(error) = self.retry {
            return Err(error);
        }
        Ok(fixture())
    }
}

fn mocked(
    session: &Session,
    store: &Arc<Store>,
    error: Option<Problem>,
    retry: Option<Problem>,
) -> (Images, Arc<Mock>) {
    let mut images = service(session, store);
    let gateway = Arc::new(Mock {
        posts: AtomicUsize::new(0),
        reads: AtomicUsize::new(0),
        error,
        retry,
    });
    images.gateway = gateway.clone();
    (images, gateway)
}

#[test]
fn uncertain_post_is_remembered_and_never_retried() {
    let session = login(Realm::Xingmang);
    let (images, mock) = mocked(&session, &Arc::default(), Some(Problem::Unconfirmed), None);
    let stop = AtomicBool::new(false);
    assert_eq!(
        images
            .send(request("gpt-image-2"), &stop, |_| {})
            .unwrap_err(),
        Problem::Unconfirmed
    );
    assert_eq!(
        images
            .send(request("gpt-image-2"), &stop, |_| {})
            .unwrap_err(),
        Problem::Duplicate
    );
    assert_eq!(
        images.retry_download("image-1", &stop, |_| {}).unwrap_err(),
        Problem::DownloadExpired
    );
    assert_eq!(mock.posts.load(Ordering::Acquire), 1);
    assert_eq!(mock.reads.load(Ordering::Acquire), 0);
}

#[test]
fn confirmed_unsent_post_and_interrupted_media_get_cannot_be_confused() {
    let session = login(Realm::Xingmang);
    let store = Arc::<Store>::default();
    let stop = AtomicBool::new(false);
    let (offline, _) = mocked(&session, &store, Some(Problem::Offline), None);
    assert_eq!(
        offline
            .send(request("gpt-image-2"), &stop, |_| {})
            .unwrap_err(),
        Problem::Offline
    );
    assert!(!offline.dispatched("image-1"));
    let (paid, mock) = mocked(&session, &store, None, Some(Problem::Offline));
    assert_eq!(
        paid.send(request("gpt-image-2"), &stop, |_| {})
            .unwrap_err(),
        Problem::DownloadHeld
    );
    assert_eq!(
        paid.retry_download("image-1", &stop, |_| {}).unwrap_err(),
        Problem::DownloadHeld
    );
    assert!(paid.dispatched("image-1"));
    assert!(paid.has_held_download("image-1"));
    assert_eq!(mock.posts.load(Ordering::Acquire), 1);
}

#[test]
fn a_mixed_receipt_reuses_the_local_recovery_without_duplicate_writes() {
    let session = login(Realm::Xingmang);
    let store = Arc::<Store>::default();
    let stop = AtomicBool::new(false);
    let (images, mock) = mocked(&session, &store, None, None);
    store.full.store(true, Ordering::Release);
    assert_eq!(
        images
            .send(request("gpt-image-2"), &stop, |_| {})
            .unwrap_err(),
        Problem::MemoryOnly
    );
    assert!(images.has_held_download("image-1"));
    store.full.store(false, Ordering::Release);
    assert_eq!(images.recover_unsaved(), 2);
    assert_eq!(mock.reads.load(Ordering::Acquire), 1);
    assert_eq!(
        images
            .retry_download("image-1", &stop, |_| {})
            .unwrap()
            .len(),
        3
    );
    assert_eq!(store.writes.lock().unwrap().len(), 3);
    assert_eq!(mock.posts.load(Ordering::Acquire), 1);
}

#[test]
fn retry_restores_order_saves_only_missing_entries_and_never_reposts() {
    let session = login(Realm::Legacy);
    let store = Arc::<Store>::default();
    let (images, mock) = mocked(&session, &store, None, None);
    let stop = AtomicBool::new(false);
    assert_eq!(
        images
            .send(request("gpt-image-2"), &stop, |_| {})
            .unwrap_err(),
        Problem::DownloadHeld
    );
    assert_eq!(store.writes.lock().unwrap().len(), 2);
    assert!(images.has_held_download("image-1"));
    let other = login(Realm::Xingmang);
    assert!(!service(&other, &store).has_held_download("image-1"));
    let assets = images.retry_download("image-1", &stop, |_| {}).unwrap();
    assert_eq!(assets.len(), 3);
    assert_eq!(store.writes.lock().unwrap().len(), 3);
    assert!(!images.has_held_download("image-1"));
    assert_eq!(mock.posts.load(Ordering::Acquire), 1);
    assert_eq!(mock.reads.load(Ordering::Acquire), 2);
}

#[test]
fn expired_links_and_sign_out_block_manual_recovery() {
    for logout in [true, false] {
        let session = login(Realm::Legacy);
        let (images, mock) = mocked(
            &session,
            &Arc::default(),
            None,
            Some(Problem::DownloadExpired),
        );
        let stop = AtomicBool::new(false);
        assert_eq!(
            images
                .send(request("gpt-image-2"), &stop, |_| {})
                .unwrap_err(),
            Problem::DownloadHeld
        );
        if logout {
            assert!(session.sign_out());
        }
        assert!(images.retry_download("image-1", &stop, |_| {}).is_err());
        assert!(!images.has_held_download("image-1"));
        assert_eq!(
            mock.reads.load(Ordering::Acquire),
            if logout { 1 } else { 2 }
        );
    }
}

#[test]
fn a_queued_stop_cannot_resolve_a_key_or_charge_and_duplicate_slots_are_bounded() {
    let session = login(Realm::Xingmang);
    let images = service(&session, &Arc::default());
    let stop = AtomicBool::new(false);
    let guard = Barrier::new(3);
    let release = Barrier::new(3);
    thread::scope(|scope| {
        for i in 0..2 {
            let (guard, release, images, stop) = (&guard, &release, &images, &stop);
            scope.spawn(move || {
                let mut task = request("gpt-image-2");
                task.request_id = format!("active-{i}");
                images
                    .send(task, stop, |s| {
                        if s == Stage::Preparing {
                            guard.wait();
                            release.wait();
                        }
                    })
                    .unwrap()
            });
        }
        guard.wait();
        let cancel = AtomicBool::new(false);
        let canceled = images.send(request("gpt-image-2"), &cancel, |stage| {
            assert_eq!(stage, Stage::Queued);
            cancel.store(true, Ordering::Release)
        });
        release.wait();
        assert_eq!(canceled.unwrap_err(), Problem::Stopped);
    });
    assert!(!images.has_pending_work());
    assert!(!images.dispatched("image-1"));
}
