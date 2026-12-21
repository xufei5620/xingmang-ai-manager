//! Seed the near-capacity case directly. Two hundred filesystem syncs in a
//! test would measure the drive instead of checking the last-slot behavior.
use super::*;
use serde_json::json;
use std::fs;

fn database(root: &Path) -> StoryboardStore {
    StoryboardStore::new(root, AccountId::new(Realm::Xingmang, 52).unwrap(), || true)
}

fn item(id: &str, idea: &str) -> Item {
    let mut project = Project::default();
    project.settings.idea = idea.into();
    Item::new(id, project)
}

fn seed(store: &StoryboardStore) -> PathBuf {
    store.save(&item("mine", "本地")).unwrap();
    let path = store.base.join(ROOT).join(store.scope());
    for i in 0..MAX_PROJECTS - 2 {
        // Occupied but not understood: it still counts against capacity and
        // cannot be erased for a new project or a migration.
        fs::write(path.join(format!("p-opaque-{i}.json")), b"unrecognized").unwrap();
    }
    path
}

#[test]
fn preserves_every_local_file_and_counts_imports_that_do_not_fit() {
    let root = tempfile::tempdir().unwrap();
    let store = database(root.path());
    let dir = seed(&store);
    let preview = store
        .preview_import(&[
            item("new-1", "一").transfer().unwrap(),
            item("new-2", "二").transfer().unwrap(),
            item("new-3", "三").transfer().unwrap(),
        ])
        .unwrap();
    assert_eq!((preview.added, preview.skipped), (1, 2));
    assert!(!dir.join("p-new-1.json").exists());
    let report = store.commit_import(&preview).unwrap();
    assert_eq!(
        report,
        ImportReport {
            added: 1,
            skipped: 2
        }
    );
    assert_eq!(store.save(&item("extra", "超限")), Err(FULL));
    let changed = store
        .rename(&store.open("mine").unwrap(), "新名字")
        .unwrap();
    assert_eq!(changed.display_name(), "新名字");
    assert_eq!(store.list().unwrap().len(), 2);
    assert!(store.save(&item("opaque-1", "不覆盖")).is_err());
    assert_eq!(
        fs::read(dir.join("p-opaque-1.json")).unwrap(),
        b"unrecognized"
    );
}

#[test]
fn interruption_leaves_verified_copies_and_a_retry_respects_later_edits() {
    let root = tempfile::tempdir().unwrap();
    let store = database(root.path());
    let dir = seed(&store);
    let current =
        json!({"version":1,"title":"旧题","settings":{"idea":"原想法"},"shots":[]}).to_string();
    let drafts = json!({"version":1,"drafts":[
        {"id":"second","savedAt":7,"project":{"version":1,"settings":{"idea":"第二份"},"shots":[]}}
    ]})
    .to_string();
    assert_eq!(
        store.migrate_legacy(Some(&current), Some(&drafts)),
        Err(FULL)
    );
    assert!(!dir.join("index.json").exists());
    let mut copied = store.open(LEGACY_CURRENT).unwrap();
    copied.project.title = "新题".into();
    copied.project.settings.idea = "已编辑".into();
    let edited = store.save(&copied).unwrap();
    store.remove(&store.open("mine").unwrap()).unwrap();
    let restarted = database(root.path());
    let report = restarted
        .migrate_legacy(Some(&current), Some(&drafts))
        .unwrap();
    assert_eq!(
        report,
        MigrationReport {
            added: 1,
            complete: true
        }
    );
    assert_eq!(restarted.open(LEGACY_CURRENT).unwrap(), edited);
    assert_eq!(
        restarted.open("second").unwrap().project.settings.idea,
        "第二份"
    );
    assert!(dir.join("index.json").exists());
}

#[test]
fn mismatched_or_unreadable_inputs_never_receive_a_completion_marker() {
    let root = tempfile::tempdir().unwrap();
    let store = database(root.path());
    let current =
        json!({"version":1,"title":"待导入","settings":{"idea":"另一份"},"shots":[]}).to_string();
    let saved = store.save(&item(LEGACY_CURRENT, "已存在")).unwrap();
    let dir = store.base.join(ROOT).join(store.scope());
    assert!(store.migrate_legacy(Some(&current), None).is_err());
    assert_eq!(store.open(LEGACY_CURRENT).unwrap(), saved);
    let drafts = json!({"version":1,"drafts":[
        {"id":"box","savedAt":3,"project":{"version":1,"settings":{"idea":"第二份"},"shots":[]}}
    ]})
    .to_string();
    assert_eq!(
        store.migrate_legacy(Some("{"), Some(&drafts)).unwrap(),
        MigrationReport {
            added: 1,
            complete: false
        }
    );
    assert!(store.open("box").is_ok());
    assert!(!dir.join("index.json").exists());
}

#[test]
fn ignores_empty_or_unreadable_imports_and_never_allocates_an_empty_account() {
    let root = tempfile::tempdir().unwrap();
    let store = database(root.path());
    let blank = json!({"version":1,"settings":{"idea":" "},"shots":[]}).to_string();
    assert_eq!(store.migrate_legacy(Some(&blank), None).unwrap().added, 0);
    assert!(store.list().unwrap().is_empty());
    assert_eq!(
        store
            .import(&[
                TransferFile {
                    key: "../escape".into(),
                    content: "{}".into()
                },
                TransferFile {
                    key: "broken".into(),
                    content: "not json".into()
                }
            ])
            .unwrap(),
        ImportReport::default()
    );
    assert!(!root.path().join(ROOT).exists());
}

#[test]
fn enforces_scope_file_and_total_byte_limits_without_discarding_files() {
    let root = tempfile::tempdir().unwrap();
    let store = database(root.path());
    let base = disk::root(&store, true).unwrap().unwrap();
    for n in 0..MAX_SCOPES {
        fs::create_dir(base.join(format!("account-{n}"))).unwrap();
    }
    assert!(store.save(&item("a", "不能新建")).is_err());
    assert!(!base.join(store.scope()).exists());
    let root = tempfile::tempdir().unwrap();
    let store = database(root.path());
    let saved = store.save(&item("safe", "原有")).unwrap();
    let folder = root.path().join(ROOT).join(store.scope());
    let original = fs::read(folder.join("p-safe.json")).unwrap();
    let other = folder.join("p-other.json");
    let file = fs::File::create(&other).unwrap();
    file.set_len((MAX_FILE_BYTES + 1) as u64).unwrap();
    assert_eq!(store.list(), Err(LARGE));
    assert_eq!(store.remove(&saved), Err(LARGE));
    file.set_len(MAX_FILE_BYTES as u64).unwrap();
    drop(file);
    for n in 1..MAX_TOTAL_BYTES / MAX_FILE_BYTES {
        fs::File::create(folder.join(format!("p-{n}.json")))
            .unwrap()
            .set_len(MAX_FILE_BYTES as u64)
            .unwrap();
    }
    assert_eq!(store.list(), Err(LARGE));
    assert_eq!(store.save(&item("too-many", "额外")), Err(LARGE));
    assert_eq!(fs::read(folder.join("p-safe.json")).unwrap(), original);
}

#[test]
fn backup_contention_or_a_changed_source_never_replaces_an_original() {
    let root = tempfile::tempdir().unwrap();
    let store = database(root.path());
    let saved = store.save(&item("one", "保留")).unwrap();
    let path = root.path().join(ROOT).join(store.scope());
    let guard = crate::backup::Backup::lock(&path.join("previous")).unwrap();
    assert!(store.rename(&saved, "错误修改").is_err());
    assert!(store.remove(&saved).is_err());
    assert_eq!(store.open("one").unwrap(), saved);
    drop(guard);
    let next = store.rename(&saved, "正确修改").unwrap();
    assert_eq!(store.open("one").unwrap(), next);
    let raw = fs::read(path.join("previous.bak")).unwrap();
    assert!(String::from_utf8(raw).unwrap().contains("保留"));
    let file = path.join("p-one.json");
    let mut bytes = fs::read(&file).unwrap();
    bytes.push(b'\n');
    fs::write(&file, &bytes).unwrap();
    assert_eq!(store.remove(&next), Err(CHANGED));
    assert_eq!(fs::read(file).unwrap(), bytes);
}
