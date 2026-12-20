use super::*;
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use tempfile::TempDir;

fn account(realm: Realm, id: u64) -> AccountId {
    AccountId::new(realm, id).unwrap()
}

fn center(dir: &TempDir) -> ProjectCenter {
    ProjectCenter::new(dir.path(), account(Realm::Xingmang, 7), || true)
}

fn snapshot() -> Snapshot {
    Snapshot::capture(&Board::blank(), None).unwrap()
}

#[test]
fn isolate_same_number_across_realms_and_discard_stale_session_results() {
    let dir = tempfile::tempdir().unwrap();
    let first = center(&dir);
    assert!(first.recent().unwrap().is_empty());
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    let project = first.create("第一张", snapshot()).unwrap();
    for owner in [account(Realm::Legacy, 7), account(Realm::Xingmang, 8)] {
        let other = ProjectCenter::new(dir.path(), owner, || true);
        assert!(other.recent().unwrap().is_empty());
        assert!(matches!(
            other.open(&project.id, None),
            Err(ProjectError::NotFound)
        ));
        other.create("另一张", snapshot()).unwrap();
        assert!(matches!(other.archive(&project), Err(ProjectError::Stale)));
    }
    let signed_in = Arc::new(AtomicBool::new(true));
    let active = signed_in.clone();
    let session = ProjectCenter::new(dir.path(), first.owner, move || {
        active.swap(false, Ordering::SeqCst)
    });
    assert!(matches!(session.recent(), Err(ProjectError::Stale)));
    let reopened = center(&dir);
    assert_eq!(reopened.recent().unwrap().len(), 1);
    assert!(matches!(
        reopened.save(&project, snapshot()),
        Err(ProjectError::Stale)
    ));
    assert_eq!(reopened.recent().unwrap()[0].name, "第一张");
}

#[test]
fn recent_and_center_have_distinct_sort_orders_and_focus_is_read_only() {
    let dir = tempfile::tempdir().unwrap();
    let store = center(&dir);
    let cover = Cover::new("video", &"a".repeat(43)).unwrap();
    let doc = Snapshot::capture(&Board::blank(), Some(cover.clone())).unwrap();
    let a = store.create("  海报   草稿  ", doc).unwrap();
    let b = store.create("第二张", snapshot()).unwrap();
    let OpenProject::Loaded { project, .. } = store.open(&a.id, None).unwrap() else {
        panic!()
    };
    assert!(matches!(
        store.open(&a.id, Some(&project)),
        Ok(OpenProject::Focus)
    ));
    let b = store.rename(&b, "更新", None).unwrap();
    assert_eq!(store.list().unwrap().active[0].id, a.id);
    let main = store.recent().unwrap();
    assert_eq!(main[0].id, b.id);
    assert_eq!(main[1].name, "海报 草稿");
    assert_eq!(main[1].cover.as_ref(), Some(&cover));
    for (kind, asset) in [
        ("audio", "a".repeat(43)),
        ("image", "../".repeat(15)),
        ("video", "b".repeat(44)),
    ] {
        assert!(Cover::new(kind, &asset).is_none());
    }
    assert!(matches!(
        store.open("../demo", None),
        Err(ProjectError::InvalidId)
    ));
    assert!(matches!(
        store.open("11111111-1111-4111-8111-111111111111", None),
        Err(ProjectError::NotFound)
    ));
    let archived = store.archive(&project).unwrap();
    assert_eq!(store.recent().unwrap().len(), 1);
    assert!(matches!(
        store.open(&a.id, Some(&archived)),
        Err(ProjectError::Archived)
    ));
}

#[test]
fn archived_then_restored_project_rejects_delayed_autosave_and_rename() {
    let dir = tempfile::tempdir().unwrap();
    let store = center(&dir);
    let initial = store.create("原名", snapshot()).unwrap();
    let archived = store.archive(&initial).unwrap();
    assert!(matches!(
        store.save(&archived, snapshot()),
        Err(ProjectError::Archived)
    ));
    let restored = store.restore(&archived).unwrap();
    assert!(matches!(
        store.save(&initial, snapshot()),
        Err(ProjectError::Stale)
    ));
    assert!(matches!(
        store.rename(&initial, "迟到", None),
        Err(ProjectError::Stale)
    ));
    let saved = store.save(&restored, snapshot()).unwrap();
    let graph = Board::new(0);
    let changed = Snapshot::capture(&graph, None).unwrap();
    let renamed = store.rename(&saved, "  最新  ", Some(changed)).unwrap();
    assert_eq!(renamed.name, "最新");
    assert_eq!(renamed.node_count, graph.visible_nodes().count());
    assert!(matches!(
        store.save(&saved, snapshot()),
        Err(ProjectError::Stale)
    ));
    let OpenProject::Loaded { board, .. } = store.open(&renamed.id, None).unwrap() else {
        panic!()
    };
    assert_eq!(board.encode().unwrap(), graph.encode().unwrap());
}

#[test]
fn only_a_fresh_confirmation_removes_an_archived_record_and_never_user_files() {
    let dir = tempfile::tempdir().unwrap();
    let external = dir.path().join("自选.xmcanvas");
    fs::write(&external, b"customer document").unwrap();
    let store = center(&dir);
    let item = store.create("旧稿", snapshot()).unwrap();
    assert!(matches!(
        store.prepare_delete(&item),
        Err(ProjectError::MustArchive)
    ));
    let archived = store.archive(&item).unwrap();
    let cancel = store.prepare_delete(&archived).unwrap();
    assert_eq!(cancel.name(), "旧稿");
    assert!(!store.finish_delete(cancel, false).unwrap());
    assert_eq!(store.list().unwrap().archived.len(), 1);
    let obsolete = store.prepare_delete(&archived).unwrap();
    let fresh = store.archive(&store.restore(&archived).unwrap()).unwrap();
    assert_eq!(
        store.finish_delete(obsolete, true),
        Err(ProjectError::Stale)
    );
    let confirm = store.prepare_delete(&fresh).unwrap();
    assert!(store.finish_delete(confirm, true).unwrap());
    assert_eq!(
        center(&dir).list().unwrap().counts(),
        ProjectCounts::default()
    );
    let new_project = store.create("新建", snapshot()).unwrap();
    assert_ne!(new_project.id, item.id);
    assert!(matches!(
        store.open(&item.id, None),
        Err(ProjectError::NotFound)
    ));
    assert!(matches!(store.restore(&fresh), Err(ProjectError::Stale)));
    assert_eq!(fs::read(external).unwrap(), b"customer document");
}

#[test]
fn rejects_invalid_titles_and_keeps_the_last_commit_on_failed_rename() {
    let dir = tempfile::tempdir().unwrap();
    let store = center(&dir);
    let project = store.create("完稿", snapshot()).unwrap();
    for title in ["\t", "a\nb", "a\0b", &"🪐".repeat(65)] {
        assert!(matches!(
            store.rename(&project, title, None),
            Err(ProjectError::InvalidTitle)
        ));
    }
    assert_eq!(store.recent().unwrap()[0].name, "完稿");
}

#[test]
fn duplicates_saved_or_pending_graph_without_touching_the_source() {
    let dir = tempfile::tempdir().unwrap();
    let store = center(&dir);
    let cover = Cover::new("image", &"a".repeat(43)).unwrap();
    let graph = Board::new(0);
    let document = Snapshot::capture(&graph, Some(cover.clone())).unwrap();
    let original = store.create("原件", document).unwrap();
    let bytes = fs::read(first_record(&dir)).unwrap();
    let copy = store.duplicate(&original, "  已存副本 ", None).unwrap();
    assert_ne!(copy.id, original.id);
    assert!(!original.same_version(&copy));
    assert_eq!(copy.name, "已存副本");
    assert_eq!(copy.node_count, original.node_count);
    assert_eq!(copy.preview_asset.as_ref(), Some(&cover));
    assert!(copy.created_at > original.created_at);
    let pending = store
        .duplicate(&original, "待存副本", Some(snapshot()))
        .unwrap();
    assert_ne!(pending.id, copy.id);
    assert_eq!(pending.node_count, 0);
    assert!(pending.preview_asset.is_none());
    for (project, expected) in [(&copy, graph), (&pending, Board::blank())] {
        let OpenProject::Loaded { board, .. } = store.open(&project.id, None).unwrap() else {
            panic!()
        };
        assert_eq!(board.encode().unwrap(), expected.encode().unwrap());
    }
    let listed = store.list().unwrap();
    let same = listed.active.iter().find(|p| p.id == original.id).unwrap();
    assert!(original.same_version(same));
    assert_eq!(fs::read(first_record(&dir)).unwrap(), bytes);
    let other = center(&dir).list().unwrap();
    assert!(!original.same_version(other.active.iter().find(|p| p.id == original.id).unwrap()));
}

#[test]
fn duplicate_validates_even_when_given_a_pending_snapshot() {
    let dir = tempfile::tempdir().unwrap();
    let store = center(&dir);
    let project = store.create("原件", snapshot()).unwrap();
    let foreign = ProjectCenter::new(dir.path(), account(Realm::Legacy, 7), || true);
    assert!(matches!(
        foreign.duplicate(&project, "跨站", Some(snapshot())),
        Err(ProjectError::Stale)
    ));
    assert!(matches!(
        store.duplicate(&project, "  ", None),
        Err(ProjectError::InvalidTitle)
    ));
    let changed = store.save(&project, snapshot()).unwrap();
    assert!(!changed.same_version(&project));
    assert!(matches!(
        store.duplicate(&project, "延迟", Some(snapshot())),
        Err(ProjectError::Stale)
    ));
    let archived = store.archive(&changed).unwrap();
    assert!(matches!(
        store.duplicate(&archived, "归档副本", Some(snapshot())),
        Err(ProjectError::Archived)
    ));
    assert_eq!(
        store.list().unwrap().counts(),
        ProjectCounts {
            active: 0,
            archived: 1
        }
    );
    assert_eq!(foreign.list().unwrap().counts(), ProjectCounts::default());
}

#[test]
fn replacing_the_source_during_staging_prevents_publication_of_the_copy() {
    let dir = tempfile::tempdir().unwrap();
    let store = center(&dir);
    let project = store.create("原件", snapshot()).unwrap();
    let path = first_record(&dir);
    let previous = dir.path().join("prior");
    let job = store.for_selection(move || {
        // The lock and original are the only entries until the copy is staged.
        if !previous.exists() && fs::read_dir(path.parent().unwrap()).unwrap().count() == 3 {
            fs::rename(&path, &previous).unwrap();
            fs::copy(&previous, &path).unwrap();
        }
        true
    });
    assert!(matches!(
        job.duplicate(&project, "未提交", Some(snapshot())),
        Err(ProjectError::Stale)
    ));
    let remaining = store.list().unwrap().active;
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].id, project.id);
    assert!(!remaining[0].same_version(&project));
}

fn seed_range(
    store: &ProjectCenter,
    template: &ProjectSummary,
    slots: std::ops::Range<usize>,
    archived: bool,
) {
    let lock = store.lock().unwrap();
    let doc = snapshot();
    for slot in slots {
        let mut project = template.details.clone();
        project.id = format!("00000000-0000-4000-8000-{slot:012}");
        project.archived_at = archived.then_some(project.updated_at);
        lock.commit(slot, None, Some(project), &doc.workflow, None)
            .unwrap();
    }
}

#[test]
fn capacity_counts_every_record_and_rechecks_the_last_slot_under_lock() {
    let dir = tempfile::tempdir().unwrap();
    let store = center(&dir);
    let first = store.create("新建", snapshot()).unwrap();
    seed_range(&store, &first, 1..100, false);
    assert!(matches!(
        store.create("已满", snapshot()),
        Err(ProjectError::ActiveLimit)
    ));
    assert!(matches!(
        store.duplicate(&first, "超额", None),
        Err(ProjectError::ActiveLimit)
    ));
    let archived = store.archive(&first).unwrap();
    let other = center(&dir);
    let replacement = other.create("补位", snapshot()).unwrap();
    assert!(matches!(
        store.restore(&archived),
        Err(ProjectError::ActiveLimit)
    ));
    let replacement = other.archive(&replacement).unwrap();
    let restored = store.restore(&archived).unwrap();
    seed_range(&store, &first, 101..500, true);
    assert_eq!(
        store.list().unwrap().counts(),
        ProjectCounts {
            active: 100,
            archived: 400
        }
    );
    let old = store.archive(&restored).unwrap();
    let source = store.list().unwrap().active.pop().unwrap();
    assert!(matches!(
        store.duplicate(&source, "总数超额", Some(snapshot())),
        Err(ProjectError::TotalLimit)
    ));
    assert!(matches!(
        store.create("仍满", snapshot()),
        Err(ProjectError::TotalLimit)
    ));
    store.restore(&old).unwrap();
    let confirm = other.prepare_delete(&replacement).unwrap();
    assert!(other.finish_delete(confirm, true).unwrap());
    assert_eq!(
        store.list().unwrap().counts(),
        ProjectCounts {
            active: 100,
            archived: 399
        }
    );
    assert!(matches!(
        store.create("未归档已满", snapshot()),
        Err(ProjectError::ActiveLimit)
    ));
}

#[test]
fn never_uses_the_recent_page_as_the_inventory_or_overwrites_unknown_versions() {
    let dir = tempfile::tempdir().unwrap();
    let store = center(&dir);
    let project = store.create("原稿", snapshot()).unwrap();
    seed_range(&store, &project, 1..103, false);
    assert_eq!(store.recent().unwrap().len(), 100);
    assert_eq!(store.list().unwrap().counts().active, 103);
    let path = first_record(&dir);
    let text = fs::read_to_string(&path).unwrap();
    let future = text.replacen("\"version\":1", "\"version\":99", 1);
    assert_ne!(text, future);
    fs::write(&path, &future).unwrap();
    assert!(matches!(store.list(), Err(ProjectError::InvalidRecord)));
    assert!(matches!(
        store.create("不能漏算", snapshot()),
        Err(ProjectError::InvalidRecord)
    ));
    assert!(matches!(
        store.archive(&project),
        Err(ProjectError::InvalidRecord)
    ));
    assert_eq!(fs::read_to_string(path).unwrap(), future);
}

#[test]
fn unknown_native_document_even_with_valid_metadata_stays_untouched() {
    let dir = tempfile::tempdir().unwrap();
    let store = center(&dir);
    let sample = store.create("旧项目", snapshot()).unwrap();
    let future =
        RawValue::from_string(r#"{"schema":"xingmang.canvas","version":999,"nodes":[]}"#.into())
            .unwrap();
    let entered = store
        .lock()
        .unwrap()
        .replace(&sample.version, Some(sample.details), &future)
        .unwrap();
    let project = store.observe(entered).unwrap();
    let path = first_record(&dir);
    let before = fs::read(&path).unwrap();
    assert!(matches!(
        store.open(&project.id, None),
        Err(ProjectError::InvalidDocument)
    ));
    assert!(matches!(
        store.save(&project, snapshot()),
        Err(ProjectError::InvalidDocument)
    ));
    assert!(matches!(
        store.duplicate(&project, "未知版本", Some(snapshot())),
        Err(ProjectError::InvalidDocument)
    ));
    assert!(matches!(
        store.archive(&project),
        Err(ProjectError::InvalidDocument)
    ));
    assert_eq!(fs::read(&path).unwrap(), before);
}

fn first_record(dir: &TempDir) -> PathBuf {
    dir.path()
        .join("XingmangRust-Canvas-v1")
        .join("xm-account-user-7")
        .join("project-0.json")
}

#[test]
fn rejects_substituted_payloads_and_hard_links_even_when_the_name_is_unchanged() {
    let dir = tempfile::tempdir().unwrap();
    let store = center(&dir);
    let project = store.create("文档", snapshot()).unwrap();
    let path = first_record(&dir);
    let original = fs::read_to_string(&path).unwrap();
    let changed = original.replace("xingmang.canvas", "xingmang.legacy");
    assert_ne!(changed, original);
    assert_eq!(changed.len(), original.len());
    fs::write(&path, &changed).unwrap();
    assert!(matches!(
        store.rename(&project, "不应生效", Some(snapshot())),
        Err(ProjectError::InvalidRecord)
    ));
    assert_eq!(fs::read_to_string(&path).unwrap(), changed);
    fs::write(&path, &original).unwrap();
    let outside = dir.path().join("用户文件.json");
    fs::hard_link(&path, &outside).unwrap();
    assert!(store.list().is_err());
    assert!(store.save(&project, snapshot()).is_err());
    assert_eq!(fs::read_to_string(outside).unwrap(), original);
}

#[test]
fn serialized_writers_recheck_versions_and_session_before_and_after_commit() {
    let dir = tempfile::tempdir().unwrap();
    let store = center(&dir);
    let item = store.create("初稿", snapshot()).unwrap();
    let other = center(&dir);
    let stale = other.list().unwrap().active.pop().unwrap();
    {
        let _held = store.lock().unwrap();
        assert!(matches!(other.archive(&stale), Err(ProjectError::Busy)));
    }
    let project = store.save(&item, snapshot()).unwrap();
    assert!(matches!(other.archive(&stale), Err(ProjectError::Stale)));
    let file = first_record(&dir);
    let before =
        store.for_selection(move || fs::read_dir(file.parent().unwrap()).unwrap().count() == 2);
    assert!(matches!(
        before.rename(&project, "不提交", Some(snapshot())),
        Err(ProjectError::Stale)
    ));
    assert_eq!(store.recent().unwrap()[0].name, "初稿");
    let file = first_record(&dir);
    let after = store.for_selection(move || !fs::read_to_string(&file).unwrap().contains("需核对"));
    assert!(matches!(
        after.rename(&project, "需核对", None),
        Err(ProjectError::OutcomeUnknown)
    ));
    assert_eq!(store.recent().unwrap()[0].name, "需核对");
}

#[test]
fn account_switch_while_confirming_never_consumes_the_record() {
    let dir = tempfile::tempdir().unwrap();
    let store = center(&dir);
    let archived = store
        .archive(&store.create("归档", snapshot()).unwrap())
        .unwrap();
    let request = store.prepare_delete(&archived).unwrap();
    let switched = store.for_selection(|| false);
    assert_eq!(
        switched.finish_delete(request, true),
        Err(ProjectError::Stale)
    );
    assert_eq!(store.list().unwrap().counts().archived, 1);
}
