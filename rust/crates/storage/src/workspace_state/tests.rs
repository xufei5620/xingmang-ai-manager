use super::*;
use std::fs;
use std::sync::{Arc, Barrier};

fn chat(realm: Realm, id: u64) -> Slot {
    Slot::Conversation(AccountId::new(realm, id).unwrap())
}

#[test]
fn announcements_are_small_login_scoped_records_with_independent_writes() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let x = AccountId::new(Realm::Xingmang, 7).unwrap();
    let active = Slot::Announcements(x);
    let legacy = Slot::Announcements(AccountId::new(Realm::Legacy, 7).unwrap());
    let other = Slot::Announcements(AccountId::new(Realm::Xingmang, 8).unwrap());
    let max = vec![0x26; 64 * 1024];
    replace(root, active, &max, None).unwrap();
    for different in [
        legacy,
        other,
        Slot::Conversation(x),
        Slot::KeyReplacement(x),
    ] {
        assert!(load(root, different).unwrap().is_none());
    }
    assert!(replace(root, active, b"old", None).is_err());
    assert!(replace(root, active, &vec![0; max.len() + 1], Some(&max)).is_err());
    assert_eq!(load(root, active).unwrap(), Some(max.clone()));
    replace(root, active, b"read", Some(&max)).unwrap();
    assert_eq!(load(root, active).unwrap().as_deref(), Some(&b"read"[..]));
}

fn conversation() -> Slot {
    chat(Realm::Xingmang, 7)
}

fn folder(base: &Path, slot: Slot) -> PathBuf {
    base.join(ROOT).join(slot.name())
}

#[test]
fn reads_do_not_create_directories_locks_or_state_and_never_make_ancestors() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().join("工作台");
    for slot in [
        Slot::Appearance,
        Slot::Detection,
        Slot::Tutorial,
        Slot::Network,
        conversation(),
    ] {
        assert_eq!(load(&base, slot), Ok(None));
        assert_eq!(read_previous(&base, slot), Ok(None));
        assert_eq!(
            replace(&base, slot, b"next", Some(b"missing")),
            Err(CHANGED)
        );
    }
    assert!(!base.exists());
    let nested = base.join("nested");
    assert_eq!(load(&nested, Slot::Detection), Ok(None));
    assert!(replace(&nested, Slot::Detection, b"first", None).is_err());
    assert!(!base.exists());
    assert!(load(Path::new("relative"), Slot::Appearance).is_err());
    replace(&base, Slot::Appearance, b"first", None).unwrap();
    assert_eq!(load(&base, Slot::Detection), Ok(None));
    assert!(!folder(&base, Slot::Detection).exists());
    assert_eq!(read_previous(&base, Slot::Appearance), Ok(None));
}

#[test]
fn new_is_create_only_and_retries_and_stale_writes_never_rotate_the_previous_state() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path();
    let slot = conversation();
    replace(base, slot, b"one", None).unwrap();
    assert_eq!(read_previous(base, slot), Ok(None));
    assert_eq!(replace(base, slot, b"two", None), Err(CHANGED));
    replace(base, slot, b"two", Some(b"one")).unwrap();
    replace(base, slot, b"two", Some(b"two")).unwrap();
    assert_eq!(replace(base, slot, b"late", Some(b"one")), Err(CHANGED));
    assert_eq!(load(base, slot).unwrap().unwrap(), b"two");
    assert_eq!(read_previous(base, slot).unwrap().unwrap(), b"one");
    replace(base, slot, b"three", Some(b"two")).unwrap();
    assert_eq!(read_previous(base, slot).unwrap().unwrap(), b"two");
    assert_eq!(load(base, slot).unwrap().unwrap(), b"three");
}

#[test]
fn opaque_payloads_have_independent_inclusive_limits() {
    let dir = tempfile::tempdir().unwrap();
    for (slot, limit) in [
        (Slot::Appearance, 4096),
        (Slot::Detection, 512 * 1024),
        (Slot::Tutorial, 16 * 1024),
        (Slot::Network, 128),
        (conversation(), 32 * 1024 * 1024),
    ] {
        let bytes = vec![0xff; limit + 1];
        assert_eq!(replace(dir.path(), slot, &bytes, None), Err(TOO_LARGE));
        assert!(!folder(dir.path(), slot).exists());
        replace(dir.path(), slot, &bytes[..limit], None).unwrap();
        assert_eq!(load(dir.path(), slot).unwrap().unwrap().len(), limit);
        assert_eq!(
            replace(dir.path(), slot, b"new", Some(&bytes)),
            Err(TOO_LARGE)
        );
        let main = folder(dir.path(), slot).join(MAIN);
        fs::OpenOptions::new()
            .write(true)
            .open(&main)
            .unwrap()
            .set_len(fs::metadata(&main).unwrap().len() + 1)
            .unwrap();
        assert_eq!(load(dir.path(), slot), Err(TOO_LARGE));
    }
}

#[test]
fn equal_account_ids_in_distinct_realms_never_share_current_or_backup_bytes() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path();
    let slots = [
        conversation(),
        chat(Realm::Legacy, 7),
        chat(Realm::Xingmang, 8),
    ];
    for (i, slot) in slots.into_iter().enumerate() {
        let first = [i as u8];
        replace(base, slot, &first, None).unwrap();
        replace(base, slot, &[10 + i as u8], Some(&first)).unwrap();
    }
    assert_eq!(
        replace(base, slots[1], b"old session", Some(&[10])),
        Err(CHANGED)
    );
    for (i, slot) in slots.into_iter().enumerate() {
        assert_eq!(load(base, slot).unwrap().unwrap(), [10 + i as u8]);
        assert_eq!(read_previous(base, slot).unwrap().unwrap(), [i as u8]);
    }
    for file in [MAIN, PREVIOUS] {
        fs::copy(
            folder(base, slots[0]).join(file),
            folder(base, slots[1]).join(file),
        )
        .unwrap();
    }
    assert_eq!(load(base, slots[1]), Err(INVALID));
    assert_eq!(read_previous(base, slots[1]), Err(INVALID));
    assert_eq!(replace(base, slots[1], b"new", None), Err(INVALID));
    assert_eq!(load(base, slots[0]).unwrap().unwrap(), [10]);
}

#[test]
fn an_unreadable_current_does_not_hide_the_last_recoverable_conversation() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path();
    let slot = conversation();
    replace(base, slot, b"recoverable", None).unwrap();
    replace(base, slot, b"recent", Some(b"recoverable")).unwrap();
    let path = folder(base, slot).join(MAIN);
    let mut damaged = fs::read(&path).unwrap();
    *damaged.last_mut().unwrap() ^= 1;
    fs::write(&path, &damaged).unwrap();
    assert_eq!(load(base, slot), Err(INVALID));
    assert_eq!(replace(base, slot, b"never", Some(b"recent")), Err(INVALID));
    assert_eq!(read_previous(base, slot).unwrap().unwrap(), b"recoverable");
    assert_eq!(fs::read(&path).unwrap(), damaged);
}

#[test]
fn linked_main_backup_and_lock_do_not_authorize_a_write() {
    for file in [MAIN, PREVIOUS, ".tools.lock"] {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let slot = conversation();
        replace(base, slot, b"one", None).unwrap();
        replace(base, slot, b"two", Some(b"one")).unwrap();
        let parent = folder(base, slot);
        let protected = base.join("unrelated");
        fs::hard_link(parent.join(file), &protected).unwrap();
        if file == MAIN {
            assert!(load(base, slot).is_err());
        }
        if file == PREVIOUS {
            assert!(read_previous(base, slot).is_err());
        }
        let initial = [MAIN, PREVIOUS].map(|name| fs::read(parent.join(name)).unwrap());
        assert!(replace(base, slot, b"no", Some(b"two")).is_err());
        assert_eq!(
            [MAIN, PREVIOUS].map(|name| fs::read(parent.join(name)).unwrap()),
            initial
        );
        assert_eq!(
            fs::read(&protected).unwrap(),
            fs::read(parent.join(file)).unwrap()
        );
    }
}

#[test]
fn reentry_is_rejected_per_slot_and_competing_writers_cannot_both_win() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path();
    let slot = conversation();
    replace(base, slot, b"original", None).unwrap();
    {
        let _held = Lock::acquire(&folder(base, slot)).unwrap();
        assert_eq!(
            replace(base, slot, b"blocked", Some(b"original")),
            Err(BUSY)
        );
        replace(base, Slot::Detection, b"unrelated", None).unwrap();
    }
    let barrier = Arc::new(Barrier::new(2));
    std::thread::scope(|scope| {
        let writers = [b"left".as_slice(), b"right"].map(|bytes| {
            let barrier = barrier.clone();
            scope.spawn(move || {
                barrier.wait();
                replace(base, slot, bytes, Some(b"original"))
            })
        });
        let outcomes = writers.map(|w| w.join().unwrap());
        assert_eq!(outcomes.into_iter().filter(Result::is_ok).count(), 1);
    });
    assert_eq!(read_previous(base, slot).unwrap().unwrap(), b"original");
    let value = load(base, slot).unwrap().unwrap();
    assert!(value == b"left" || value == b"right");
    assert_eq!(load(base, Slot::Detection).unwrap().unwrap(), b"unrelated");
}

#[test]
fn staging_does_not_authorize_a_substituted_file_or_directory() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path();
    let slot = Slot::Detection;
    replace(base, slot, b"initial", None).unwrap();
    let state = Folder::resolve(base, slot, false).unwrap().unwrap();
    let path = state.path.join(MAIN);
    let old = state.read(MAIN).unwrap().unwrap();
    let lock = Lock::acquire(&state.path).unwrap();
    let pending = state.stage_current(b"stale").unwrap();
    fs::rename(&path, base.join("original")).unwrap();
    fs::write(&path, old.encoded).unwrap();
    assert_eq!(
        state.publish(&lock, MAIN, Some(old.version), pending),
        Err(CHANGED)
    );
    drop(lock);
    assert_eq!(load(base, slot).unwrap().unwrap(), b"initial");
    fs::rename(&state.path, base.join("old-folder")).unwrap();
    replace(base, slot, b"new folder", None).unwrap();
    assert!(matches!(state.stage_current(b"stale"), Err(CHANGED)));
    assert_eq!(load(base, slot).unwrap().unwrap(), b"new folder");
}

#[test]
fn never_replaces_an_unknown_backup_or_leaks_the_data_path() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().join("synthetic-private-user");
    let slot = conversation();
    replace(&base, slot, b"valid", None).unwrap();
    let backup = folder(&base, slot).join(PREVIOUS);
    fs::write(&backup, b"unknown future format").unwrap();
    let error = replace(&base, slot, b"second", Some(b"valid")).unwrap_err();
    assert_eq!(error, INVALID);
    assert!(!error.contains("synthetic-private-user"));
    assert_eq!(fs::read(backup).unwrap(), b"unknown future format");
    assert_eq!(load(&base, slot).unwrap().unwrap(), b"valid");
}

#[test]
fn no_appearance_or_detection_backups_and_empty_payload_is_distinct_from_absence() {
    let dir = tempfile::tempdir().unwrap();
    for slot in [
        Slot::Appearance,
        Slot::Detection,
        Slot::Tutorial,
        Slot::Network,
    ] {
        replace(dir.path(), slot, &[], None).unwrap();
        assert_eq!(load(dir.path(), slot), Ok(Some(Vec::new())));
        assert_eq!(replace(dir.path(), slot, b"first", None), Err(CHANGED));
        replace(dir.path(), slot, b"opaque", Some(&[])).unwrap();
        assert_eq!(read_previous(dir.path(), slot), Ok(None));
        assert!(!folder(dir.path(), slot).join(PREVIOUS).exists());
    }
}
