use super::*;
use crate::story::ShotStatus;

fn package(entries: serde_json::Value) -> serde_json::Value {
    json!({
        "format":"xingmang-data-transfer","version":1,
        "settings":{"ignored":true},"conversations":[],
        "works":{"folder":"../outside"},"videoProjects":entries,
    })
}

#[test]
fn preview_writes_nothing_and_commits_only_the_selected_snapshot() {
    let temp = tempfile::tempdir().unwrap();
    let db = store(temp.path());
    let mut input = [transfer("key", "预览时的内容", 42)];
    let preview = db.preview_import(&input).unwrap();
    assert!(!temp.path().join(ROOT).exists());
    assert_eq!(preview.added, 1);
    assert!(!preview.is_legacy());
    assert!(!format!("{preview:?}").contains("预览时"));
    assert!(!format!("{:?}", preview.rows).contains("预览时"));
    input[0] = transfer("other", "选择已改变", 43);
    let report = db.clone().commit_import(&preview).unwrap();
    assert_eq!(report.added, 1);
    assert_eq!(
        db.open("key").unwrap().project.settings.idea,
        "预览时的内容"
    );
    assert!(db.open(&input[0].key).is_err());
    assert!(db.commit_import(&preview).is_err());
    let empty = tempfile::tempdir().unwrap();
    let path = folder(empty.path());
    // Match the private root and account directories created on first save.
    // A recursive mkdir inherits the host umask, often producing 0755 on Unix.
    crate::profile_tx::directory(&empty.path().join(ROOT), true).unwrap();
    crate::profile_tx::directory(&path, true).unwrap();
    let db = store(empty.path());
    db.preview_import(&input).unwrap();
    assert_eq!(fs::read_dir(&path).unwrap().count(), 0);
    let preview = db.preview_import(&[]).unwrap();
    assert_eq!(db.commit_import(&preview).unwrap(), ImportReport::default());
    assert_eq!(fs::read_dir(path).unwrap().count(), 0);
}

#[cfg(unix)]
#[test]
fn preview_rejects_a_shared_account_directory_without_creating_a_lock() {
    use std::os::unix::fs::PermissionsExt;
    let empty = tempfile::tempdir().unwrap();
    let path = folder(empty.path());
    crate::profile_tx::directory(&empty.path().join(ROOT), true).unwrap();
    crate::profile_tx::directory(&path, true).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o750)).unwrap();
    let db = store(empty.path());
    assert!(db.preview_import(&[transfer("key", "预览", 1)]).is_err());
    assert_eq!(fs::read_dir(path).unwrap().count(), 0);
}

#[test]
fn preview_counts_conflicts_duplicates_and_invalid_projects_separately() {
    let temp = tempfile::tempdir().unwrap();
    let db = store(temp.path());
    let saved = db.save(&film("a", "本地")).unwrap();
    let incoming = [
        transfer("a", "本地", 2),
        transfer("a", "另一台电脑", 3),
        transfer("b", "新片", 4),
        TransferFile {
            key: "c".into(),
            content: "{".into(),
        },
    ];
    let preview = db.preview_import(&incoming).unwrap();
    assert_eq!(
        (
            preview.added,
            preview.forked,
            preview.duplicates,
            preview.invalid,
            preview.skipped
        ),
        (2, 1, 1, 1, 0)
    );
    assert_eq!(preview.rows.len(), 4);
    assert_eq!(preview.rows.iter().filter(|r| r.conflict).count(), 1);
    assert_eq!(preview.rows[1].name, "另一台电脑（导入）");
    assert_eq!(db.list().unwrap(), std::slice::from_ref(&saved));
    let report = db.commit_import(&preview).unwrap();
    assert_eq!(report.added, 2);
    assert_eq!(db.open("a").unwrap(), saved);
    assert_eq!(
        db.open("a-imported").unwrap().project.settings.idea,
        "另一台电脑"
    );
    let second = db.preview_import(&incoming).unwrap();
    assert_eq!((second.added, second.duplicates, second.invalid), (0, 3, 1));
}

#[test]
fn rejects_any_library_revision_and_account_or_session_change_before_writing() {
    let temp = tempfile::tempdir().unwrap();
    let live = Arc::new(AtomicBool::new(true));
    let guard = live.clone();
    let db = StoryboardStore::new(temp.path(), store(temp.path()).account(), move || {
        guard.load(Ordering::Acquire)
    });
    let files = [transfer("first", "一", 1), transfer("second", "二", 2)];
    let preview = db.preview_import(&files).unwrap();
    let same_account = store(temp.path());
    assert!(same_account.commit_import(&preview).is_err());
    let other = StoryboardStore::new(
        temp.path(),
        AccountId::new(Realm::Legacy, 7).unwrap(),
        || true,
    );
    assert!(other.commit_import(&preview).is_err());
    assert!(!temp.path().join(ROOT).exists());
    let prior = same_account.save(&film("local", "原项目")).unwrap();
    assert!(db.commit_import(&preview).is_err());
    let preview = db.preview_import(&files).unwrap();
    let changed = same_account.rename(&prior, "新名字").unwrap();
    assert!(db.commit_import(&preview).is_err());
    let preview = db.preview_import(&files).unwrap();
    same_account.remove(&changed).unwrap();
    assert!(db.commit_import(&preview).is_err());
    let broken = folder(temp.path()).join("p-broken.json");
    fs::write(&broken, b"aaaa").unwrap();
    let preview = db.preview_import(&files).unwrap();
    fs::write(&broken, b"bbbb").unwrap();
    assert!(db.commit_import(&preview).is_err());
    let preview = db.preview_import(&files).unwrap();
    fs::write(folder(temp.path()).join("index.json"), b"{}").unwrap();
    assert!(db.commit_import(&preview).is_err());
    let preview = db.preview_import(&files).unwrap();
    live.store(false, Ordering::Release);
    assert!(db.commit_import(&preview).is_err());
    assert!(db.preview_import(&files).is_err());
    assert!(same_account.list().unwrap().is_empty());
    assert_eq!(fs::read(broken).unwrap(), b"bbbb");
}

#[test]
fn retry_after_losing_the_session_between_publications_never_replaces_a_saved_copy() {
    let temp = tempfile::tempdir().unwrap();
    let db = store(temp.path());
    let first = folder(temp.path()).join("p-first.json");
    let guarded = StoryboardStore::new(temp.path(), db.account(), move || !first.exists());
    let files = [transfer("first", "一", 1), transfer("second", "二", 2)];
    let preview = guarded.preview_import(&files).unwrap();
    assert!(guarded.commit_import(&preview).is_err());
    let saved = db.open("first").unwrap();
    assert!(db.open("second").is_err());
    let retry = db.preview_import(&files).unwrap();
    assert_eq!((retry.added, retry.duplicates), (1, 1));
    db.commit_import(&retry).unwrap();
    assert_eq!(db.open("first").unwrap(), saved);
    assert_eq!(db.open("second").unwrap().project.settings.idea, "二");
}

#[cfg(any(windows, target_os = "macos"))]
#[test]
fn case_aliases_fork_before_confirming_a_batch_on_case_insensitive_volumes() {
    let temp = tempfile::tempdir().unwrap();
    let db = store(temp.path());
    let files = [transfer("film", "一", 1), transfer("Film", "二", 2)];
    let preview = db.preview_import(&files).unwrap();
    assert_eq!((preview.added, preview.forked), (2, 1));
    db.commit_import(&preview).unwrap();
    assert_eq!(db.open("film").unwrap().project.settings.idea, "一");
    assert_eq!(
        db.open("Film-imported").unwrap().project.settings.idea,
        "二"
    );
    assert_eq!(db.preview_import(&files).unwrap().duplicates, 2);
}

#[test]
fn accepts_bom_package_single_file_or_array_and_ignores_unrelated_sections() {
    let temp = tempfile::tempdir().unwrap();
    let db = store(temp.path());
    let file = transfer("k", "选中的电影", 1);
    let single = serde_json::to_vec(&file).unwrap();
    assert_eq!(db.preview_document(&single).unwrap().added, 1);
    let array = serde_json::to_vec(std::slice::from_ref(&file)).unwrap();
    assert_eq!(db.preview_document(&array).unwrap().added, 1);
    let mut json = b"\xef\xbb\xbf  ".to_vec();
    let entries = json!([file, {"key":"corrupt","content":"{}"}]);
    json.extend_from_slice(package(entries).to_string().as_bytes());
    let preview = db.preview_document(&json).unwrap();
    assert_eq!((preview.added, preview.invalid), (1, 1));
    assert!(!temp.path().join(ROOT).exists());
    db.commit_import(&preview).unwrap();
    assert_eq!(db.list().unwrap().len(), 1);
    assert_eq!(db.open("k").unwrap().display_name(), "选中的电影");
    assert!(!temp.path().join("outside").exists());
}

#[test]
fn rejects_an_invalid_container_before_accepting_any_video() {
    let temp = tempfile::tempdir().unwrap();
    let db = store(temp.path());
    let file = transfer("k", "电影", 1);
    for bad in [
        json!(null),
        json!({}),
        json!({"version":1,"settings":{}}),
        json!({"version":1,"settings":{},"shots":[],"format":null}),
        json!({"version":1,"settings":{},"shots":[],"drafts":[]}),
        json!({"version":1,"settings":{},"conversations":[],"videoProjects":[file]}),
        json!({"format":"wrong","version":1,"settings":{},"conversations":[],"videoProjects":[file]}),
        json!({"format":"xingmang-data-transfer","version":2,"settings":{},"conversations":[],"videoProjects":[file]}),
        package(json!(null)),
        package(json!([file, file])),
        package(json!([file,{"key":"../bad","content":"{}"}])),
        package(json!([file,{"key":"b","content":3}])),
        package(json!([file, ["bad"]])),
        json!([file,{"key":"b","content":"x".repeat(MAX_FILE_BYTES+1)}]),
        json!(
            (0..=MAX_PROJECTS)
                .map(|i| json!({"key":i.to_string(),"content":"{}"}))
                .collect::<Vec<_>>()
        ),
    ] {
        assert!(db.preview_document(bad.to_string().as_bytes()).is_err());
    }
    assert!(db.preview_document(&[0xff, 0xfe]).is_err());
    assert!(
        db.preview_document(&vec![0u8; MAX_TOTAL_BYTES + 1])
            .is_err()
    );
    assert!(!temp.path().join(ROOT).exists());
}

#[test]
fn manual_legacy_import_is_independent_of_automatic_migration_and_other_selected_files() {
    let temp = tempfile::tempdir().unwrap();
    let db = store(temp.path());
    let original = json!({"version":1,"settings":{"idea":"之前迁入"},"shots":[]}).to_string();
    db.migrate_legacy(Some(&original), None).unwrap();
    let marker = folder(temp.path()).join("index.json");
    let bytes = fs::read(&marker).unwrap();
    let now = json!({"version":1,"settings":{"idea":"现在选中"},"shots":[]});
    let preview = db.preview_document(now.to_string().as_bytes()).unwrap();
    assert!(preview.is_legacy());
    assert_eq!((preview.added, preview.forked), (1, 1));
    db.commit_import(&preview).unwrap();
    let drafts = json!({"version":1,"drafts":[
        {"id":"box","savedAt":7,"project":{"version":1,"settings":{"idea":"另一份草稿"},"shots":[]}},
        {"id":"bad","savedAt":3,"project":{}}
    ]}).to_string();
    let preview = db.preview_document(drafts.as_bytes()).unwrap();
    assert!(preview.is_legacy());
    assert_eq!((preview.added, preview.invalid), (1, 1));
    db.commit_import(&preview).unwrap();
    assert_eq!(db.open("box").unwrap().updated_at, 7);
    let preview = db
        .preview_legacy(Some(&now.to_string()), Some(&drafts))
        .unwrap();
    assert_eq!(
        (preview.added, preview.duplicates, preview.invalid),
        (0, 2, 1)
    );
    assert_eq!(fs::read(marker).unwrap(), bytes);
    assert_eq!(db.list().unwrap().len(), 3);
}

#[test]
fn external_files_never_resume_pending_requests_and_keep_completed_assets() {
    let temp = tempfile::tempdir().unwrap();
    let db = store(temp.path());
    let asset = "A".repeat(43);
    let project = json!({"version":1,"settings":{"idea":"导入片段"},"shots":[
        {"id":"one","requestId":"external-1","unrecorded":true,"progress":88,"stage":"waiting",
            "clip":{"assetId":asset,"thumbnailUrl":format!("xingmang-asset://thumb/v2/video/{asset}"),"durationSeconds":5}},
        {"id":"two","requestId":"external-2","unconfirmed":true,"error":"temporary"}
    ]});
    let file = TransferFile {
        key: "remote".into(),
        content: json!({"version":1,"project":project}).to_string(),
    };
    let wrapper = serde_json::to_vec(&file).unwrap();
    for source in [wrapper, project.to_string().into_bytes()] {
        let preview = db.preview_document(&source).unwrap();
        assert_eq!(preview.detached, 2);
        assert_eq!(db.commit_import(&preview).unwrap().added, 1);
        let again = db.preview_document(&source).unwrap();
        assert_eq!((again.added, again.duplicates, again.detached), (0, 1, 0));
    }
    assert!(!folder(temp.path()).join("index.json").exists());
    for item in db.list().unwrap() {
        let shots = &item.project.shots;
        assert_eq!(shots[0].status, ShotStatus::Done);
        assert_eq!(shots[0].clip.as_ref().unwrap().asset_id, asset);
        assert_eq!(shots[1].status, ShotStatus::Idle);
        assert!(shots.iter().all(|shot| shot.request_id.is_none()
            && !shot.unrecorded
            && !shot.unconfirmed
            && shot.progress.is_none()
            && shot.stage.is_none()
            && shot.error.is_none()));
        assert!(!item.transfer().unwrap().content.contains("external-"));
    }
}
