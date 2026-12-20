//! Filesystem regressions for a pair of locally managed settings. No external
//! tool, network connection, or profile from the current account is involved.
use std::fs;
use std::path::Path;
use xingmang_account_core::Realm;
use xingmang_cli_config::{prepare, prepare_restore};
use xingmang_route_policy::Line;
use xingmang_tool_planner::Tool;

fn read_pair(base: &Path) -> [Vec<u8>; 2] {
    let profile = base.join("profiles/codex");
    ["config.toml", "auth.json"].map(|name| fs::read(profile.join(name)).unwrap())
}

fn initial(base: &Path) -> [Vec<u8>; 2] {
    prepare(
        base,
        Tool::Codex,
        Realm::Xingmang,
        Line::Direct,
        "synthetic-first",
        None,
    )
    .unwrap()
    .apply()
    .unwrap();
    read_pair(base)
}

fn update_and_restore(base: &Path, original: &[Vec<u8>; 2]) {
    let change = prepare(
        base,
        Tool::Codex,
        Realm::Xingmang,
        Line::Primary,
        "synthetic-next",
        None,
    )
    .unwrap();
    assert!(!change.unchanged());
    assert_eq!(&read_pair(base), original);
    let written = change.apply().unwrap();
    assert!(written.has_main && written.has_auth && written.has_backup);
    let next = read_pair(base);
    assert_ne!(next[0], original[0]);
    assert_ne!(next[1], original[1]);
    let restore = prepare_restore(base, Tool::Codex).unwrap();
    assert_eq!(read_pair(base), next);
    restore.apply().unwrap();
    assert_eq!(&read_pair(base), original);
}

#[test]
fn spaced_unicode_directories_keep_their_own_rollback_and_sibling_files() {
    // Separate parents so these can also be tested on normalizing volumes.
    for leaf in ["画布 (预览) café", "画布 (预览) cafe\u{0301}"] {
        let root = tempfile::tempdir().unwrap();
        let base = root.path().join(leaf);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new().mode(0o700).create(&base).unwrap();
        }
        #[cfg(not(unix))]
        fs::create_dir(&base).unwrap();
        let note = base.join("手写说明.txt");
        fs::write(&note, b"unchanged\n").unwrap();
        let original = initial(&base);
        prepare(
            &base,
            Tool::Claude,
            Realm::Xingmang,
            Line::Direct,
            "synthetic-sibling",
            None,
        )
        .unwrap()
        .apply()
        .unwrap();
        let claude = base.join("profiles/claude/settings.json");
        let other = fs::read(&claude).unwrap();
        update_and_restore(&base, &original);
        assert_eq!(fs::read(&note).unwrap(), b"unchanged\n");
        assert_eq!(fs::read(&claude).unwrap(), other);
    }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};

    fn names(path: &Path) -> Vec<std::ffi::OsString> {
        let mut entries: Vec<_> = fs::read_dir(path)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        entries.sort();
        entries
    }

    fn locked_second_file(share: u32) {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path();
        let original = initial(base);
        let folder = base.join("profiles/codex");
        let backup = folder.join(".previous");
        let inventory = || [names(&folder), names(&backup)];
        let before = inventory();
        let main = folder.join("config.toml");
        let auth = folder.join("auth.json");
        let stamp = || {
            let metadata = fs::metadata(&main).unwrap();
            (metadata.creation_time(), metadata.last_write_time())
        };
        let before_time = stamp();
        let pending = prepare(
            base,
            Tool::Codex,
            Realm::Xingmang,
            Line::Primary,
            "synthetic-next",
            None,
        )
        .unwrap();
        assert!(!pending.unchanged());
        let held = fs::OpenOptions::new()
            .read(true)
            .share_mode(share)
            .open(&auth)
            .unwrap();
        if share == 0 {
            assert_eq!(fs::read(&auth).unwrap_err().raw_os_error(), Some(32));
        } else {
            assert_eq!(fs::read(&auth).unwrap(), original[1]);
        }
        assert!(pending.apply().is_err());
        assert_eq!(fs::read(&main).unwrap(), original[0]);
        if share == 0 {
            // Denied reads abort preflight, before the first file is touched.
            assert_eq!(stamp(), before_time);
        }
        assert_eq!(inventory(), before);
        drop(held);
        assert_eq!(read_pair(base), original);
        update_and_restore(base, &original);
    }

    #[test]
    fn exclusive_auth_lock_fails_before_either_file_changes() {
        locked_second_file(0);
    }

    #[test]
    fn readable_but_not_replaceable_auth_keeps_the_pair_consistent() {
        locked_second_file(1); // FILE_SHARE_READ
    }
}
