use super::*;
use crate::{
    Client, Login,
    video::{Videos, sample_clip},
};
use std::sync::atomic::AtomicUsize;
use xingmang_storage::{
    storyboard::{Item, StoryboardStore},
    video_library::VideoLibrary,
    video_tasks::VideoTaskStore,
};

#[test]
fn persisted_order_recovers_the_sample_mp4_when_the_final_project_save_was_lost() {
    let root = tempfile::tempdir().unwrap();
    // Client::sample is an in-process mock. Its video gateway supplies a fixed
    // local test pattern and neither submission nor recovery needs a network.
    let Login::Verified(session) = Client::sample(Realm::Xingmang)
        .login("preview", "example", true)
        .unwrap()
    else {
        panic!("expected sample session")
    };
    let chat = session.chat().unwrap();
    let owner = chat.account();
    let stories = StoryboardStore::new(root.path(), owner, || true);
    let library = VideoLibrary::new(root.path(), owner, || true);
    let videos = || {
        Videos::new(
            chat.clone(),
            library.clone(),
            VideoTaskStore::new(root.path(), owner, || true),
            Some(PROJECT.into()),
        )
    };
    let stop = AtomicBool::new(false);
    let posts = AtomicUsize::new(0);
    let mut project = fixture(1).1;
    project.settings.video_group = "图片模型".into();
    let mut queue = Queue::new(owner, PROJECT);
    confirm(&mut queue, &mut project);
    let gateway = videos();
    let queue = run(
        queue,
        &mut project,
        &stop,
        || "sample-story".into(),
        |draft| {
            if draft.shots[0].clip.is_some() {
                return false;
            }
            stories.save(&Item::new(PROJECT, draft.clone())).is_ok()
        },
        |_, _| {},
        |work, emit| {
            let Work::Send(ticket, request) = work else {
                panic!("expected exactly one submission")
            };
            let persisted = stories.open(PROJECT).unwrap();
            assert_eq!(
                persisted.project.shots[0].request_id.as_deref(),
                Some(ticket.request_id())
            );
            assert_eq!(persisted.project.shots[0].status, ShotStatus::Generating);
            posts.fetch_add(1, Ordering::AcqRel);
            gateway.send(*request, ticket.stop(), emit)
        },
    );
    assert!(queue.save_failed());
    assert_eq!(posts.into_inner(), 1);
    let asset = project.shots[0].clip.as_ref().unwrap().asset_id.clone();
    assert_eq!(
        library.read_range(&asset, 0, sample_clip().len()).unwrap(),
        sample_clip()
    );

    let mut saved = stories.open(PROJECT).unwrap();
    let mut reopened = saved.project.clone();
    assert!(reopened.shots[0].clip.is_none());
    let gateway = videos();
    let mut queue = Queue::new(owner, PROJECT);
    queue.recover(&mut reopened);
    let queue = run(
        queue,
        &mut reopened,
        &stop,
        || panic!("recovery must never allocate another order"),
        |draft| {
            saved.project = draft.clone();
            saved = stories.save(&saved).unwrap();
            true
        },
        |_, _| {},
        |work, emit| {
            let Work::Resume(ticket) = work else {
                panic!("recovery must never submit")
            };
            gateway.resume(ticket.request_id(), ticket.stop(), emit)
        },
    );
    assert!(!queue.busy() && !queue.save_failed());
    let done = stories.open(PROJECT).unwrap();
    let shot = &done.project.shots[0];
    assert_eq!(shot.status, ShotStatus::Done);
    assert_eq!(shot.clip.as_ref().unwrap().asset_id, asset);
    assert!(shot.request_id.is_none());
    assert!(!gateway.dispatched("sample-story"));
}
