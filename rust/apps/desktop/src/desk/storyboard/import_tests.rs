use super::*;
use serde_json::json;
use std::fs;

fn practice(marker: &Arc<()>) -> Session {
    let scope = Scope::practice(Arc::downgrade(marker), None);
    let stores = Arc::new(Stores::open(scope.clone(), None).unwrap());
    stores
        .projects
        .save(&sample_item("project-a", "我的本机分镜"))
        .unwrap();
    let mut s = Session {
        scope: Some(scope),
        stores: Some(stores.clone()),
        visible: true,
        ..Default::default()
    };
    s.install(stores.home(None, false).unwrap());
    s
}

fn stage(s: &mut Session) -> Arc<()> {
    let stores = s.stores().unwrap();
    let ticket = Arc::new(());
    let snapshot = stores
        .preview(
            Input::Practice(s.saved.clone().map(Box::new)),
            &Arc::downgrade(&ticket),
        )
        .unwrap();
    let preview = ImportPreview::new(snapshot, &stores, &s.stamp);
    let token = preview.token.clone();
    s.import_preview = Some(preview);
    token
}

#[test]
fn review_lists_new_duplicate_and_fork_without_writing_or_displacing_the_editor() {
    let marker = Arc::new(());
    let mut s = practice(&marker);
    let stores = s.stores().unwrap();
    let original = s.item.clone();
    let token = stage(&mut s);
    assert!(s.busy() && !s.can_import() && !s.can_switch());
    let view = s.import_preview.as_ref().unwrap();
    assert_eq!((view.added, view.copies, view.unchanged), (2, 1, 1));
    assert!(view.rows.iter().any(|row| row.conflict));
    assert!(view.can_confirm());
    assert_eq!(stores.projects.list().unwrap().len(), 1);
    let preview = s.take_import(&token).unwrap();
    assert!(s.take_import(&token).is_err());
    let result = stores.projects.commit_import(&preview.snapshot);
    s.imported(result, stores.projects.list());
    assert_eq!(s.item, original);
    assert_eq!(s.projects.len(), 3);
    assert_eq!(
        stores
            .projects
            .open("project-a")
            .unwrap()
            .project
            .settings
            .idea,
        "我的本机分镜"
    );
    assert!(s.receipt.is_some());
    let second = stage(&mut s);
    assert!(!s.import_preview.as_ref().unwrap().can_confirm());
    assert!(s.take_import(&second).is_err());
}

#[test]
fn cancellation_and_stale_preview_tokens_do_not_grant_permission_to_a_new_preview() {
    let marker = Arc::new(());
    let mut s = practice(&marker);
    let old = stage(&mut s);
    s.cancel_import();
    assert!(!s.busy() && s.can_import());
    let current = stage(&mut s);
    assert!(s.take_import(&old).is_err());
    assert!(
        s.import_preview
            .as_ref()
            .is_some_and(|p| Arc::ptr_eq(&p.token, &current))
    );
    assert_eq!(s.stores().unwrap().projects.list().unwrap().len(), 1);
    drop(marker);
    assert!(!s.import_preview.as_ref().unwrap().can_confirm());
    assert!(s.take_import(&current).is_err());
}

#[test]
fn another_store_or_login_cannot_commit_a_reviewed_snapshot() {
    let marker = Arc::new(());
    let mut s = practice(&marker);
    let original = s.stores().unwrap();
    let token = stage(&mut s);
    let other = practice(&marker);
    s.stores = other.stores;
    assert!(s.take_import(&token).is_err());
    s.stores = Some(original);
    s.stamp = Arc::new(());
    assert!(s.take_import(&token).is_err());
}

#[test]
fn editing_or_running_a_queue_blocks_import_and_practice_never_opens_a_path() {
    let marker = Arc::new(());
    let mut s = practice(&marker);
    let stores = s.stores().unwrap();
    let choice = Arc::new(());
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("example.json");
    fs::write(
        &path,
        serde_json::to_vec(&sample_item("foreign", "示例").transfer().unwrap()).unwrap(),
    )
    .unwrap();
    assert!(
        stores
            .preview(Input::Chosen(path), &Arc::downgrade(&choice))
            .is_err()
    );
    s.pending_checks.push_back("project-b".into());
    assert!(!s.can_import());
    s.pending_checks.clear();
    assert!(s.can_import());
    s.edit(Action::Idea("有一条修改".into())).unwrap();
    assert!(!s.can_import());
    let weak = Arc::downgrade(&choice);
    drop(choice);
    assert!(stores.preview(Input::Practice(None), &weak).is_err());
}

#[test]
fn selected_package_is_a_frozen_snapshot_and_ignores_other_transfer_sections() {
    let marker = Arc::new(());
    let s = practice(&marker);
    let stores = s.stores().unwrap();
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("跨设备迁移.JSON");
    let mut external = sample_item("storyboard-export", "来自旧电脑");
    external.project.shots[0].request_id = Some("external-job".into());
    external.project.shots[0].status = xingmang_storage::story::ShotStatus::Generating;
    let package = json!({
        "format": "xingmang-data-transfer", "version": 1,
        "settings": {}, "conversations": [],
        "videoProjects": [external.transfer().unwrap()],
        "works": {"folder":"../ignored"}
    });
    fs::write(&path, serde_json::to_vec(&package).unwrap()).unwrap();
    let preview = stores
        .projects
        .preview_document(&selected_file(&path).unwrap())
        .unwrap();
    assert_eq!((preview.added, preview.detached), (1, 1));
    fs::write(&path, b"{}").unwrap();
    stores.projects.commit_import(&preview).unwrap();
    let imported = stores.projects.open("storyboard-export").unwrap();
    assert_eq!(imported.project.settings.idea, "来自旧电脑");
    assert!(imported.project.shots[0].request_id.is_none());
    assert!(stores.tasks.list().unwrap().is_empty());
}

#[test]
fn picker_rejects_relative_paths_non_json_files_and_hard_links() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("source.json");
    fs::write(&path, b"{}").unwrap();
    assert!(selected_file(Path::new("source.json")).is_err());
    let other = root.path().join("wrong.txt");
    fs::write(&other, b"{}").unwrap();
    assert!(selected_file(&other).is_err());
    assert!(selected_file(&path).is_ok());
    fs::hard_link(&path, root.path().join("link.json")).unwrap();
    assert!(selected_file(&path).is_err());
}

#[test]
fn a_concurrent_change_requires_repreview_and_never_replaces_the_newer_project() {
    let marker = Arc::new(());
    let mut s = practice(&marker);
    let stores = s.stores().unwrap();
    let token = stage(&mut s);
    let mut edited = s.saved.clone().unwrap();
    edited.project.settings.idea = "另一个窗口已编辑".into();
    stores.projects.save(&edited).unwrap();
    let preview = s.take_import(&token).unwrap();
    let result = stores.projects.commit_import(&preview.snapshot);
    assert!(result.is_err());
    s.imported(result, stores.projects.list());
    assert!(s.notice.is_some() && s.receipt.is_none());
    assert_eq!(s.projects.len(), 1);
    assert_eq!(s.projects[0].project.settings.idea, "另一个窗口已编辑");
}

#[test]
fn individually_selected_legacy_project_and_draft_box_can_be_imported_in_either_order() {
    for reverse in [true, false] {
        let marker = Arc::new(());
        let mut s = practice(&marker);
        let stores = s.stores().unwrap();
        let root = tempfile::tempdir().unwrap();
        let current = root.path().join("current.json");
        let drafts = root.path().join("drafts.json");
        let p = sample_item("first", "旧版当前分镜").project;
        fs::write(&current, serde_json::to_vec(&p).unwrap()).unwrap();
        let draft = sample_item("second", "旧版草稿箱").project;
        let box_file =
            json!({"version":1, "drafts":[{"id":"old-item", "savedAt":12, "project":draft}]});
        fs::write(&drafts, serde_json::to_vec(&box_file).unwrap()).unwrap();
        let mut files = [current, drafts];
        if reverse {
            files.reverse();
        }
        for path in files {
            let bytes = selected_file(&path).unwrap();
            let snapshot = stores.projects.preview_document(&bytes).unwrap();
            assert!(snapshot.is_legacy());
            assert_eq!(snapshot.added, 1);
            let view = ImportPreview::new(snapshot, &stores, &s.stamp);
            let token = view.token.clone();
            s.import_preview = Some(view);
            let plan = s.take_import(&token).unwrap();
            let result = stores.projects.commit_import(&plan.snapshot);
            s.imported(result, stores.projects.list());
            let repeat = stores.projects.preview_document(&bytes).unwrap();
            assert_eq!((repeat.added, repeat.duplicates), (0, 1));
        }
        assert_eq!(s.projects.len(), 3);
        assert_eq!(s.current_id(), Some("project-a"));
        assert_eq!(
            stores
                .projects
                .open("old-item")
                .unwrap()
                .project
                .settings
                .idea,
            "旧版草稿箱"
        );
        assert_eq!(
            stores
                .projects
                .open("legacy-current")
                .unwrap()
                .project
                .settings
                .idea,
            "旧版当前分镜"
        );
    }
}
