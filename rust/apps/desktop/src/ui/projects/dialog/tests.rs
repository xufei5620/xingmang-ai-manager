//! GPUI's in-memory TestWindow and a private temp root exercise the same editor
//! callbacks as the native window without opening a desktop or signing in.
use super::*;
use core::prelude::v1::test;
use gpui::{TestAppContext, VisualTestContext};
use std::{path::Path, sync::Arc};
use xingmang_account_core::{AccountId, Realm};
use xingmang_storage::project_center::{ProjectCenter, Snapshot};

fn owner() -> AccountId {
    AccountId::new(Realm::Xingmang, 71).unwrap()
}

fn mount<'a>(
    cx: &'a mut TestAppContext,
    root: &Path,
    stamp: &Arc<()>,
) -> (Entity<Studio>, &'a mut VisualTestContext) {
    cx.update(gpui_kit::init);
    let mut editor = None;
    let (_, cx) = cx.add_window_view(|w, c| {
        let studio = c.new(|c| Studio::new(w, c));
        editor = Some(studio.clone());
        gpui_kit::base::Root::new(studio, w, c)
    });
    let editor = editor.unwrap();
    send(&editor, cx, |s, w, c| {
        w.activate_window();
        s.bind_project_root(
            Some((owner(), Arc::downgrade(stamp))),
            Some(root.into()),
            w,
            c,
        );
        s.file_cmd(FileCmd::Projects, w, c);
    });
    (editor, cx)
}

fn send(
    editor: &Entity<Studio>,
    cx: &mut VisualTestContext,
    f: impl FnOnce(&mut Studio, &mut Window, &mut Context<Studio>),
) {
    cx.update(|w, c| editor.update(c, |s, c| f(s, w, c)));
    settle(cx);
}

fn settle(cx: &mut VisualTestContext) {
    cx.run_until_parked();
    cx.update(|w, c| w.draw(c).clear(c));
}

fn press_enter(cx: &mut VisualTestContext) {
    // simulate_keystrokes delivers only KeyDown. A button activates on release.
    let os = cx.update(|_, c| c.platform_info().os);
    let keystroke = Keystroke::parse_with_os("enter", os).unwrap();
    cx.simulate_keystrokes("enter");
    cx.simulate_event(KeyUpEvent { keystroke });
    settle(cx);
}

fn input(s: &Studio) -> &Entity<InputState> {
    s.project_hub.form.as_ref().unwrap().input.as_ref().unwrap()
}

fn seed(root: &Path, name: &str) -> ProjectCenter {
    let center = ProjectCenter::new(root, owner(), || true);
    center
        .create(
            name,
            Snapshot::capture(&crate::board::Board::blank(), None).unwrap(),
        )
        .unwrap();
    center
}

#[test]
fn account_names_validate_the_raw_input_and_count_utf16_after_trimming() {
    for name in ["", "    ", "a\n", "\t开头", "控\u{7f}制", "控\u{85}制"] {
        assert!(name_error(name, None).is_some());
    }
    assert!(name_error("  同名 ", Some("同名")).is_some());
    let limit = "🌙".repeat(64);
    assert!(name_error(&format!("  {limit}  "), None).is_none());
    assert!(name_error(&format!("{limit}a"), None).is_some());
    let copy = draft_name(Action::Duplicate, &limit);
    assert!(copy.ends_with(" 副本"));
    assert!(name_error(&copy, None).is_none());
}

#[gpui::test]
fn rename_persists_the_latest_edit_and_cannot_double_submit(cx: &mut TestAppContext) {
    let temp = tempfile::tempdir().unwrap();
    let stamp = Arc::new(());
    let disk = seed(temp.path(), "清晨");
    let (editor, cx) = mount(cx, temp.path(), &stamp);
    send(&editor, cx, |s, w, c| {
        let p = s.project_hub.entries()[0].clone();
        s.choose_account_project(p, w, c);
    });
    send(&editor, cx, |s, w, c| {
        assert_eq!(s.project().label, "清晨");
        assert!(s.project().path().is_none());
        s.exec(Cmd::Insert(Kind::Prompt), w, c);
        assert!(s.project().dirty(&s.board));
        s.file_cmd(FileCmd::Projects, w, c);
    });
    send(&editor, cx, |s, w, c| {
        let p = s.project_hub.entries()[0].clone();
        s.open_project_dialog(Action::Rename, Some(p), w, c);
        assert!(input(s).read(c).focus_handle(c).is_focused(w));
        assert!(
            s.project_hub
                .form
                .as_ref()
                .unwrap()
                .disabled(s, c)
                .is_some()
        );
    });
    cx.simulate_input("暮色");
    send(&editor, cx, |s, w, c| {
        assert_eq!(input(s).read(c).value().as_ref(), "暮色");
        s.submit_project(w, c);
        assert!(s.project_hub.busy());
        assert!(s.project_hub.form.as_ref().unwrap().trap.is_focused(w));
        s.submit_project(w, c);
        s.file_cmd(FileCmd::Back, w, c);
        assert!(!s.should_close(w, c));
        assert!(s.project_hub.has_dialog());
    });
    cx.update(|_, c| {
        let s = editor.read(c);
        assert_eq!(s.project().label, "暮色");
        assert!(!s.project().dirty(&s.board));
        assert!(!s.project_hub.has_dialog());
        assert!(!s.project_hub.busy());
    });
    let list = disk.list().unwrap();
    assert_eq!(list.active.len(), 1);
    assert_eq!(list.active[0].name, "暮色");
    assert_eq!(list.active[0].node_count, 1);
}

#[gpui::test]
fn delete_defaults_to_cancel_and_requires_a_prepared_explicit_confirmation(
    cx: &mut TestAppContext,
) {
    let temp = tempfile::tempdir().unwrap();
    let stamp = Arc::new(());
    let disk = seed(temp.path(), "归档示例");
    let (editor, cx) = mount(cx, temp.path(), &stamp);
    send(&editor, cx, |s, w, c| {
        let p = s.project_hub.entries()[0].clone();
        s.open_project_dialog(Action::Archive, Some(p), w, c);
        assert!(s.project_hub.form.as_ref().unwrap().confirm.is_focused(w));
    });
    press_enter(cx);
    assert_eq!(disk.list().unwrap().archived.len(), 1);
    let ask = |s: &mut Studio, w: &mut Window, c: &mut Context<Studio>| {
        s.project_hub.section = Section::Archived;
        let p = s.project_hub.entries()[0].clone();
        s.open_project_dialog(Action::Delete, Some(p), w, c);
        assert!(s.project_hub.busy());
        assert!(s.project_hub.form.as_ref().unwrap().trap.is_focused(w));
        assert!(s.project_hub.form.as_ref().unwrap().delete.is_none());
    };
    send(&editor, cx, ask);
    cx.update(|w, c| {
        let f = editor.read(c).project_hub.form.as_ref().unwrap();
        assert!(f.cancel.is_focused(w));
        assert_eq!(f.delete.as_ref().unwrap().name(), "归档示例");
    });
    press_enter(cx);
    assert_eq!(disk.list().unwrap().archived.len(), 1);
    send(&editor, cx, ask);
    cx.simulate_keystrokes("tab");
    cx.update(|w, c| {
        assert!(
            editor
                .read(c)
                .project_hub
                .form
                .as_ref()
                .unwrap()
                .confirm
                .is_focused(w)
        )
    });
    press_enter(cx);
    assert!(disk.list().unwrap().archived.is_empty());
}

#[gpui::test]
fn session_change_invalidates_queued_writes_and_keeps_the_work_board_private(
    cx: &mut TestAppContext,
) {
    let temp = tempfile::tempdir().unwrap();
    let stamp = Arc::new(());
    let disk = seed(temp.path(), "私有项目");
    let (editor, cx) = mount(cx, temp.path(), &stamp);
    send(&editor, cx, |s, w, c| {
        s.choose_account_project(s.project_hub.entries()[0].clone(), w, c)
    });
    let other = Arc::new(());
    send(&editor, cx, |s, w, c| {
        s.exec(Cmd::Insert(Kind::Prompt), w, c);
        let version = s.board.content_id();
        s.file_cmd(FileCmd::Save, w, c);
        assert!(s.project_hub.busy());
        drop(stamp);
        s.bind_project_root(
            Some((
                AccountId::new(Realm::Legacy, 71).unwrap(),
                Arc::downgrade(&other),
            )),
            Some(temp.path().into()),
            w,
            c,
        );
        assert!(s.project_locked());
        assert!(!s.should_close(w, c));
        s.exec(Cmd::File(FileCmd::Replace(Intent::New)), w, c);
        assert_eq!(version, s.board.content_id());
        assert!(s.project_hub.list.is_none());
        assert!(!s.project_hub.busy());
    });
    assert_eq!(disk.list().unwrap().active[0].node_count, 0);
    let reauth = Arc::new(());
    send(&editor, cx, |s, w, c| {
        s.bind_project_root(
            Some((owner(), Arc::downgrade(&reauth))),
            Some(temp.path().into()),
            w,
            c,
        );
        assert!(!s.project_locked());
        assert!(s.project().dirty(&s.board));
        assert_eq!(s.board.counts().0, 1);
        s.file_cmd(FileCmd::Save, w, c);
    });
    cx.update(|_, c| {
        let s = editor.read(c);
        assert!(matches!(
            s.files.dialog,
            Dialog::Report {
                save_copy: true,
                ..
            }
        ));
        assert!(s.project().dirty(&s.board));
    });
    assert_eq!(disk.list().unwrap().active[0].node_count, 0);
}

#[gpui::test]
fn a_late_local_save_as_cannot_unlock_another_accounts_view(cx: &mut TestAppContext) {
    let temp = tempfile::tempdir().unwrap();
    let stamp = Arc::new(());
    let disk = seed(temp.path(), "我的画布");
    let (editor, cx) = mount(cx, temp.path(), &stamp);
    send(&editor, cx, |s, w, c| {
        s.choose_account_project(s.project_hub.entries()[0].clone(), w, c)
    });
    let path = temp.path().join("另存的画布.xmcanvas");
    let other = Arc::new(());
    send(&editor, cx, |s, w, c| {
        s.exec(Cmd::Insert(Kind::Prompt), w, c);
        let saved = s.project().write(&s.board, Some(path.clone())).unwrap();
        s.bind_project_root(None, None, w, c);
        assert!(s.project_locked());
        s.accept_saved(Ok(saved), None, w, c);
        assert!(s.project().account.is_none());
        assert!(s.project_locked());
        s.bind_project_root(
            Some((
                AccountId::new(Realm::Xingmang, 72).unwrap(),
                Arc::downgrade(&other),
            )),
            Some(temp.path().into()),
            w,
            c,
        );
        assert!(s.project_locked());
        s.bind_project_root(
            Some((owner(), Arc::downgrade(&stamp))),
            Some(temp.path().into()),
            w,
            c,
        );
        assert!(!s.project_locked());
        assert_eq!(s.project().path(), Some(path.as_path()));
        assert_eq!(s.board.counts().0, 1);
    });
    assert_eq!(disk.list().unwrap().active[0].node_count, 0);
}

#[gpui::test]
fn archive_protects_edits_and_restore_reopens_the_saved_document(cx: &mut TestAppContext) {
    let temp = tempfile::tempdir().unwrap();
    let stamp = Arc::new(());
    let disk = seed(temp.path(), "手稿");
    let (editor, cx) = mount(cx, temp.path(), &stamp);
    send(&editor, cx, |s, w, c| {
        s.choose_account_project(s.project_hub.entries()[0].clone(), w, c)
    });
    send(&editor, cx, |s, w, c| {
        s.exec(Cmd::Insert(Kind::Prompt), w, c);
        s.file_cmd(FileCmd::Projects, w, c);
    });
    send(&editor, cx, |s, w, c| {
        let p = s.project_hub.entries()[0].clone();
        s.open_project_dialog(Action::Archive, Some(p), w, c);
        let form = s.project_hub.form.as_ref().unwrap();
        assert!(form.cancel.is_focused(w));
        assert!(form.disabled(s, c).is_some());
        s.submit_project(w, c);
        assert!(!s.project_hub.busy());
        s.cancel_project_dialog(w, c);
        s.file_cmd(FileCmd::Back, w, c);
        s.file_cmd(FileCmd::Save, w, c);
    });
    send(&editor, cx, |s, w, c| s.file_cmd(FileCmd::Projects, w, c));
    send(&editor, cx, |s, w, c| {
        let p = s.project_hub.entries()[0].clone();
        s.open_project_dialog(Action::Archive, Some(p), w, c);
        s.submit_project(w, c);
    });
    assert_eq!(disk.list().unwrap().archived[0].node_count, 1);
    send(&editor, cx, |s, w, c| {
        assert!(s.work_project().account.is_none());
        s.project_hub.section = Section::Archived;
        let p = s.project_hub.entries()[0].clone();
        s.open_project_dialog(Action::Restore, Some(p), w, c);
        s.submit_project(w, c);
    });
    send(&editor, cx, |s, w, c| {
        assert!(s.project_hub.section == Section::Active);
        s.choose_account_project(s.project_hub.entries()[0].clone(), w, c);
    });
    cx.update(|_, c| {
        let s = editor.read(c);
        assert_eq!(s.project().label, "手稿");
        assert_eq!(s.board.counts().0, 1);
        assert!(!s.project().dirty(&s.board));
    });
}

#[gpui::test]
fn restore_at_the_active_limit_explains_the_block_and_defaults_to_cancel(cx: &mut TestAppContext) {
    use xingmang_storage::project_center::MAX_ACTIVE_PROJECTS;
    let temp = tempfile::tempdir().unwrap();
    let stamp = Arc::new(());
    let disk = seed(temp.path(), "等待恢复");
    disk.archive(&disk.list().unwrap().active[0]).unwrap();
    seed(temp.path(), "现有项目");
    let (editor, cx) = mount(cx, temp.path(), &stamp);
    send(&editor, cx, |s, w, c| {
        // Pin the list at its UI limit without writing 100 fixture records.
        let list = s.project_hub.list.as_mut().unwrap();
        list.active
            .resize(MAX_ACTIVE_PROJECTS, list.active[0].clone());
        let project = list.archived[0].clone();
        s.project_hub.section = Section::Archived;
        s.open_project_dialog(Action::Restore, Some(project), w, c);
        let form = s.project_hub.form.as_ref().unwrap();
        assert_eq!(
            form.disabled(s, c),
            Some(ProjectError::ActiveLimit.to_string())
        );
        assert!(form.cancel.is_focused(w));
        s.submit_project(w, c);
        assert!(!s.project_hub.busy());
    });
    press_enter(cx);
    assert_eq!(disk.list().unwrap().archived.len(), 1);
}

#[gpui::test]
fn a_stale_rename_keeps_the_form_and_refocuses_the_input(cx: &mut TestAppContext) {
    let temp = tempfile::tempdir().unwrap();
    let stamp = Arc::new(());
    let disk = seed(temp.path(), "原名称");
    let (editor, cx) = mount(cx, temp.path(), &stamp);
    send(&editor, cx, |s, w, c| {
        let p = s.project_hub.entries()[0].clone();
        s.open_project_dialog(Action::Rename, Some(p), w, c);
    });
    let latest = disk.list().unwrap().active[0].clone();
    disk.rename(&latest, "已在别处更改", None).unwrap();
    cx.simulate_input("本机编辑");
    press_enter(cx);
    cx.update(|w, c| {
        let s = editor.read(c);
        let f = s.project_hub.form.as_ref().unwrap();
        assert_eq!(f.failure, Some(ProjectError::Stale));
        assert!(f.disabled(s, c).is_some());
        assert!(input(s).read(c).focus_handle(c).is_focused(w));
        assert_eq!(f.name(c).as_ref(), "本机编辑");
    });
    cx.simulate_keystrokes("escape");
    cx.update(|_, c| {
        let s = editor.read(c);
        assert!(matches!(s.files.dialog, Dialog::Projects { .. }));
        assert!(!s.project_hub.has_dialog());
    });
    assert_eq!(disk.list().unwrap().active[0].name, "已在别处更改");
}

#[gpui::test]
fn creating_and_duplicating_leave_other_documents_and_source_edits_intact(cx: &mut TestAppContext) {
    let temp = tempfile::tempdir().unwrap();
    let stamp = Arc::new(());
    let disk = ProjectCenter::new(temp.path(), owner(), || true);
    let (editor, cx) = mount(cx, temp.path(), &stamp);
    send(&editor, cx, |s, w, c| {
        s.open_project_dialog(Action::Create, None, w, c)
    });
    cx.simulate_input("原项目");
    press_enter(cx);
    send(&editor, cx, |s, w, c| {
        assert_eq!(s.project().label, "原项目");
        assert!(s.project().account.is_some());
        s.exec(Cmd::Insert(Kind::Prompt), w, c);
        s.file_cmd(FileCmd::Projects, w, c);
    });
    send(&editor, cx, |s, w, c| {
        let p = s.project_hub.entries()[0].clone();
        s.open_project_dialog(Action::Duplicate, Some(p), w, c);
        assert_eq!(input(s).read(c).value().as_ref(), "原项目 副本");
    });
    press_enter(cx);
    let list = disk.list().unwrap();
    assert_eq!(list.active.len(), 2);
    assert_eq!(
        (list.active[0].name.as_str(), list.active[0].node_count),
        ("原项目 副本", 1)
    );
    assert_eq!(
        (list.active[1].name.as_str(), list.active[1].node_count),
        ("原项目", 0)
    );
    send(&editor, cx, |s, w, c| {
        assert!(s.project().dirty(&s.board));
        s.choose_account_project(s.project_hub.entries()[0].clone(), w, c);
        assert!(matches!(s.files.dialog, Dialog::Confirm(Intent::Account)));
        s.file_cmd(FileCmd::Back, w, c);
        assert!(s.project_hub.pending_open.is_none());
        assert_eq!(s.project().label, "原项目");
        assert!(s.project().dirty(&s.board));
        s.file_cmd(FileCmd::Save, w, c);
    });
    assert!(
        disk.list()
            .unwrap()
            .active
            .iter()
            .all(|p| p.node_count == 1)
    );
}

#[gpui::test]
fn invalid_name_tab_cycle_skips_the_disabled_submit_and_preserves_the_opener(
    cx: &mut TestAppContext,
) {
    let temp = tempfile::tempdir().unwrap();
    let stamp = Arc::new(());
    seed(temp.path(), "焦点");
    let (editor, cx) = mount(cx, temp.path(), &stamp);
    send(&editor, cx, |s, w, c| {
        let p = s.project_hub.entries()[0].clone();
        s.open_project_dialog(Action::Rename, Some(p), w, c);
    });
    cx.simulate_keystrokes("tab");
    cx.update(|w, c| {
        let form = editor.read(c).project_hub.form.as_ref().unwrap();
        assert!(form.cancel.is_focused(w));
    });
    cx.simulate_keystrokes("tab");
    cx.update(|w, c| {
        let form = editor.read(c).project_hub.form.as_ref().unwrap();
        assert!(form.trap.contains_focused(w, c));
        assert!(!form.confirm.is_focused(w));
    });
    cx.simulate_keystrokes("shift-tab");
    cx.update(|w, c| {
        assert!(
            editor
                .read(c)
                .project_hub
                .form
                .as_ref()
                .unwrap()
                .cancel
                .is_focused(w)
        )
    });
    cx.simulate_keystrokes("escape");
    cx.update(|w, c| {
        let s = editor.read(c);
        assert!(!s.project_hub.has_dialog());
        assert!(s.project_hub.trap.is_focused(w));
    });
}

#[gpui::test]
fn a_local_work_file_survives_logout_and_does_not_consume_an_account_slot(cx: &mut TestAppContext) {
    let temp = tempfile::tempdir().unwrap();
    let stamp = Arc::new(());
    let path = temp.path().join("独立文件.xmcanvas");
    let blank = crate::project::Loaded::blank();
    blank
        .project
        .write(&blank.board, Some(path.clone()))
        .unwrap();
    let (editor, cx) = mount(cx, temp.path(), &stamp);
    send(&editor, cx, |s, w, c| {
        assert_eq!(
            s.project_hub.list.as_ref().unwrap().counts().total(),
            Some(0)
        );
        s.file_cmd(FileCmd::Back, w, c);
        s.accept_loaded(crate::project::Loaded::open(&path, false), w, c);
    });
    send(&editor, cx, |s, w, c| {
        s.exec(Cmd::Insert(Kind::Prompt), w, c);
        s.file_cmd(FileCmd::Projects, w, c);
    });
    send(&editor, cx, |s, w, c| {
        s.bind_project_root(None, None, w, c);
        assert!(!s.project_locked());
        assert_eq!(s.project().path(), Some(path.as_path()));
        assert!(s.project().dirty(&s.board));
        assert!(matches!(s.files.dialog, Dialog::None));
        s.file_cmd(FileCmd::Save, w, c);
    });
    assert_eq!(
        crate::project::Loaded::open(&path, false)
            .unwrap()
            .board
            .counts()
            .0,
        1
    );
}
