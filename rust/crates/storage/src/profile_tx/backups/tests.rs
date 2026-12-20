use super::*;

fn isolated(kind: Profile) -> (tempfile::TempDir, ConfigStore) {
    let root = tempfile::tempdir().unwrap();
    let store = ConfigStore::new(root.path().to_owned(), kind);
    (root, store)
}

fn save(store: &ConfigStore, main: &str, auth: Option<&str>) {
    store
        .commit(&store.snapshot().unwrap(), main, auth)
        .unwrap();
}

fn manual_path(store: &ConfigStore, summary: BackupSummary) -> PathBuf {
    store
        .folder()
        .join(HISTORY)
        .join(summary.id.key.name().unwrap())
}

#[test]
fn read_only_discovery_never_creates_or_recovers_a_profile() {
    let (root, store) = isolated(Profile::Codex);
    assert!(store.list_backups().unwrap().is_empty());
    assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);
    assert!(store.create_backup_if(|| false).is_err());
    assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);
    save(&store, "current", Some("test-auth"));
    let manual = store.create_backup().unwrap();
    let pending = store.folder().join(HISTORY).join(".profile.pending");
    fs::write(&pending, b"unresolved").unwrap();
    assert!(store.list_backups().is_err());
    assert!(store.inspect_backup(manual.id).is_err());
    assert!(store.prepare_backup_restore(manual.id).is_err());
    assert!(store.create_backup().is_err());
    assert_eq!(fs::read(pending).unwrap(), b"unresolved");
    assert_eq!(
        fs::read(store.folder().join("config.toml")).unwrap(),
        b"current"
    );
}

#[test]
fn manual_snapshots_outlive_saves_and_restore_source_and_absence() {
    for kind in [Profile::Claude, Profile::Codex, Profile::Grok] {
        let (root, store) = isolated(kind);
        let empty = store.create_backup().unwrap();
        assert!(empty.valid && !empty.can_restore);
        assert_eq!(empty.existing_file_count, 0);
        assert!(store.prepare_backup_restore(empty.id).is_err());
        let auth = (kind == Profile::Codex).then_some("");
        let main = "\u{feff}synthetic-preview-only\r\n";
        let before = store.snapshot().unwrap();
        store
            .commit_source_if(&before, Some(main), auth, true, || true)
            .unwrap();
        let first = store.create_backup().unwrap();
        let second = store.create_backup().unwrap();
        assert_ne!(first.id, second.id);
        assert!(!first.can_restore);
        store
            .commit_source_if(
                &store.snapshot().unwrap(),
                Some("edited"),
                auth,
                false,
                || true,
            )
            .unwrap();
        save(
            &store,
            "latest",
            (kind == Profile::Codex).then_some("changed"),
        );
        let reopened = ConfigStore::new(root.path().to_owned(), kind);
        let list = reopened.list_backups().unwrap();
        assert_eq!(list.len(), 4);
        assert!(list.iter().all(|row| row.valid));
        let plan = reopened.prepare_backup_restore(first.id).unwrap();
        assert!(plan.preview().summary.can_restore);
        assert!(
            plan.preview()
                .changes
                .iter()
                .any(|c| c.action == BackupAction::Replace)
        );
        plan.apply().unwrap();
        let actual = reopened.snapshot().unwrap();
        assert_eq!(actual.main(), Some(main));
        assert_eq!(actual.auth(), auth);
        assert_eq!(actual.saved_source(), Some((None, None)));
        assert_eq!(actual.text(OLD_MAIN), Some("latest"));
        let previous = reopened
            .list_backups()
            .unwrap()
            .into_iter()
            .find(|r| r.reason == BackupReason::Previous)
            .unwrap();
        reopened
            .prepare_backup_restore(previous.id)
            .unwrap()
            .apply()
            .unwrap();
        assert_eq!(reopened.snapshot().unwrap().main(), Some("latest"));
        let plan = reopened.prepare_backup_restore(empty.id).unwrap();
        assert!(
            plan.preview()
                .changes
                .iter()
                .any(|c| c.action == BackupAction::Remove)
        );
        plan.apply().unwrap();
        assert!(reopened.snapshot().unwrap().main().is_none());
        assert!(reopened.snapshot().unwrap().auth().is_none());
        assert_eq!(reopened.list_backups().unwrap().len(), 4);
    }
}

#[test]
fn summaries_and_errors_do_not_echo_contents_names_or_paths() {
    let (root, store) = isolated(Profile::Codex);
    save(
        &store,
        "test-user@example.invalid",
        Some("sk-fixture-secret"),
    );
    let manual = store.create_backup().unwrap();
    save(&store, "updated", Some("two"));
    let preview = store.inspect_backup(manual.id).unwrap();
    let path = manual_path(&store, manual);
    let mut bytes = fs::read(&path).unwrap();
    bytes[0] ^= 1;
    fs::write(&path, bytes).unwrap();
    let rows = store.list_backups().unwrap();
    assert!(
        rows.iter()
            .any(|r| !r.valid && !r.can_restore && r.error.is_some())
    );
    let error = store.inspect_backup(manual.id).unwrap_err();
    assert!(store.prepare_backup_restore(manual.id).is_err());
    let shown = format!("{manual:?}{preview:?}{rows:?}{error}");
    for private in [
        "sk-fixture-secret",
        "test-user@",
        "config.toml",
        "auth.json",
        root.path().to_str().unwrap(),
    ] {
        assert!(!shown.contains(private));
    }
}

#[test]
fn prepared_restore_refuses_replaced_targets_or_archive_even_with_identical_bytes() {
    let (_root, store) = isolated(Profile::Codex);
    save(&store, "one", Some("auth-one"));
    let manual = store.create_backup().unwrap();
    save(&store, "two", Some("auth-two"));
    for path in [
        store.folder().join("auth.json"),
        manual_path(&store, manual),
    ] {
        let plan = store.prepare_backup_restore(manual.id).unwrap();
        let fresh = stage(&path, &fs::read(&path).unwrap()).unwrap();
        install(fresh, &path, true).unwrap();
        assert!(plan.apply().is_err());
        let after = store.snapshot().unwrap();
        assert_eq!(after.main(), Some("two"));
        assert_eq!(after.auth(), Some("auth-two"));
    }
}

#[test]
fn another_store_or_an_older_previous_id_cannot_select_a_different_backup() {
    let (_root, store) = isolated(Profile::Claude);
    let (_other_root, other) = isolated(Profile::Claude);
    for target in [&store, &other] {
        save(target, "one", None);
        save(target, "two", None);
    }
    let previous = store.list_backups().unwrap()[0];
    let plan = store.prepare_backup_restore(previous.id).unwrap();
    assert!(plan.belongs_to(&store));
    assert!(!plan.belongs_to(&other));
    assert!(other.prepare_backup_restore(previous.id).is_err());
    save(&store, "three", None);
    assert!(store.prepare_backup_restore(previous.id).is_err());
    let manual = store.create_backup().unwrap();
    let from = manual_path(&store, manual);
    fs::copy(&from, manual_path(&other, manual)).unwrap();
    assert!(other.inspect_backup(manual.id).is_err());
    assert!(other.list_backups().unwrap().iter().any(|row| !row.valid));
}

#[test]
fn declining_during_restore_reverts_both_generations_and_keeps_the_manual_copy() {
    let (_root, store) = isolated(Profile::Codex);
    save(&store, "one", Some("first"));
    let manual = store.create_backup().unwrap();
    save(&store, "two", Some("second"));
    save(&store, "three", Some("third"));
    let plan = store.prepare_backup_restore(manual.id).unwrap();
    let main = store.folder().join("config.toml");
    assert!(
        plan.apply_if(|| fs::read(&main).unwrap() != b"one")
            .is_err()
    );
    let state = store.snapshot().unwrap();
    assert_eq!(state.main(), Some("three"));
    assert_eq!(state.auth(), Some("third"));
    assert_eq!(state.text(OLD_MAIN), Some("two"));
    assert_eq!(state.text(OLD_AUTH), Some("second"));
    assert!(store.inspect_backup(manual.id).unwrap().summary.valid);
}

#[test]
fn manual_backup_rejects_unsupported_destinations_and_hard_links() {
    for kind in [
        Profile::ClaudeDesktop,
        Profile::Antigravity,
        Profile::WorkBuddy,
        Profile::WorkBuddyInternational,
    ] {
        let (root, store) = isolated(kind);
        assert!(store.create_backup().is_err());
        assert!(store.list_backups().is_err());
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);
    }
    let (root, store) = isolated(Profile::Grok);
    let manual = store.create_backup().unwrap();
    fs::hard_link(manual_path(&store, manual), root.path().join("unrelated")).unwrap();
    assert!(!store.list_backups().unwrap()[0].valid);
    assert!(store.prepare_backup_restore(manual.id).is_err());
}

#[test]
fn valid_backups_stay_visible_but_blocked_when_live_data_is_unreadable_or_read_only() {
    let (_root, store) = isolated(Profile::Claude);
    save(&store, "first", None);
    let manual = store.create_backup().unwrap();
    save(&store, "second", None);
    let main = store.folder().join("settings.json");
    let original = fs::metadata(&main).unwrap().permissions();
    let mut readonly = original.clone();
    readonly.set_readonly(true);
    fs::set_permissions(&main, readonly).unwrap();
    let rows = store.list_backups().unwrap();
    assert_eq!(rows.len(), 2);
    assert!(
        rows.iter()
            .all(|row| row.valid && !row.can_restore && row.restore_blocked == Some(PERMISSION))
    );
    assert!(store.prepare_backup_restore(manual.id).is_err());
    fs::set_permissions(&main, original).unwrap();
    fs::write(&main, [0xff]).unwrap();
    let rows = store.list_backups().unwrap();
    assert!(
        rows.iter()
            .all(|row| row.valid && !row.can_restore && row.restore_blocked.is_some())
    );
    for row in rows {
        let blocked = store.inspect_backup(row.id).unwrap();
        assert_eq!(blocked.summary, row);
        assert!(blocked.changes.is_empty());
    }
    assert_eq!(fs::read(&main).unwrap(), [0xff]);
    fs::write(&main, b"second").unwrap();
    fs::write(store.folder().join(HISTORY).join("manifest"), b"broken").unwrap();
    let rows = store.list_backups().unwrap();
    assert!(
        rows.iter()
            .any(|row| row.reason == BackupReason::Previous && !row.valid)
    );
    assert!(
        rows.iter()
            .any(|row| row.id == manual.id && row.valid && !row.can_restore)
    );
    assert!(store.prepare_backup_restore(manual.id).is_err());
}

#[test]
fn creation_checks_the_live_generation_again_after_staging_and_never_takes_a_second_lock() {
    let (_root, store) = isolated(Profile::Claude);
    save(&store, "first", None);
    let main = store.folder().join("settings.json");
    let calls = std::cell::Cell::new(0);
    let result = store.create_backup_if(|| {
        let count = calls.get();
        calls.set(count + 1);
        if count == 1 {
            fs::write(&main, b"concurrent edit").unwrap();
        }
        true
    });
    assert_eq!(result, Err(CONFLICT));
    assert_eq!(store.list_backups().unwrap().len(), 1);
    assert_eq!(store.snapshot().unwrap().main(), Some("concurrent edit"));
    let view = View::open(&store, false).unwrap().unwrap();
    assert_eq!(store.create_backup(), Err(BUSY));
    assert_eq!(store.list_backups(), Err(BUSY));
    view.check().unwrap();
}

#[test]
fn a_cancelled_scan_discloses_no_partial_result_and_releases_its_lock() {
    let (_root, store) = isolated(Profile::Grok);
    for _ in 0..3 {
        store.create_backup().unwrap();
    }
    let count = std::cell::Cell::new(0);
    let result = store.list_backups_if(|| {
        count.set(count.get() + 1);
        count.get() < 3
    });
    assert_eq!(result, Err(CONFLICT));
    assert_eq!(store.list_backups().unwrap().len(), 3);
}

#[test]
fn a_changed_manual_copy_during_pre_restore_reverts_the_recovery_set() {
    let (_root, store) = isolated(Profile::Codex);
    save(&store, "one", Some("first"));
    let manual = store.create_backup().unwrap();
    save(&store, "two", Some("second"));
    let archived = manual_path(&store, manual);
    let previous = store.folder().join(HISTORY).join("config.toml");
    let plan = store.prepare_backup_restore(manual.id).unwrap();
    let applied = plan.apply_if(|| {
        if fs::read(&previous).unwrap() == b"two" {
            fs::write(&archived, b"changed externally").unwrap();
        }
        true
    });
    assert!(applied.is_err());
    let state = store.snapshot().unwrap();
    assert_eq!(state.main(), Some("two"));
    assert_eq!(state.auth(), Some("second"));
    assert_eq!(state.text(OLD_MAIN), Some("one"));
    assert_eq!(state.text(OLD_AUTH), Some("first"));
    assert_eq!(fs::read(archived).unwrap(), b"changed externally");
}

#[test]
fn another_editor_writing_the_second_destination_wins_over_the_restore() {
    let (_root, store) = isolated(Profile::Codex);
    save(&store, "first", Some("archive"));
    let manual = store.create_backup().unwrap();
    save(&store, "second", Some("live"));
    let plan = store.prepare_backup_restore(manual.id).unwrap();
    let main = store.folder().join("config.toml");
    let auth = store.folder().join("auth.json");
    let result = plan.apply_if(|| {
        if fs::read(&main).unwrap() == b"first" {
            fs::write(&auth, b"other editor").unwrap();
        }
        true
    });
    assert_eq!(result, Err(CONFLICT));
    let state = store.snapshot().unwrap();
    assert_eq!(state.main(), Some("second"));
    assert_eq!(state.auth(), Some("other editor"));
    assert_eq!(state.text(OLD_MAIN), Some("first"));
    assert_eq!(state.text(OLD_AUTH), Some("archive"));
}

#[test]
fn a_valid_checksum_cannot_authorize_extra_files_bad_source_records_or_non_utf8() {
    let (_root, store) = isolated(Profile::Claude);
    let manual = store.create_backup().unwrap();
    let view = View::open(&store, false).unwrap().unwrap();
    let path = manual_path(&store, manual);
    let key = manual.id.key;
    let id = view.read_archive(key).unwrap().unwrap().id;
    for (slot, data) in [
        (OLD_MAIN, &[0xff][..]),
        (OLD_AUTH, &b"unexpected"[..]),
        (OLD_METADATA, &b"unmatched source"[..]),
        (OLD_OWNER, &b"broken marker"[..]),
    ] {
        let mut files = [None; SLOTS];
        files[slot] = Some(data);
        let data = view.encode(key, files).unwrap();
        assert!(view.decode(key, &Version { id, data }).is_err());
    }
    drop(view);
    let file = fs::OpenOptions::new().write(true).open(path).unwrap();
    file.set_len((LIMIT * SLOTS + 1024) as u64).unwrap();
    assert!(!store.list_backups().unwrap()[0].valid);
}

#[test]
fn no_retention_pass_overwrites_or_removes_a_copy_at_capacity() {
    let (_root, store) = isolated(Profile::Grok);
    let manual = store.create_backup().unwrap();
    let root = store.folder().join(HISTORY);
    let original = fs::read(manual_path(&store, manual)).unwrap();
    for sequence in 1..MAX_MANUAL as u16 {
        let key = Key::Manual {
            millis: 1,
            sequence,
        };
        fs::write(root.join(key.name().unwrap()), b"broken fixture").unwrap();
    }
    assert_eq!(store.create_backup(), Err(FULL));
    assert_eq!(manual_keys(&root).unwrap().len(), MAX_MANUAL);
    assert_eq!(fs::read(manual_path(&store, manual)).unwrap(), original);
}
