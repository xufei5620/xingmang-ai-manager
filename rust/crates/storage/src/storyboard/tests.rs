use super::*;
use serde_json::json;
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};

mod imports;

fn store(root: &Path) -> StoryboardStore {
    StoryboardStore::new(root, AccountId::new(Realm::Xingmang, 7).unwrap(), || true)
}

fn film(id: &str, idea: &str) -> Item {
    let mut p = Project::default();
    p.settings.idea = idea.into();
    Item::new(id, p)
}

fn transfer(id: &str, idea: &str, updated: u64) -> TransferFile {
    let mut item = film(id, idea);
    item.updated_at = updated;
    item.transfer().unwrap()
}

fn folder(root: &Path) -> PathBuf {
    root.join(ROOT).join(store(root).scope())
}

#[test]
fn an_empty_draft_does_not_occupy_a_slot_or_accept_management_actions() {
    let root = tempfile::tempdir().unwrap();
    let store = store(root.path());
    let id = store.new_id().unwrap();
    assert_eq!(id.len(), 36);
    assert_eq!(video_project_id(&id), id);
    let legacy = video_project_id(LEGACY_CURRENT);
    assert_eq!(legacy.len(), 36);
    assert_eq!(video_project_id(LEGACY_CURRENT), legacy);
    assert_ne!(video_project_id("legacy-current-imported"), legacy);
    assert!(
        id.bytes()
            .enumerate()
            .all(|(i, b)| if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit() && !b.is_ascii_uppercase()
            })
    );
    let blank = film(&id, "  ");
    assert!(blank.is_empty());
    assert!(!blank.is_saved());
    assert_eq!(blank.display_name(), "新视频");
    assert!(store.save(&blank).is_err());
    assert!(store.rename(&blank, "不可用").is_err());
    assert!(store.remove(&blank).is_err());
    assert!(store.list().unwrap().is_empty());
    assert!(!folder(root.path()).exists());
}

#[test]
fn owns_one_project_per_file_with_bounded_names_and_stale_write_protection() {
    let root = tempfile::tempdir().unwrap();
    let a = store(root.path());
    let b = store(root.path());
    let mut first = film("north", "北方");
    first.name = Some("  \n 海 \r\t 边  ".into());
    first.canvas_project_id = Some("canvas-1".into());
    let saved = a.save(&first).unwrap();
    assert_eq!(saved.display_name(), "海 边");
    assert!(saved.is_saved());
    let mut stale = b.open("north").unwrap();
    assert_eq!(stale, saved);
    let south = a.save(&film("south", "南方")).unwrap();
    let changed = a.rename(&saved, &"字".repeat(45)).unwrap();
    assert_eq!(changed.display_name(), "字".repeat(40));
    assert_eq!(changed.canvas_project_id.as_deref(), Some("canvas-1"));
    assert_eq!(a.save(&changed).unwrap().updated_at, changed.updated_at);
    stale.project.settings.idea = "过期".into();
    assert!(b.save(&stale).is_err());
    assert!(b.remove(&stale).is_err());
    assert!(b.save(&first).is_err());
    let other = StoryboardStore::new(
        root.path(),
        AccountId::new(Realm::Legacy, 7).unwrap(),
        || true,
    );
    assert!(other.list().unwrap().is_empty());
    assert!(other.save(&changed).is_err());
    assert!(other.remove(&changed).is_err());
    let unrelated = folder(root.path()).join("unrelated.mp4");
    fs::write(&unrelated, b"kept").unwrap();
    a.remove(&changed).unwrap();
    assert_eq!(fs::read(&unrelated).unwrap(), b"kept");
    assert!(a.save(&changed).is_err());
    assert_eq!(b.list().unwrap(), [south]);
}

#[test]
fn rejects_switched_accounts_and_unsafe_paths_before_writing() {
    let root = tempfile::tempdir().unwrap();
    let live = Arc::new(AtomicBool::new(true));
    let gate = live.clone();
    let owner = store(root.path()).account();
    let guarded = StoryboardStore::new(root.path(), owner, move || gate.load(Ordering::Acquire));
    for id in ["", "../escape", "a.b", "a\nb", &"x".repeat(65)] {
        assert!(guarded.save(&film(id, "海边")).is_err());
    }
    let saved = guarded.save(&film("saved", "清晨")).unwrap();
    live.store(false, Ordering::Release);
    assert!(guarded.list().is_err());
    assert!(guarded.open("saved").is_err());
    assert!(guarded.remove(&saved).is_err());
    assert!(guarded.rename(&saved, "过期").is_err());
    let file = folder(root.path()).join("p-saved.json");
    let bytes = fs::read(&file).unwrap();
    fs::hard_link(&file, root.path().join("copy")).unwrap();
    assert!(store(root.path()).remove(&saved).is_err());
    assert!(store(root.path()).open("saved").is_err());
    assert_eq!(fs::read(file).unwrap(), bytes);
}

#[test]
fn merges_conflicting_projects_without_overwriting_or_duplicating_imports() {
    let root = tempfile::tempdir().unwrap();
    let store = store(root.path());
    let mut local = film("same", "海边");
    local.name = Some("自取名".into());
    let saved = store.save(&local).unwrap();
    let incoming = [
        transfer("same", "山里", 7),
        transfer("same", "海边", 8),
        transfer("z", "夜晚", 9),
        transfer("a", "清晨", 9),
    ];
    assert_eq!(
        store.import(&incoming).unwrap(),
        ImportReport {
            added: 3,
            skipped: 0
        }
    );
    let items = store.list().unwrap();
    assert_eq!(
        items.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(),
        ["same", "a", "z", "same-imported"]
    );
    assert_eq!(items[0], saved);
    assert_eq!(items[3].display_name(), "山里（导入）");
    assert_eq!(store.import(&incoming).unwrap().added, 0);
    let mut edited = items[3].clone();
    edited.project.settings.idea = "改动导入的那份".into();
    store.save(&edited).unwrap();
    assert_eq!(store.import(&incoming).unwrap().added, 1);
    assert_eq!(
        store.open("same-imported-2").unwrap().project.settings.idea,
        "山里"
    );
    let files = store.export().unwrap();
    assert_eq!(files.len(), 5);
    assert!(
        files
            .iter()
            .all(|f| !f.content.contains("scope") && !f.content.contains("digest"))
    );
    assert_eq!(store.import(&files).unwrap().added, 0);
}

#[test]
fn legacy_slots_are_verified_one_by_one_then_marked_once() {
    let root = tempfile::tempdir().unwrap();
    let initial = store(root.path());
    let current=json!({"version":1,"title":"橘猫","settings":{"idea":"下雨天"},"shots":[
        {"id":"one","caption":"雨","prompt":"猫","clip":{"assetId":"A".repeat(43),"thumbnailUrl":format!("xingmang-asset://thumb/v2/video/{}","A".repeat(43)),"width":720,"height":1280,"durationSeconds":5}},
        {"id":"two","caption":"","prompt":"家","requestId":"req-2","unconfirmed":true,"progress":41,"stage":"processing"}
    ]}).to_string();
    let drafts=json!({"version":1,"drafts":[
        {"id":"box-1","savedAt":6,"project":{"version":1,"title":"","settings":{"idea":"海边"},"shots":[]}},
        {"id":"bad","savedAt":3,"project":{}},
        {"id":"blank","savedAt":2,"project":{"version":1,"settings":{"idea":" "},"shots":[]}}
    ]}).to_string();
    let report = initial
        .migrate_legacy(Some(&current), Some(&drafts))
        .unwrap();
    assert_eq!(report.added, 2);
    assert!(report.complete);
    let items = initial.list().unwrap();
    assert_eq!(items[0].id, LEGACY_CURRENT);
    assert_eq!(items[0].project.title, "橘猫");
    assert_eq!(items[0].project.shots.len(), 2);
    assert!(items[0].project.shots[0].clip.is_some());
    assert_eq!(items[1].updated_at, 6);
    let body = items[0].transfer().unwrap().content;
    assert!(!body.contains("progress") && !body.contains("processing"));
    assert!(body.contains("req-2"));
    initial.remove(&items[0]).unwrap();
    let reopened = store(root.path());
    assert_eq!(
        reopened
            .migrate_legacy(Some(&current), Some(&drafts))
            .unwrap()
            .added,
        0
    );
    assert_eq!(reopened.list().unwrap().len(), 1);
}

#[test]
fn runtime_progress_does_not_create_a_new_revision_but_the_request_id_survives() {
    use crate::story::{Shot, ShotStatus};
    let root = tempfile::tempdir().unwrap();
    let store = store(root.path());
    let mut draft = film("job", "海边");
    let mut shot = Shot::new("shot-1");
    shot.request_id = Some("req-1".into());
    shot.status = ShotStatus::Generating;
    draft.project.shots.push(shot);
    let original = store.save(&draft).unwrap();
    let mut showing = original.clone();
    let shot = &mut showing.project.shots[0];
    shot.progress = Some(80);
    shot.stage = Some("preview".into());
    shot.error = Some("temporary".into());
    let observed = store.save(&showing).unwrap();
    assert!(observed.observed == original.observed);
    assert_eq!(observed.updated_at, original.updated_at);
    assert_eq!(observed.project.shots[0].progress, Some(80));
    let reopened = store.open("job").unwrap();
    assert_eq!(
        reopened.project.shots[0].request_id.as_deref(),
        Some("req-1")
    );
    assert!(reopened.project.shots[0].progress.is_none());
    assert!(reopened.project.shots[0].error.is_none());
}

#[test]
fn matching_global_seconds_are_omitted_on_disk_but_preserved_in_the_live_editor() {
    let root = tempfile::tempdir().unwrap();
    let store = store(root.path());
    let mut draft = film("timing", "灯塔");
    let mut shot = crate::story::Shot::new("one");
    shot.seconds = Some(draft.project.settings.seconds_per_shot);
    draft.project.shots.push(shot);
    let saved = store.save(&draft).unwrap();
    assert_eq!(
        saved.project.shots[0].seconds,
        Some(saved.project.settings.seconds_per_shot)
    );
    assert_eq!(store.open("timing").unwrap().project.shots[0].seconds, None);
    assert_eq!(
        store.import(&[saved.transfer().unwrap()]).unwrap(),
        ImportReport::default()
    );
}

#[test]
fn imports_keep_bounded_names_and_keys_and_do_not_duplicate_a_later_fork() {
    let root = tempfile::tempdir().unwrap();
    let store = store(root.path());
    let key = "k".repeat(64);
    store.save(&film(&key, "原本")).unwrap();
    let mut incoming = film(&key, "不同内容");
    incoming.name = Some("名".repeat(40));
    let file = incoming.transfer().unwrap();
    store.import(std::slice::from_ref(&file)).unwrap();
    let first = store.open(&format!("{}-imported", &key[..55])).unwrap();
    assert_eq!(first.display_name(), format!("{}（导入）", "名".repeat(36)));
    let mut edit = first.clone();
    edit.project.settings.idea = "再修改".into();
    let edited = store.save(&edit).unwrap();
    store.import(std::slice::from_ref(&file)).unwrap();
    store.remove(&edited).unwrap();
    assert_eq!(store.import(&[file]).unwrap(), ImportReport::default());
    assert_eq!(store.list().unwrap().len(), 2);
    assert_eq!(clean_name(" \u{feff}\t \n "), None);
    assert_eq!(clean_name(&"🐈".repeat(21)), Some("🐈".repeat(20)));
}

#[test]
fn legacy_draft_parsing_bounds_work_and_keeps_repaired_keys_stable() {
    let mut drafts = vec![json!(null), json!({"id":"ignore","savedAt":-1})];
    for n in 0..24 {
        drafts.push(json!({"id":if n==0{"../bad"}else{"duplicate"},"savedAt":n,
            "project":{"version":1,"settings":{"idea":format!("想法-{n}")},"shots":[]}}));
    }
    let source = json!({"version":1,"drafts":drafts}).to_string();
    let (first, readable) = transfer::legacy_items(None, Some(&source)).unwrap();
    let (again, _) = transfer::legacy_items(None, Some(&source)).unwrap();
    assert!(readable);
    assert_eq!(first, again);
    assert_eq!(first.len(), 20);
    let keys: std::collections::HashSet<_> = first.iter().map(|i| i.id.as_str()).collect();
    assert_eq!(keys.len(), 20);
    assert!(keys.into_iter().all(valid_key));
}
