use super::*;
use std::sync::atomic::Ordering;
use xingmang_account_core::Realm;
use xingmang_account_service::{
    Client, Login,
    image::{ImageStore, PaidStore},
};
use xingmang_storage::asset_library::{Query, Source};

fn owner() -> AccountId {
    AccountId::new(Realm::Xingmang, 71).unwrap()
}

fn picture() -> Picture {
    Picture::from_base64(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "image/png", "431ced6916a2a21a156e38701afe55bbd7f88969fbbfc56d7fe099d47f265460"
    ).unwrap()
}

fn practice() -> Session {
    let mut state = Session {
        visible: true,
        ..Default::default()
    };
    state.practice();
    state.request.prompt = "海边的晚霞".into();
    state
}

#[test]
fn a_paid_save_outlives_its_login_but_never_moves_to_another_account() {
    let temp = tempfile::tempdir().unwrap();
    let marker = Arc::new(());
    let weak = Arc::downgrade(&marker);
    let library = AssetLibrary::new(temp.path(), owner(), move || weak.strong_count() != 0);
    let other = AccountId::new(Realm::Legacy, owner().user_id()).unwrap();
    let store = store::Local(library);
    assert!(matches!(store.prepare(other), Err(Problem::Output)));
    let grant = store.prepare(owner()).unwrap();
    drop(marker);
    assert!(matches!(store.prepare(owner()), Err(Problem::Output)));
    let id = grant.save(&picture(), "测试作品", false).unwrap();
    assert!(matches!(store.read(owner(), &id), Err(Problem::Source)));
    let original = AssetLibrary::new(temp.path(), owner(), || true);
    let next = AssetLibrary::new(temp.path(), other, || true);
    assert!(next.picture(&id).is_err());
    let page = original.list(&Query::default()).unwrap();
    assert_eq!(page.total, 1);
    let row = &page.items[0];
    assert_eq!(row.id, id);
    assert!(row.after_stop);
    assert_eq!(row.prompt.as_deref(), Some("测试作品"));
    assert_eq!(row.source, Source::Generated);
    let store = store::Local(original);
    assert_eq!(store.read(owner(), &id).unwrap(), picture());
    assert!(matches!(store.read(other, &id), Err(Problem::Source)));
}

fn asset(letter: char) -> Asset {
    Asset {
        id: letter.to_string().repeat(43),
        picture: picture(),
        relay_request_id: None,
    }
}

#[test]
fn stopped_turns_cannot_replace_a_newer_gallery_or_own_another_login() {
    let mut state = practice();
    assert!(state.offline() && state.can_generate());
    assert_eq!(state.request.model, "gpt-image-2.6-flare");
    assert_eq!(state.request.quality, Some(Quality::Low));
    assert_eq!(state.request.resolution, Some(Resolution::K1));
    let (job, old) = state.reserve(Action::Generate).unwrap();
    assert!(matches!(job, jobs::Job::Example));
    assert!(state.reserve(Action::Generate).is_err());
    assert!(state.can_stop());
    state.stop();
    assert!(old.stop.load(Ordering::Acquire));
    assert!(!state.busy());
    assert!(matches!(
        job.run(&old, |_| {}),
        jobs::Answer::Pictures(Err(Problem::Stopped))
    ));
    let (_, current) = state.reserve(Action::Generate).unwrap();
    assert_ne!(old.id, current.id);
    state.finish(&old, jobs::Answer::Pictures(Ok(vec![asset('z')])));
    assert!(state.assets.is_empty() && state.accepts(&current));
    state.finish(
        &current,
        jobs::Answer::Pictures(Ok(vec![asset('a'), asset('b')])),
    );
    assert_eq!(state.assets.len(), 2);
    assert!(state.receipt.as_deref().unwrap().contains("练习"));
    assert!(!state.can_retry_download());
    assert!(state.reserve(Action::RetryDownload).is_err());
    assert!(state.reserve(Action::RetrySave).is_err());
    let previous = state.stamp.clone();
    let (_, last) = state.reserve(Action::Generate).unwrap();
    state.reset();
    assert!(last.stop.load(Ordering::Acquire));
    assert!(!Arc::ptr_eq(&state.stamp, &previous));
    assert!(state.assets.is_empty() && state.request.prompt.is_empty());
    assert!(state.receipt.is_none() && state.notice.is_none());
}

#[test]
fn same_account_relogin_revokes_the_original_view_and_file_selection() {
    let first = Arc::new(());
    let next = Arc::new(());
    let scope = |marker: &Arc<()>| Scope {
        account: Some(owner()),
        marker: Arc::downgrade(marker),
        live: true,
    };
    let mut state = practice();
    state.scope = Some(scope(&first));
    assert!(scope(&first).matches(&scope(&first)));
    assert!(!scope(&first).matches(&scope(&next)));
    let pick = state.transfer();
    assert!(pick.current());
    state.transfer = None;
    assert!(!pick.current());
    let pick = state.transfer();
    drop(first);
    assert!(!pick.current());
}

#[test]
fn the_form_rejects_invalid_models_sizes_prompts_and_duplicate_sources_before_submission() {
    let mut state = practice();
    assert!(
        state
            .choose("其他分组".into(), state.request.model.clone())
            .is_err()
    );
    state.request.prompt = "💡".repeat(20_001);
    assert!(!state.can_generate());
    state.request.prompt = "落日".into();
    state.request.size = Some("101x250".into());
    assert!(!state.can_generate());
    state.request.size = Some("1024x1024".into());
    state.add_sources(vec![asset('a')]).unwrap();
    assert!(state.add_sources(vec![asset('b'), asset('a')]).is_err());
    assert_eq!(state.request.sources.len(), 1);
    state
        .add_sources(vec![asset('b'), asset('c'), asset('d')])
        .unwrap();
    assert!(state.add_sources(vec![asset('e')]).is_err());
    assert!(state.can_generate());
    state.request.sources[0] = "X".repeat(43);
    assert!(state.reserve(Action::Generate).is_err());
    assert!(state.stage.is_none());
}

#[test]
fn paste_ignores_text_paths_and_unsupported_images_without_reading_the_system_clipboard() {
    use gpui::{ClipboardItem, Image, ImageFormat};
    assert!(store::clipboard_image(ClipboardItem::new_string("sample.png".into())).is_err());
    let svg = Image::from_bytes(ImageFormat::Svg, b"<svg/>".to_vec());
    assert!(store::clipboard_image(svg.into()).is_err());
    let png = Image::from_bytes(ImageFormat::Png, picture().original().to_vec());
    assert_eq!(
        store::clipboard_image(png.into()).unwrap(),
        picture().original()
    );
}

fn sample() -> xingmang_account_service::Session {
    let Login::Verified(session) = Client::sample(Realm::Xingmang)
        .login("preview", "example", true)
        .unwrap()
    else {
        panic!("sample login failed")
    };
    session
}

fn configured(client: Images, marker: &Arc<()>) -> Session {
    use xingmang_account_core::chat_models::Group;
    let account = client.account();
    let mut models = ChatModels::new(account);
    let directory = models.begin_refresh(Refresh::Manual).unwrap();
    models.complete_groups(directory, Ok(vec![Group::new("图片模型")]));
    let request = models.take_requests().pop().unwrap();
    models.complete_models(
        &request,
        Ok((
            request.group(),
            vec!["gpt-image-2".into(), "gpt-5.6-sol".into()],
        )),
    );
    let mut state = Session {
        visible: true,
        scope: Some(Scope {
            account: Some(account),
            marker: Arc::downgrade(marker),
            live: true,
        }),
        models: Some(models),
        selected: Some(Selection::new(account, Mode::Image)),
        service: Some(client),
        ..Default::default()
    };
    state.settle_models();
    state.request.prompt = "示例作品".into();
    state
}

#[test]
fn offline_transport_exercises_disk_preflight_and_never_regenerates_on_download_retry() {
    let temp = tempfile::tempdir().unwrap();
    let marker = Arc::new(());
    let session = sample();
    let chat = session.chat().unwrap();
    let library = AssetLibrary::new(temp.path(), chat.account(), || true);
    let client = Images::new(chat, Arc::new(store::Local(library.clone())));
    let mut state = configured(client.clone(), &marker);
    assert_eq!(
        state.choices,
        vec![("图片模型".to_owned(), "gpt-image-2".to_owned())]
    );
    assert!(state.can_generate());
    let (job, attempt) = state.reserve(Action::Generate).unwrap();
    let mut stages = Vec::new();
    let answer = job.run(&attempt, |s| stages.push(s));
    state.finish(&attempt, answer);
    assert!(client.dispatched(&attempt.id));
    assert_eq!(
        stages.iter().filter(|s| **s == Stage::Submitting).count(),
        1
    );
    assert_eq!(state.assets.len(), 1);
    let id = &state.assets[0].id;
    assert_eq!(library.picture(id).unwrap(), state.assets[0].picture);
    assert!(state.reserve(Action::RetryDownload).is_err());
    assert!(matches!(
        jobs::Job::Download(client.clone()).run(&attempt, |_| panic!("unexpected generation")),
        jobs::Answer::Pictures(Err(Problem::DownloadExpired))
    ));
    assert_eq!(library.list(&Query::default()).unwrap().total, 1);
    state.request.group = "GPT".into();
    state
        .choices
        .push(("GPT".into(), state.request.model.clone()));
    assert!(!state.can_generate());
    assert!(session.sign_out());
    assert!(!client.current());
}

#[derive(Default)]
struct FullDisk {
    writable: std::sync::atomic::AtomicBool,
    writes: std::sync::Mutex<Vec<bool>>,
}

struct Simulated(Arc<FullDisk>);

impl ImageStore for Simulated {
    fn prepare(&self, _: AccountId) -> Result<Arc<dyn PaidStore>, Problem> {
        Ok(self.0.clone())
    }

    fn read(&self, _: AccountId, _: &str) -> Result<Picture, Problem> {
        Err(Problem::Source)
    }
}

impl PaidStore for FullDisk {
    fn save(&self, _: &Picture, _: &str, after_stop: bool) -> Result<String, Problem> {
        if !self.writable.load(Ordering::Acquire) {
            return Err(Problem::Save);
        }
        self.writes.lock().unwrap().push(after_stop);
        Ok("R".repeat(43))
    }
}

#[test]
fn logout_keeps_only_a_write_grant_and_resumes_local_recovery_without_a_second_send() {
    let store = Arc::new(FullDisk::default());
    let login = sample();
    let marker = Arc::new(());
    let images = Images::new(login.chat().unwrap(), Arc::new(Simulated(store.clone())));
    let mut state = configured(images, &marker);
    let (job, first) = state.reserve(Action::Generate).unwrap();
    let answer = job.run(&first, |_| {});
    assert!(matches!(
        answer,
        jobs::Answer::Pictures(Err(Problem::MemoryOnly))
    ));
    state.finish(&first, answer);
    assert!(state.can_retry_save());
    assert!(!state.can_generate());
    assert!(login.sign_out());
    drop(marker);
    state.reset();
    assert!(state.service.is_none() && state.library.is_none() && state.assets.is_empty());
    assert!(state.can_retry_save());
    assert!(!state.can_retry_download());
    store.writable.store(true, Ordering::Release);
    let (job, save) = state.reserve(Action::RetrySave).unwrap();
    assert!(!state.can_stop());
    let answer = job.run(&save, |_| panic!("unexpected image request"));
    state.finish(&save, answer);
    assert!(!state.has_unsaved() && !state.can_retry_save());
    assert_eq!(store.writes.lock().unwrap().as_slice(), [true]);
    assert!(state.assets.is_empty());
}

#[test]
fn the_last_paid_response_is_recoverable_even_when_logout_precedes_the_write_failure() {
    let store = Arc::new(FullDisk::default());
    let mut login = Some(sample());
    let marker = Arc::new(());
    let client = Images::new(
        login.as_ref().unwrap().chat().unwrap(),
        Arc::new(Simulated(store.clone())),
    );
    let mut state = configured(client, &marker);
    let (job, attempt) = state.reserve(Action::Generate).unwrap();
    let answer = job.run(&attempt, |stage| {
        if stage == Stage::Processing {
            // The service still owns the queue slot, but no picture has been
            // handed to the disk yet. Only a write-only recovery may survive.
            state.reset();
            assert!(login.take().unwrap().sign_out());
            assert!(state.service.is_none() && !state.has_unsaved());
        }
    });
    assert!(matches!(
        answer,
        jobs::Answer::Pictures(Err(Problem::StoppedAfterSend))
    ));
    assert!(state.can_retry_save());
    assert!(state.assets.is_empty());
    assert!(state.request.prompt.is_empty());
    store.writable.store(true, Ordering::Release);
    let (work, retry) = state.reserve(Action::RetrySave).unwrap();
    let answer = work.run(&retry, |_| panic!("retry must not dispatch"));
    state.finish(&retry, answer);
    assert_eq!(store.writes.lock().unwrap().as_slice(), [true]);
    assert!(!state.has_unsaved());
}
