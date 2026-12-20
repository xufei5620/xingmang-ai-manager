use super::*;
use crate::{Client, Login, Realm, Session, transport::Body};
use serde_json::{Value, json};
use std::sync::{Mutex, atomic::AtomicUsize};

mod network;
mod protocol;

const GROUP: &str = "图片模型";
const SOURCE: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const SECOND: &str = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

fn login(realm: Realm) -> Session {
    let name = if realm == Realm::Legacy {
        "preview@example.test"
    } else {
        "preview"
    };
    let Login::Verified(session) = Client::sample(realm).login(name, "example", true).unwrap()
    else {
        panic!("expected a sample session")
    };
    session
}

fn request(model: &str) -> Request {
    Request {
        request_id: "image-1".to_owned(),
        group: GROUP.to_owned(),
        model: model.to_owned(),
        prompt: "示例描述\n保留换行".to_owned(),
        ..Default::default()
    }
}

fn fixture() -> Picture {
    response::inline(SAMPLE_PNG).unwrap()
}

#[derive(Default)]
struct Store {
    owner: Option<AccountId>,
    reads: AtomicUsize,
    writes: Mutex<Vec<(AccountId, bool)>>,
    refuse: AtomicBool,
    full: AtomicBool,
}

impl ImageStore for Arc<Store> {
    fn prepare(&self, account: AccountId) -> Result<Arc<dyn PaidStore>, Problem> {
        if self.owner.is_some_and(|owner| owner != account) || self.refuse.load(Ordering::Acquire) {
            return Err(Problem::Output);
        }
        Ok(Arc::new((account, self.clone())))
    }

    fn read(&self, account: AccountId, id: &str) -> Result<Picture, Problem> {
        self.reads.fetch_add(1, Ordering::Relaxed);
        if self.owner.is_some_and(|owner| owner != account) || !matches!(id, SOURCE | SECOND) {
            return Err(Problem::Source);
        }
        Ok(fixture())
    }
}

impl PaidStore for (AccountId, Arc<Store>) {
    fn save(&self, _: &Picture, _: &str, after_stop: bool) -> Result<String, Problem> {
        if self.1.full.load(Ordering::Acquire) {
            return Err(Problem::Save);
        }
        self.1.writes.lock().unwrap().push((self.0, after_stop));
        Ok(SOURCE.to_owned())
    }
}

fn service(session: &Session, store: &Arc<Store>) -> Images {
    Images::new(session.chat().unwrap(), Arc::new(store.clone()))
}

#[test]
fn both_sample_sites_check_ownership_groups_and_storage_before_dispatch() {
    for realm in [Realm::Xingmang, Realm::Legacy] {
        let session = login(realm);
        let store = Arc::<Store>::default();
        let images = service(&session, &store);
        let stop = AtomicBool::new(false);
        let mut stages = vec![];
        let mut task = request("gpt-image-2");
        task.sources = vec![SOURCE.to_owned(), SECOND.to_owned()];
        store.refuse.store(true, Ordering::Release);
        assert_eq!(
            images
                .send(task.clone(), &stop, |s| stages.push(s))
                .unwrap_err(),
            Problem::Output
        );
        assert!(!stages.contains(&Stage::Submitting));
        assert_eq!(store.reads.load(Ordering::Relaxed), 0);
        store.refuse.store(false, Ordering::Release);
        let mut bad = task.clone();
        bad.model = "gpt-image-999".into();
        assert!(images.send(bad, &stop, |s| stages.push(s)).is_err());
        assert!(!stages.contains(&Stage::Submitting));
        let mut unknown = task.clone();
        unknown.sources[0] = "X".repeat(43);
        assert_eq!(
            images.send(unknown, &stop, |s| stages.push(s)).unwrap_err(),
            Problem::Source
        );
        assert!(!stages.contains(&Stage::Submitting));
        stages.clear();
        let result = images
            .send(task.clone(), &stop, |s| stages.push(s))
            .unwrap();
        assert_eq!(result[0].picture, fixture());
        assert_eq!(
            stages,
            [
                Stage::Preparing,
                Stage::Submitting,
                Stage::Processing,
                Stage::Downloading,
                Stage::Saving
            ]
        );
        assert_eq!(*store.writes.lock().unwrap(), [(images.account(), false)]);
        assert_eq!(
            images.send(task, &stop, |_| {}).unwrap_err(),
            Problem::Duplicate
        );
        assert!(session.sign_out());
        assert!(!images.current());
    }
}

#[test]
fn cancellation_or_logout_before_post_never_stores_or_submits() {
    for logout in [false, true] {
        let mut session = Some(login(Realm::Xingmang));
        let store = Arc::<Store>::default();
        let images = service(session.as_ref().unwrap(), &store);
        let stop = AtomicBool::new(false);
        let result = images.send(request("gpt-image-2"), &stop, |s| {
            assert_eq!(s, Stage::Preparing);
            if logout {
                session.take().unwrap().sign_out();
            } else {
                stop.store(true, Ordering::Release);
            }
        });
        assert!(result.is_err());
        assert!(store.writes.lock().unwrap().is_empty());
    }
}

#[test]
fn paid_result_after_stop_belongs_to_original_owner_and_is_never_returned() {
    for logout in [false, true] {
        let mut session = Some(login(Realm::Legacy));
        let store = Arc::<Store>::default();
        let images = service(session.as_ref().unwrap(), &store);
        let stop = AtomicBool::new(false);
        let mut stages = Vec::new();
        let result = images.send(request("gpt-image-2"), &stop, |s| {
            stages.push(s);
            if s == Stage::Processing {
                if logout {
                    session.take().unwrap().sign_out();
                } else {
                    stop.store(true, Ordering::Release);
                }
            }
        });
        assert_eq!(result.unwrap_err(), Problem::StoppedAfterSend);
        assert_eq!(*store.writes.lock().unwrap(), [(images.account(), true)]);
        assert_eq!(stages.last(), Some(&Stage::Processing));
    }
}

#[test]
fn interrupted_save_is_kept_in_memory_and_recovered_once_without_a_second_post() {
    let session = login(Realm::Xingmang);
    let store = Arc::<Store>::default();
    let images = service(&session, &store);
    let stop = AtomicBool::new(false);
    store.full.store(true, Ordering::Release);
    assert_eq!(
        images
            .send(request("gpt-image-2"), &stop, |_| {})
            .unwrap_err(),
        Problem::MemoryOnly
    );
    assert!(images.has_unsaved());
    store.full.store(false, Ordering::Release);
    assert_eq!(images.recover_unsaved(), 1);
    assert_eq!(images.recover_unsaved(), 0);
    assert!(!images.has_unsaved());
    assert_eq!(store.writes.lock().unwrap().len(), 1);
}

#[test]
fn after_logout_recovery_only_saves_to_the_original_owner_once() {
    let session = login(Realm::Legacy);
    let store = Arc::<Store>::default();
    let images = service(&session, &store);
    let recovery = images.recovery();
    let owner = images.account();
    store.full.store(true, Ordering::Release);
    let outcome = images.send(request("gpt-image-2"), &AtomicBool::new(false), |_| {});
    assert_eq!(outcome.unwrap_err(), Problem::MemoryOnly);
    assert!(session.sign_out());
    drop(images);
    assert!(recovery.has_unsaved());
    assert!(!recovery.has_pending_work());
    store.full.store(false, Ordering::Release);
    assert_eq!(recovery.recover_unsaved(), 1);
    assert_eq!(recovery.recover_unsaved(), 0);
    assert_eq!(*store.writes.lock().unwrap(), [(owner, true)]);
}

#[test]
fn a_stop_at_submission_still_prevents_payment() {
    let session = login(Realm::Xingmang);
    let store = Arc::<Store>::default();
    let images = service(&session, &store);
    let stop = AtomicBool::new(false);
    let outcome = images.send(request("gpt-image-2"), &stop, |stage| {
        if stage == Stage::Submitting {
            stop.store(true, Ordering::Release)
        }
    });
    assert_eq!(outcome.unwrap_err(), Problem::Stopped);
    assert!(!images.dispatched("image-1"));
    assert!(store.writes.lock().unwrap().is_empty());
}
