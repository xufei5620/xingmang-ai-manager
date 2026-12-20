use super::*;
use xingmang_account_core::chat_models::{Group, Refresh};
use xingmang_records::conversations::MAX_DRAFT_BYTES;
use xingmang_storage::workspace_state::{self, Slot};

fn account(realm: Realm) -> AccountId {
    AccountId::new(realm, 17).unwrap()
}

pub(super) fn practice() -> Session {
    Session {
        scope: Some(Scope::Practice(None)),
        workspace: Some(Workspace::new("offline-practice", 1).unwrap()),
        visible: true,
        ..Default::default()
    }
}

#[test]
fn login_identity_includes_realm_and_generation_even_for_the_same_user() {
    let owner = account(Realm::Xingmang);
    let active = Arc::new(());
    let other = Arc::new(());
    let a = Scope::Account(owner, Arc::downgrade(&active));
    let b = Scope::Account(owner, Arc::downgrade(&other));
    assert!(a.matches(&a));
    assert!(!a.matches(&b));
    assert!(!a.matches(&Scope::Account(
        account(Realm::Legacy),
        Arc::downgrade(&active)
    )));
    assert!(!a.matches(&Scope::Practice(Some(owner))));
    assert!(!Scope::Practice(Some(owner)).matches(&Scope::Practice(None)));
    let view = Session {
        scope: Some(a),
        ..practice()
    };
    assert!(view.workspace().is_some());
    drop(active);
    assert!(view.workspace().is_none());
}

#[test]
fn drafts_remain_independent_and_confirmation_expires_on_navigation() {
    let mut s = practice();
    s.edit(Action::Draft("第一段".into())).unwrap();
    s.edit(Action::New).unwrap();
    let id = s.workspace().unwrap().conversations()[0].id;
    s.edit(Action::Rename(id, "草稿".into())).unwrap();
    s.edit(Action::Pin(id, true)).unwrap();
    s.edit(Action::SavePhrase("追加内容".into())).unwrap();
    s.edit(Action::Select(id)).unwrap();
    s.edit(Action::UsePhrase(0)).unwrap();
    s.edit(Action::Delete(DeleteTarget::Conversation(id)))
        .unwrap();
    assert_eq!(s.delete_target(), Some(DeleteTarget::Conversation(id)));
    s.set_visible(false);
    s.set_visible(true);
    assert!(matches!(
        s.edit(Action::ConfirmDelete),
        Err(ChatError::Stale)
    ));
    let chat = s.workspace().unwrap().active();
    assert_eq!(chat.draft, "第一段\n追加内容");
    assert!(chat.pinned);
    assert_eq!(chat.title, "草稿");
    s.edit(Action::Delete(DeleteTarget::Conversation(id)))
        .unwrap();
    s.edit(Action::ConfirmDelete).unwrap();
    assert!(s.workspace().unwrap().find(id).is_none());
    assert!(s.writer.is_none());
}

#[test]
fn an_oversize_editor_cannot_send_the_previous_valid_draft() {
    let mut s = practice();
    s.edit(Action::Draft("旧内容".into())).unwrap();
    assert!(s.can_send());
    assert!(matches!(
        s.edit(Action::Draft("a".repeat(MAX_DRAFT_BYTES + 1))),
        Err(ChatError::TooLarge)
    ));
    assert!(!s.can_send());
    s.edit(Action::Draft("正确的新版".into())).unwrap();
    assert!(s.can_send());
}

#[test]
fn the_host_uses_ready_models_only_and_never_takes_a_group_from_the_menu() {
    let id = account(Realm::Xingmang);
    let marker = Arc::new(());
    let mut s = Session {
        scope: Some(Scope::Account(id, Arc::downgrade(&marker))),
        models: Some(ChatModels::new(id)),
        ..practice()
    };
    s.edit(Action::Draft("消息".into())).unwrap();
    let models = s.models.as_mut().unwrap();
    let req = models.begin_refresh(Refresh::Manual).unwrap();
    models.complete_groups(req, Ok(vec![Group::new("GPT"), Group::new("备用")]));
    let batch = models.take_requests();
    let finish = |s: &mut Session, idx: usize| {
        let req = &batch[idx];
        assert!(s.models.as_mut().unwrap().complete_models(
            req,
            Ok((req.group(), vec!["gpt-5.6-sol".into(), "gpt-5.5".into()])),
        ));
    };
    finish(&mut s, 1);
    assert!(!s.settle_model());
    assert!(!s.can_send());
    finish(&mut s, 0);
    assert!(s.settle_model());
    assert!(s.can_send());
    assert!(s.choose_model("不存在的模型").is_err());
    s.choose_model("gpt-5.5").unwrap();
    let chat = s.workspace().unwrap().active();
    assert_eq!(chat.group, "GPT");
    assert_eq!(chat.model, "gpt-5.5");
    assert_eq!(chat.draft, "消息");
    let refresh = s
        .models
        .as_mut()
        .unwrap()
        .begin_refresh(Refresh::Manual)
        .unwrap();
    assert!(!s.can_send());
    s.models
        .as_mut()
        .unwrap()
        .complete_groups(refresh, Ok(Vec::new()));
    assert!(!s.can_send());
    assert!(s.model_hint().is_some());
}

#[test]
fn queued_saves_capture_the_last_snapshot_and_keep_a_read_only_previous_copy() {
    let temp = tempfile::tempdir().unwrap();
    let archive = Archive::new(temp.path().into(), account(Realm::Xingmang));
    let (mut workspace, writer) = archive.clone().load(false).unwrap();
    let writer = writer.unwrap();
    workspace.set_draft("第一次", 1).unwrap();
    assert!(writer.queue(&workspace, false));
    writer.run().unwrap();
    workspace.set_draft("中间态", 2).unwrap();
    assert!(writer.queue(&workspace, false));
    workspace.set_draft("最终版", 3).unwrap();
    assert!(!writer.queue(&workspace, false));
    workspace.set_draft("尚未保存", 4).unwrap();
    writer.run().unwrap();
    let (previous, readonly) = archive.clone().load(true).unwrap();
    assert!(readonly.is_none());
    assert_eq!(previous.active().draft, "第一次");
    assert_eq!(archive.load(false).unwrap().0.active().draft, "最终版");

    let legacy = Archive::new(temp.path().into(), account(Realm::Legacy));
    assert!(legacy.load(false).unwrap().0.active().draft.is_empty());
}

#[test]
fn retry_never_overwrites_an_external_edit_or_rotates_a_good_backup() {
    let temp = tempfile::tempdir().unwrap();
    let archive = Archive::new(temp.path().into(), account(Realm::Xingmang));
    let (mut workspace, writer) = archive.clone().load(false).unwrap();
    let writer = writer.unwrap();
    workspace.set_draft("原稿", 1).unwrap();
    writer.queue(&workspace, false);
    writer.run().unwrap();
    let (mut concurrent, other) = archive.clone().load(false).unwrap();
    let other = other.unwrap();
    concurrent.set_draft("同账号另一窗口", 2).unwrap();
    other.queue(&concurrent, false);
    other.run().unwrap();
    workspace.set_draft("这边的更改", 3).unwrap();
    assert!(writer.queue(&workspace, false));
    assert!(writer.run().is_err());
    assert!(!writer.queue(&workspace, false));
    assert!(writer.queue(&workspace, true));
    assert!(writer.run().is_err());
    assert_eq!(workspace.active().draft, "这边的更改");
    assert_eq!(
        archive.clone().load(false).unwrap().0.active().draft,
        "同账号另一窗口"
    );
    assert_eq!(archive.load(true).unwrap().0.active().draft, "原稿");
}

#[test]
fn malformed_or_misattributed_primary_never_becomes_a_writable_empty_chat() {
    let temp = tempfile::tempdir().unwrap();
    let id = account(Realm::Xingmang);
    let archive = Archive::new(temp.path().into(), id);
    let (mut workspace, writer) = archive.clone().load(false).unwrap();
    let writer = writer.unwrap();
    workspace.set_draft("真实的旧稿", 1).unwrap();
    writer.queue(&workspace, false);
    writer.run().unwrap();
    let slot = Slot::Conversation(id);
    let previous = workspace_state::load(temp.path(), slot).unwrap().unwrap();
    let wrong = Workspace::new("api-account:17", 1)
        .unwrap()
        .snapshot()
        .unwrap();
    workspace_state::replace(temp.path(), slot, &wrong, Some(&previous)).unwrap();
    assert!(archive.clone().load(false).is_err());
    let (older, writer) = archive.load(true).unwrap();
    assert_eq!(older.active().draft, "真实的旧稿");
    assert!(writer.is_none());
    assert_eq!(
        workspace_state::load(temp.path(), slot).unwrap(),
        Some(wrong)
    );
}
