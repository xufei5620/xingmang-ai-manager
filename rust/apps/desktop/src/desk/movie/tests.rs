use super::*;
use jobs::{Answer, History, Job};
use std::{path::Path, sync::atomic::Ordering};
use xingmang_account_core::{Realm, chat_models::Group};
use xingmang_account_service::{Client, Login, Session as LoginSession};
use xingmang_storage::{
    asset_library::AssetLibrary,
    video_library::VideoLibrary,
    video_tasks::{VideoRequest, VideoTaskStore},
};

fn practice(login: &Arc<()>) -> Session {
    let mut session = Session {
        visible: true,
        scope: Some(Scope {
            account: None,
            marker: Arc::downgrade(login),
            live: false,
        }),
        ..Default::default()
    };
    session.practice();
    session.request.prompt = "波光粼粼的海面".into();
    session
}

fn sample() -> LoginSession {
    let Login::Verified(session) = Client::sample(Realm::Xingmang)
        .login("preview", "example", true)
        .unwrap()
    else {
        panic!("sample session required")
    };
    session
}

fn configured(login: &LoginSession, root: &Path, marker: &Arc<()>) -> (Session, VideoLibrary) {
    let chat = login.chat().unwrap();
    let owner = chat.account();
    let mut models = ChatModels::new(owner);
    let directory = models.begin_refresh(Refresh::Manual).unwrap();
    models.complete_groups(directory, Ok(vec![Group::new("图片模型")]));
    let read = models.take_requests().pop().unwrap();
    let names = chat.models(read.group()).unwrap();
    models.complete_models(&read, Ok((read.group(), names)));
    let videos = VideoLibrary::new(root, owner, || true);
    let tasks = VideoTaskStore::new(root, owner, || true);
    let service = Videos::new(chat, videos.clone(), tasks, None).with_sources(AssetLibrary::new(
        root,
        owner,
        || true,
    ));
    let mut session = Session {
        visible: true,
        scope: Some(Scope {
            account: Some(owner),
            marker: Arc::downgrade(marker),
            live: true,
        }),
        models: Some(models),
        selected: Some(Selection::new(owner, Mode::Video)),
        service: Some(service),
        ..Default::default()
    };
    session.settle_models();
    session.request.prompt = "本地模拟片段".into();
    refresh_history(&mut session, &videos);
    (session, videos)
}

fn refresh_history(session: &mut Session, videos: &VideoLibrary) {
    let snapshot = History::read(session.current_service().unwrap(), videos);
    session.settle_history(snapshot);
}

#[test]
fn practice_cancellation_never_installs_a_late_clip_or_submits_the_prompt() {
    let marker = Arc::new(());
    let mut session = practice(&marker);
    assert!(session.can_generate() && session.offline());
    assert!(session.quote().contains("不会扣费"));
    let (old, first) = session.reserve(Action::Generate).unwrap();
    assert!(session.can_stop());
    assert!(session.reserve(Action::Generate).is_err());
    session.stop();
    assert!(first.stop.load(Ordering::Acquire));
    assert!(!session.busy() && !session.needs_confirmation());
    let (job, second) = session.reserve(Action::Generate).unwrap();
    assert_ne!(first.id, second.id);
    session.finish(
        &first,
        old.run(&first, |_| panic!("unexpected network request")),
    );
    assert!(session.accepts(&second) && session.assets.is_empty());
    session.finish(
        &second,
        job.run(&second, |_| panic!("unexpected network request")),
    );
    assert!(session.receipt.as_deref().unwrap().contains("练习"));
    assert!(!session.can_export());
    assert_eq!(session.assets.len(), 1);
    let asset = &session.assets[0];
    let bytes = xingmang_account_service::video::sample_clip();
    let library = &session.files.as_ref().unwrap().videos;
    assert_eq!(
        library.read_range(&asset.id, 0, bytes.len()).unwrap(),
        bytes
    );
    assert!(session.service.is_none());
    assert!(!session.can_resume());
    let stamp = session.stamp.clone();
    session.reset();
    assert!(!Arc::ptr_eq(&stamp, &session.stamp));
    assert!(
        session.files.is_none() && session.assets.is_empty() && session.request.prompt.is_empty()
    );
}

#[test]
fn export_creates_one_new_mp4_and_a_superseded_picker_cannot_publish() {
    let login = Arc::new(());
    let mut session = practice(&login);
    let (job, attempt) = session.reserve(Action::Generate).unwrap();
    session.finish(
        &attempt,
        job.run(&attempt, |_| panic!("no service expected")),
    );
    let id = session.assets[0].id.clone();
    let target = tempfile::tempdir().unwrap();
    let pick = session.transfer().unwrap();
    let clip = target.path().join("clip.mp4");
    pick.export(&id, target.path().join("clip")).unwrap();
    assert_eq!(
        std::fs::read(&clip).unwrap(),
        xingmang_account_service::video::sample_clip()
    );
    assert!(pick.export(&id, clip).is_err());
    assert!(pick.export(&id, target.path().join("clip.txt")).is_err());
    assert!(pick.export(&id, "relative.mp4".into()).is_err());
    session.transfer = None;
    let late = target.path().join("late.mp4");
    assert!(pick.export(&id, late.clone()).is_err());
    assert!(!late.exists());
}

#[test]
fn the_reviewed_duration_aspect_and_single_first_frame_reach_the_payload() {
    let marker = Arc::new(());
    let mut session = practice(&marker);
    assert_eq!(session.request.params.seconds, 5);
    session.set_seconds(3).unwrap();
    session.aspect = Aspect::Portrait;
    let request = session.payload("before").unwrap();
    assert_eq!(
        (request.params.width, request.params.height),
        (Some(720), Some(1280))
    );
    assert!(request.image_asset_ids.is_empty());
    assert!(
        session
            .choose("其他".into(), "minimax-h3-base".into())
            .is_err()
    );
    session
        .choose("图片模型".into(), "minimax-h3-base".into())
        .unwrap();
    assert_eq!(session.request.params.seconds, 5);
    assert!(session.set_seconds(3).is_err());
    assert_eq!(
        session.payload("text").unwrap().params.mode.as_deref(),
        Some("t2va")
    );
    let source = store::example_frame().unwrap();
    session.add_source(source.clone()).unwrap();
    assert!(session.add_source(source).is_err());
    let request = session.payload("first").unwrap();
    assert_eq!(request.params.mode.as_deref(), Some("i2va"));
    assert_eq!(request.params.aspect_ratio.as_deref(), Some("9:16"));
    session.request.image_asset_ids[0] = "x".repeat(43);
    assert!(!session.can_generate());
    session.remove_source(0).unwrap();
    assert!(session.remove_source(0).is_err());
    session.request.prompt = "💡".repeat(751);
    assert!(!session.can_generate());
    session.request.prompt = "日落".into();
    session.request.audio_asset_ids.push("a".repeat(43));
    assert!(session.reserve(Action::Generate).is_err());
    assert!(session.pending.is_none());
}

#[test]
fn file_picks_are_revoked_by_navigation_and_by_a_same_user_relogin() {
    let first = Arc::new(());
    let next = Arc::new(());
    let mut session = practice(&first);
    let stale = session.transfer().unwrap();
    assert!(stale.current());
    session.transfer = None;
    assert!(!stale.current());
    let active = session.transfer().unwrap();
    assert!(active.current());
    let replacement = practice(&next);
    assert!(
        !session
            .scope
            .as_ref()
            .unwrap()
            .matches(replacement.scope.as_ref().unwrap())
    );
    drop(first);
    assert!(!active.current());
    session.transfer = None;
    assert!(session.transfer().is_err());
    assert!(!session.can_generate());
    assert!(store::clipboard_image(gpui::ClipboardItem::new_string("photo.png".into())).is_err());
}

#[test]
fn an_unconfirmed_submission_must_be_acknowledged_and_cannot_be_polled_or_reused() {
    let login = sample();
    let marker = Arc::new(());
    let temp = tempfile::tempdir().unwrap();
    let owner = login.profile().account;
    let ledger = VideoTaskStore::new(temp.path(), owner, || true);
    let mut entry = ledger
        .reserve(VideoRequest {
            request_id: "uncertain".into(),
            group: "图片模型".into(),
            model: "grok-imagine-video".into(),
            project_id: None,
            prompt: None,
        })
        .unwrap();
    entry.mark_sent().unwrap();
    drop(entry);
    let (mut session, _) = configured(&login, temp.path(), &marker);
    assert_eq!(session.unconfirmed, 1);
    assert!(session.needs_confirmation() && session.can_generate());
    assert!(!session.can_resume());
    assert!(session.reserve(Action::Resume("uncertain".into())).is_err());
    assert!(session.reserve(Action::Generate).is_err());
    session.prices_loading = true;
    assert!(session.reserve(Action::ConfirmGenerate).is_err());
    session.prices_loading = false;
    let (job, attempt) = session.reserve(Action::ConfirmGenerate).unwrap();
    assert_ne!(attempt.id, "uncertain");
    assert!(matches!(job, Job::Create(_, _, _)));
    session.stop();
    assert!(session.busy() && !session.can_stop());
    let result = job.run(&attempt, |stage| assert_ne!(stage, Stage::Submitting));
    session.finish(&attempt, result);
    assert_eq!(ledger.unconfirmed().unwrap().len(), 1);
    assert!(!session.current_service().unwrap().dispatched(&attempt.id));
}

#[test]
fn stop_after_acceptance_survives_restart_and_resume_has_no_generation_path() {
    let temp = tempfile::tempdir().unwrap();
    let login = sample();
    let first = Arc::new(());
    let (mut session, _) = configured(&login, temp.path(), &first);
    let (job, attempt) = session.reserve(Action::Generate).unwrap();
    let result = job.run(&attempt, |stage| {
        if stage == Stage::Processing {
            session.stop();
            assert!(!session.can_stop());
            assert!(session.reserve(Action::ConfirmGenerate).is_err());
        }
    });
    assert!(matches!(
        result,
        Answer::Paid(Err(Problem::StoppedAfterSend))
    ));
    assert!(session.current_service().unwrap().dispatched(&attempt.id));
    session.finish(&attempt, result);
    assert!(!session.can_generate());
    session.reset();
    drop(first);

    let next = Arc::new(());
    let (mut reopened, videos) = configured(&login, temp.path(), &next);
    assert!(reopened.can_resume() && reopened.needs_confirmation());
    assert_eq!(reopened.resumable.len(), 1);
    assert!(reopened.reserve(Action::Resume("unknown".into())).is_err());
    assert!(reopened.reserve(Action::Generate).is_err());
    reopened.request.prompt.clear();
    reopened.request.model.clear();
    reopened.choices.clear();
    let (job, resume) = reopened
        .reserve(Action::Resume(attempt.id.clone()))
        .unwrap();
    assert!(matches!(job, Job::Resume(_, _)));
    assert_eq!(attempt.id, resume.id);
    let answer = job.run(&resume, |stage| assert_ne!(stage, Stage::Submitting));
    assert!(matches!(answer, Answer::Paid(Ok(()))));
    reopened.finish(&resume, answer);
    refresh_history(&mut reopened, &videos);
    assert_eq!(reopened.assets.len(), 1);
    assert!(reopened.resumable.is_empty());
    assert!(matches!(
        reopened.current_service().unwrap().lookup(&attempt.id),
        Ok(xingmang_storage::video_tasks::VideoState::Finished(_))
    ));
    assert!(reopened.reserve(Action::Resume(attempt.id)).is_err());
}

#[test]
fn a_new_receipt_between_confirmation_and_dispatch_forces_a_new_review() {
    let temp = tempfile::tempdir().unwrap();
    let login = sample();
    let marker = Arc::new(());
    let (mut session, videos) = configured(&login, temp.path(), &marker);
    let (job, attempt) = session.reserve(Action::Generate).unwrap();
    let ledger = VideoTaskStore::new(temp.path(), login.profile().account, || true);
    let mut concurrent = ledger
        .reserve(VideoRequest {
            request_id: "another-window".into(),
            group: "图片模型".into(),
            model: "grok-imagine-video".into(),
            project_id: None,
            prompt: None,
        })
        .unwrap();
    concurrent.mark_sent().unwrap();
    let result = job.run(&attempt, |_| panic!("stale review reached service"));
    assert!(matches!(result, Answer::Changed));
    session.finish(&attempt, result);
    assert!(!session.can_generate());
    refresh_history(&mut session, &videos);
    assert!(session.needs_confirmation());
    assert!(session.reserve(Action::Generate).is_err());
    assert_eq!(ledger.unconfirmed().unwrap().len(), 1);
}

#[test]
fn model_routes_ledger_readiness_and_pricing_belong_to_the_current_login() {
    let temp = tempfile::tempdir().unwrap();
    let login = sample();
    let marker = Arc::new(());
    let (mut session, _) = configured(&login, temp.path(), &marker);
    assert!(session.can_generate());
    assert!(session.quote().contains("暂时无法估算费用"));
    session.prices = login.pricing().unwrap().read().unwrap();
    assert!(session.quote().contains("$0.80"));
    session
        .choose("图片模型".into(), "minimax-h3-base".into())
        .unwrap();
    assert!(session.quote().contains("暂时无法估算费用"));
    session.settle_history(Err(NO_HISTORY));
    assert!(session.reserve(Action::Generate).is_err());
    session.history_ready = true;
    session.request.group = "GPT".into();
    session
        .choices
        .push(("GPT".into(), session.request.model.clone()));
    assert!(!session.can_generate());
    session.request.group = "图片模型".into();
    assert!(session.can_generate());
    assert!(login.sign_out());
    assert!(!session.can_generate());
    assert!(session.current_service().is_err());
}
