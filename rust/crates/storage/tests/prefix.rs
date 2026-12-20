use std::fs::{self, File};
use std::path::Path;
use tempfile::tempdir;
use xingmang_storage::{StorageError, read_limited, read_prefix};

#[test]
fn exact_and_short_text_files_are_complete_but_a_clipped_character_is_not() {
    const LIMIT: usize = 256 * 1024;
    let dir = tempdir().unwrap();
    let path = dir.path().join("原稿.txt");
    let mut data = vec![b'a'; LIMIT - 1];
    data.push(b'b');
    fs::write(&path, &data).unwrap();
    for limit in [LIMIT, LIMIT + 1, usize::MAX] {
        let (bytes, complete) = read_prefix(&path, limit).unwrap();
        assert!(complete);
        assert_eq!(bytes, data);
    }
    data.pop();
    data.extend_from_slice("星".as_bytes());
    fs::write(&path, &data).unwrap();
    let (bytes, complete) = read_prefix(&path, LIMIT).unwrap();
    assert!(!complete);
    assert_eq!(bytes, data[..LIMIT]);
    assert!(matches!(
        read_limited(&path, LIMIT),
        Err(StorageError::TooLarge(LIMIT))
    ));
}

#[test]
fn source_length_never_increases_the_prefix_or_the_global_import_limit() {
    const MAX_IMPORT: usize = 96 * 1024 * 1024;
    let dir = tempdir().unwrap();
    let path = dir.path().join("events.log");
    File::create(&path)
        .unwrap()
        .set_len(MAX_IMPORT as u64 + 1)
        .unwrap();
    let (small, complete) = read_prefix(&path, 7).unwrap();
    assert_eq!(small, [0; 7]);
    assert!(!complete);
    let (capped, complete) = read_prefix(&path, usize::MAX).unwrap();
    assert_eq!(capped.len(), MAX_IMPORT);
    assert!(!complete);
    assert!(matches!(
        read_limited(&path, usize::MAX),
        Err(StorageError::TooLarge(MAX_IMPORT))
    ));
}

#[test]
fn empty_files_zero_allowance_and_invalid_targets_never_return_attachment_bytes() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("text.txt");
    assert!(
        matches!(read_prefix(&path, 8), Err(StorageError::Io(e)) if e.kind() == std::io::ErrorKind::NotFound)
    );
    fs::write(&path, []).unwrap();
    assert!(matches!(read_prefix(&path, 8), Err(StorageError::Empty)));
    assert!(matches!(read_limited(&path, 8), Err(StorageError::Empty)));
    fs::write(&path, b"file").unwrap();
    assert!(matches!(
        read_prefix(&path, 0),
        Err(StorageError::TooLarge(0))
    ));
    for invalid in [
        dir.path(),
        Path::new("relative.txt"),
        &dir.path().join("nested/../text.txt"),
    ] {
        assert!(matches!(
            read_prefix(invalid, 2),
            Err(StorageError::InvalidPath)
        ));
    }
    let link = dir.path().join("alias.md");
    fs::hard_link(&path, &link).unwrap();
    for alias in [&path, &link] {
        assert!(matches!(
            read_prefix(alias, 2),
            Err(StorageError::InvalidPath)
        ));
    }
}

#[cfg(unix)]
#[test]
fn neither_file_nor_ancestor_symlinks_can_supply_a_prefix() {
    use std::os::unix::fs::symlink;
    let dir = tempdir().unwrap();
    let real = dir.path().join("real");
    fs::create_dir(&real).unwrap();
    let source = real.join("data.txt");
    fs::write(&source, b"file").unwrap();
    let link = dir.path().join("alias.txt");
    let ancestor = dir.path().join("alias");
    symlink(&source, &link).unwrap();
    symlink(&real, &ancestor).unwrap();
    for alias in [link, ancestor.join("data.txt")] {
        assert!(matches!(
            read_prefix(&alias, 2),
            Err(StorageError::InvalidPath)
        ));
    }
}

#[cfg(windows)]
#[test]
fn alternate_streams_and_devices_cannot_supply_a_prefix() {
    let dir = tempdir().unwrap();
    fs::write(dir.path().join("data.txt"), b"file").unwrap();
    for name in ["data.txt:other", "NUL.txt", "COM1.txt"] {
        assert!(matches!(
            read_prefix(&dir.path().join(name), 2),
            Err(StorageError::InvalidPath)
        ));
    }
}
