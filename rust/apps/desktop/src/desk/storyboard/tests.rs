use super::*;
use xingmang_storage::story::{Clip, ClipSource, MAX_SHOTS, ShotStatus};

fn practice(marker: &Arc<()>) -> Session {
    let scope = Scope::practice(Arc::downgrade(marker), None);
    let stores = Arc::new(Stores::open(scope.clone(), None).unwrap());
    let mut s = Session {
        scope: Some(scope),
        stores: Some(stores.clone()),
        visible: true,
        ..Default::default()
    };
    s.install(stores.home(None, false).unwrap());
    s.accept_models(model::discover(&stores.chat), stores.chat.account());
    s
}

fn write(s: &mut Session) {
    let stored = s
        .stores()
        .unwrap()
        .projects
        .save(s.item.as_ref().unwrap())
        .unwrap();
    s.observe(stored);
    assert!(!s.dirty());
}

fn planned(marker: &Arc<()>) -> Session {
    let mut s = practice(marker);
    s.edit(Action::Idea("海风吹过白色帆船".into())).unwrap();
    s.edit(Action::ShotCount(2)).unwrap();
    let request = s.planning_request().unwrap();
    s.apply_plan(xingmang_account_service::storyboard::preview(&request).unwrap())
        .unwrap();
    write(&mut s);
    s
}

#[test]
fn blank_is_temporary_and_recent_projects_reopen_without_deleting_library_clips() {
    let marker = Arc::new(());
    let mut s = practice(&marker);
    let stores = s.stores().unwrap();
    assert!(s.offline() && s.account().is_none() && !s.dirty());
    assert!(!s.can_plan() && s.projects.is_empty() && !s.clips.is_empty());
    assert!(s.edit(Action::Rename("空白".into())).is_err());
    assert!(
        s.prepare(Action::Delete(s.item.as_ref().unwrap().id.clone()))
            .is_err()
    );
    s.edit(Action::Idea("灯塔外的风景".into())).unwrap();
    s.edit(Action::Rename("  晨光\n  灯塔  ".into())).unwrap();
    write(&mut s);
    let first = s.saved.clone().unwrap();
    assert_eq!(first.display_name(), "晨光 灯塔");
    s.install(stores.home(None, true).unwrap());
    assert!(!s.dirty() && s.projects.len() == 1);
    s.edit(Action::Add).unwrap();
    write(&mut s);
    s.install(stores.home(Some(&first.id), false).unwrap());
    assert_eq!(s.item.as_ref().unwrap().display_name(), "晨光 灯塔");
    let id = s.clips[0].id.clone();
    stores.projects.remove(s.saved.as_ref().unwrap()).unwrap();
    assert_eq!(stores.projects.list().unwrap().len(), 1);
    assert!(stores.videos.metadata(&id).is_ok());
}

#[test]
fn later_edits_rebase_on_the_exact_completed_write() {
    let marker = Arc::new(());
    let mut s = practice(&marker);
    s.edit(Action::Idea("第一稿".into())).unwrap();
    let snapshot = s.item.clone().unwrap();
    s.edit(Action::Idea("下一稿".into())).unwrap();
    let store = s.stores().unwrap().projects.clone();
    s.observe(store.save(&snapshot).unwrap());
    assert!(s.dirty());
    assert_eq!(s.project().unwrap().settings.idea, "下一稿");
    assert_eq!(
        store.open(&snapshot.id).unwrap().project.settings.idea,
        "第一稿"
    );
    write(&mut s);
    assert_eq!(
        store.open(&snapshot.id).unwrap().project.settings.idea,
        "下一稿"
    );
    assert!(store.save(&snapshot).is_err());
}

#[test]
fn invalid_settings_and_unknown_billing_groups_leave_the_draft_unchanged() {
    let marker = Arc::new(());
    let mut s = practice(&marker);
    let before = s.item.clone();
    assert!(s.edit(Action::ShotCount(7)).is_err());
    assert!(s.edit(Action::Idea("🌊".repeat(1001))).is_err());
    assert!(s.edit(Action::Aspect("5:4".into())).is_err());
    let (_, model) = s.video_choices.first().unwrap().clone();
    assert!(
        s.edit(Action::VideoModel("其他分组".into(), model))
            .is_err()
    );
    assert_eq!(s.item, before);
}

#[test]
fn long_moves_preserve_shot_identity_and_the_selected_caption() {
    let marker = Arc::new(());
    let mut s = planned(&marker);
    s.edit(Action::Prompt(0, "日光照进防波堤".into())).unwrap();
    s.edit(Action::Caption(0, "晨光".into())).unwrap();
    s.edit(Action::ShotSeconds(0, 8)).unwrap();
    let original = s.project().unwrap().shots[0].clone();
    for _ in 2..MAX_SHOTS {
        s.edit(Action::Add).unwrap();
    }
    assert!(s.edit(Action::Add).is_err());
    s.edit(Action::Move(0, MAX_SHOTS - 1)).unwrap();
    assert_eq!(s.selected, Some(MAX_SHOTS - 1));
    assert!(s.project().unwrap().shots.last() == Some(&original));
    assert!(s.edit(Action::Move(0, MAX_SHOTS)).is_err());
    s.edit(Action::Remove(0)).unwrap();
    assert_eq!(s.selected, Some(MAX_SHOTS - 2));
    s.edit(Action::Move(MAX_SHOTS - 2, 0)).unwrap();
    assert!(s.project().unwrap().shots.first() == Some(&original));
}

#[test]
fn borrowed_clips_keep_real_cuts_on_reopen_and_never_enter_paid_bulk() {
    let marker = Arc::new(());
    let mut s = planned(&marker);
    let source = ClipSource {
        clip: Clip::from(&s.clips[0]),
        ..Default::default()
    };
    let shot = s.project().unwrap().shots[0].id.clone();
    assert!(s.item.as_mut().unwrap().project.assign_clip(&shot, &source));
    s.edit(Action::Trim(0, TrimSide::Start, 0.5)).unwrap();
    assert!(s.edit(Action::Trim(0, TrimSide::End, 3.)).is_err());
    write(&mut s);
    let stores = s.stores().unwrap();
    s.install(stores.home(None, false).unwrap());
    assert_eq!(s.project().unwrap().shots[0].trim_start, 0.5);
    assert!(s.generation_quote(Generation::One(0)).is_err());
    assert_eq!(s.queue_plan(Generation::All).unwrap().count(), 1);
    s.edit(Action::RemoveClip(0)).unwrap();
    assert_eq!(s.project().unwrap().shots[0].trim_start, 0.);
    assert!(stores.videos.metadata(&source.clip.asset_id).is_ok());
}

#[test]
fn stale_login_cannot_save_reuse_the_old_catalog_or_apply_a_late_result() {
    let marker = Arc::new(());
    let mut s = planned(&marker);
    let stores = s.stores().unwrap();
    let old = s.saved.clone().unwrap();
    let operation = s.begin("测试", true);
    let stamp = s.stamp.clone();
    drop(marker);
    assert!(s.stores().is_err() && stores.projects.save(&old).is_err());
    s.reset();
    assert!(operation.load(Ordering::Acquire));
    assert!(!s.owns(&operation) && !Arc::ptr_eq(&s.stamp, &stamp));
    assert!(s.item.is_none() && s.projects.is_empty() && s.models.is_none());
    assert_eq!(s.workers, 1);
}

#[test]
fn interrupted_save_or_explicit_stop_cannot_replay_a_paid_intent() {
    let marker = Arc::new(());
    let mut s = planned(&marker);
    assert!(s.can_plan() && s.plan_quote().contains("替换"));
    let reviewed = s.prepare(Action::Generate(Generation::All)).unwrap();
    s.after_save = Some(reviewed);
    assert!(s.can_stop());
    s.stop();
    assert!(!s.busy() && !s.can_stop());
    s.save_failed = true;
    assert!(s.prepare(Action::Generate(Generation::All)).is_err());
    assert!(s.prepare(Action::Plan).is_err());
    write(&mut s);
    assert!(!s.save_failed && !s.busy() && s.after_save.is_none());
}

#[test]
fn a_changed_prompt_or_uncertain_submission_cannot_use_a_prior_confirmation() {
    let marker = Arc::new(());
    let mut s = planned(&marker);
    let plan = s.queue_plan(Generation::All).unwrap();
    s.edit(Action::Prompt(0, "新的画面".into())).unwrap();
    write(&mut s);
    assert!(s.batch(Some((Generation::All, plan, false))).is_err());
    let shot = &mut s.item.as_mut().unwrap().project.shots[0];
    shot.request_id = Some(editor::next_id());
    shot.unconfirmed = true;
    shot.status = ShotStatus::Failed;
    write(&mut s);
    assert!(s.generation_warning(Generation::One(0)));
    assert!(!s.can_recover());
    assert!(s.prepare(Action::Generate(Generation::One(0))).is_err());
    assert!(
        s.prepare(Action::ConfirmGenerate(Generation::One(0)))
            .is_ok()
    );
}

#[test]
fn sample_batch_is_durable_and_a_preemptive_stop_sends_nothing() {
    let marker = Arc::new(());
    let s = planned(&marker);
    let make = || {
        let plan = s.queue_plan(Generation::Remaining).unwrap();
        s.batch(Some((Generation::Remaining, plan, false))).unwrap()
    };
    let stopped = make().run(&AtomicBool::new(true), |_, _| {});
    assert!(
        stopped
            .project
            .shots
            .iter()
            .all(|sh| sh.clip.is_none() && sh.request_id.is_none())
    );
    let result = make().run(&AtomicBool::new(false), |_, _| {});
    assert!(!result.save_failed);
    assert!(
        result
            .project
            .shots
            .iter()
            .all(|sh| sh.clip.is_some() && sh.request_id.is_none())
    );
    let reloaded = s.stores().unwrap().projects.open(&result.saved.id).unwrap();
    assert!(reloaded.project.shots.iter().all(|sh| sh.clip.is_some()));
}

#[test]
fn reopening_a_missing_receipt_is_query_only() {
    let marker = Arc::new(());
    let mut s = planned(&marker);
    let shot = &mut s.item.as_mut().unwrap().project.shots[0];
    shot.status = ShotStatus::Generating;
    shot.request_id = Some(editor::next_id());
    write(&mut s);
    assert!(s.can_recover());
    let result = s
        .batch(None)
        .unwrap()
        .run(&AtomicBool::new(false), |_, _| {});
    assert!(result.project.shots.iter().all(|sh| sh.clip.is_none()));
    let stores = s.stores().unwrap();
    assert!(stores.tasks.list().unwrap().is_empty());
    assert!(stores.tasks.unconfirmed().unwrap().is_empty());
}

#[test]
fn practice_imports_only_sample_images_and_preserves_positions_after_rewrite() {
    let marker = Arc::new(());
    let mut s = planned(&marker);
    let stores = s.stores().unwrap();
    assert!(stores.media(editor::Source::Files(Vec::new())).is_err());
    let first = s.project().unwrap().shots[0].id.clone();
    let images = stores.media(editor::Source::Example(2)).unwrap();
    s.insert_media(&first, images).unwrap();
    let before: Vec<_> = s
        .project()
        .unwrap()
        .shots
        .iter()
        .map(|shot| shot.image.clone())
        .collect();
    assert!(before.iter().all(Option::is_some));
    let request = s.planning_request().unwrap();
    s.apply_plan(xingmang_account_service::storyboard::preview(&request).unwrap())
        .unwrap();
    let p = s.project().unwrap();
    assert_ne!(first, p.shots[0].id);
    assert!(p.shots.iter().map(|shot| &shot.image).eq(before.iter()));
}

#[test]
fn history_accounts_and_independent_practice_windows_never_share_stores() {
    let marker = Arc::new(());
    let legacy = AccountId::new(Realm::Legacy, 1).unwrap();
    let scope = Scope::practice(Arc::downgrade(&marker), Some(legacy));
    assert!(Stores::open(scope, None).is_err());
    let first = planned(&marker);
    let another = Arc::new(());
    let second = practice(&another);
    assert!(second.projects.is_empty());
    assert!(
        second
            .stores()
            .unwrap()
            .projects
            .open(&first.saved.as_ref().unwrap().id)
            .is_err()
    );
    let mixed = Session {
        scope: second.scope,
        stores: first.stores,
        ..Default::default()
    };
    assert!(mixed.stores().is_err());
}

#[test]
fn conflicting_writer_halts_the_queue_before_the_first_submission() {
    let marker = Arc::new(());
    let s = planned(&marker);
    let stores = s.stores().unwrap();
    let plan = s.queue_plan(Generation::All).unwrap();
    let ready = s.batch(Some((Generation::All, plan, false))).unwrap();
    let item = s.saved.as_ref().unwrap();
    stores.projects.rename(item, "另一个窗口的版本").unwrap();
    let result = ready.run(&AtomicBool::new(false), |_, _| {});
    assert!(result.save_failed);
    assert!(
        result
            .project
            .shots
            .iter()
            .all(|shot| shot.request_id.is_none() && shot.clip.is_none())
    );
    assert_eq!(
        stores.projects.open(&item.id).unwrap().display_name(),
        "另一个窗口的版本"
    );
    assert!(stores.tasks.list().unwrap().is_empty());
}

#[test]
fn discovery_finishing_after_autosave_initializes_only_a_new_draft() {
    let marker = Arc::new(());
    let mut s = practice(&marker);
    let stores = s.stores().unwrap();
    s.text_choices.clear();
    s.video_choices.clear();
    s.install(stores.home(None, true).unwrap());
    s.edit(Action::Idea("晚风吹过".into())).unwrap();
    write(&mut s);
    s.accept_models(model::discover(&stores.chat), stores.chat.account());
    assert!(s.can_plan() && s.dirty());
    // A saved project is never silently assigned an account's new defaults.
    s.install(stores.home(None, false).unwrap());
    assert!(!s.can_plan() && !s.dirty());
}

fn start_batch(s: &mut Session) -> (String, Arc<AtomicBool>, planning::Batch) {
    let id = s.current_id().unwrap().to_string();
    let plan = s.queue_plan(Generation::One(0)).unwrap();
    let batch = s.batch(Some((Generation::One(0), plan, false))).unwrap();
    let stop = s.track(&batch, false);
    (id, stop, batch)
}

#[test]
fn closing_one_project_keeps_its_queue_attached_to_its_original_id() {
    let marker = Arc::new(());
    let mut s = planned(&marker);
    let stores = s.stores().unwrap();
    let (id, token, batch) = start_batch(&mut s);
    assert!(s.busy() && s.can_switch() && s.can_stop() && !s.dirty());
    assert!(s.prepare(Action::New).is_ok());
    assert!(s.prepare(Action::Delete(id.clone())).is_err());
    s.install(stores.home(None, true).unwrap());
    s.edit(Action::Idea("当前工程的下一稿".into())).unwrap();
    let current = s.item.clone();
    assert!(!s.busy() && !s.can_stop() && s.background_count() == 1);
    assert!(s.prepare(Action::Delete(id.clone())).is_err());
    let result = batch.run(&token, |_, _| {});
    let old = Arc::new(AtomicBool::new(false));
    s.handle_batch(&id, &old, planning::Event::Lost);
    assert!(s.running(&id));
    s.handle_batch(&id, &token, planning::Event::Complete(Box::new(result)));
    assert_eq!(s.item, current);
    assert!(s.dirty() && !s.running(&id) && s.notice.is_none());
    assert!(
        s.projects
            .iter()
            .find(|p| p.id == id)
            .unwrap()
            .project
            .shots[0]
            .clip
            .is_some()
    );
    assert!(s.prepare(Action::Delete(id)).is_ok());
}

#[test]
fn a_completion_between_disk_read_and_install_is_not_replaced_by_old_state() {
    let marker = Arc::new(());
    let mut s = planned(&marker);
    let (id, token, batch) = start_batch(&mut s);
    s.during_switch = Some(HashMap::new());
    let earlier = s.stores().unwrap().home(Some(&id), false).unwrap();
    let result = batch.run(&token, |_, _| {});
    s.handle_batch(&id, &token, planning::Event::Complete(Box::new(result)));
    s.install(earlier);
    assert!(s.project().unwrap().shots[0].clip.is_some());
    assert!(!s.busy() && !s.dirty() && s.during_switch.is_none());
    s.edit(Action::Caption(0, "换镜".into())).unwrap();
    write(&mut s);
}

#[test]
fn failed_background_results_wait_for_manual_save_in_their_own_project() {
    let marker = Arc::new(());
    let mut s = planned(&marker);
    let stores = s.stores().unwrap();
    let (id, token, batch) = start_batch(&mut s);
    s.install(stores.home(None, true).unwrap());
    let mut failed = batch.run(&token, |_, _| {});
    failed.project.shots[0].caption = "待保存的字幕".into();
    failed.save_failed = true;
    s.handle_batch(&id, &token, planning::Event::Complete(Box::new(failed)));
    assert!(s.needs_save(&id) && s.can_switch() && !s.save_failed);
    assert!(s.prepare(Action::Delete(id.clone())).is_err());
    s.install(stores.home(Some(&id), false).unwrap());
    assert!(s.save_failed && !s.can_plan() && !s.can_switch());
    assert_eq!(s.project().unwrap().shots[0].caption, "待保存的字幕");
    write(&mut s);
    assert!(!s.needs_save(&id) && s.can_switch() && !s.busy());
}

#[test]
fn late_completion_cannot_resurrect_a_removed_project() {
    let marker = Arc::new(());
    let mut s = planned(&marker);
    let stores = s.stores().unwrap();
    let (id, token, batch) = start_batch(&mut s);
    let result = batch.run(&token, |_, _| {});
    stores.projects.remove(&result.saved).unwrap();
    s.install(stores.home(None, true).unwrap());
    let current = s.item.clone();
    s.handle_batch(&id, &token, planning::Event::Complete(Box::new(result)));
    assert!(s.projects.is_empty() && !s.needs_save(&id));
    assert_eq!(s.item, current);
    assert!(stores.projects.open(&id).is_err());
}

#[test]
fn startup_attaches_multiple_query_only_queues_without_stealing_focus() {
    let marker = Arc::new(());
    let mut s = practice(&marker);
    let stores = s.stores().unwrap();
    for _ in 0..3 {
        s.install(stores.home(None, true).unwrap());
        s.edit(Action::Add).unwrap();
        s.edit(Action::Prompt(0, "仅核对任务".into())).unwrap();
        let shot = &mut s.item.as_mut().unwrap().project.shots[0];
        shot.status = ShotStatus::Generating;
        shot.request_id = Some(editor::next_id());
        write(&mut s);
    }
    s.install(stores.home(None, true).unwrap());
    let current = s.item.clone();
    s.plan_recovery();
    s.plan_recovery();
    assert_eq!(s.background_count(), 3);
    let mut workers = Vec::new();
    while let Some(id) = s.pending_checks.front().cloned() {
        assert!(s.checking(&id));
        let Some(batch) = s.next_recovery() else {
            break;
        };
        let token = s.track(&batch, true);
        workers.push((id, token, batch));
    }
    assert_eq!(workers.len(), 2);
    assert_eq!(s.pending_checks.len(), 1);
    while let Some((id, token, batch)) = workers.pop() {
        let result = batch.run(&token, |_, _| {});
        assert!(result.project.shots[0].clip.is_none());
        s.handle_batch(&id, &token, planning::Event::Complete(Box::new(result)));
        if let Some(id) = s.pending_checks.front().cloned() {
            let next = s.next_recovery().unwrap();
            let token = s.track(&next, true);
            workers.push((id, token, next));
        }
    }
    assert_eq!(s.item, current);
    assert_eq!(s.background_count(), 0);
    assert!(stores.tasks.list().unwrap().is_empty());
    assert!(stores.tasks.unconfirmed().unwrap().is_empty());
}
