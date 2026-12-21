use super::*;
use std::io::{Seek, SeekFrom};

#[test]
fn a_corrupt_paid_download_cannot_publish_and_can_be_saved_again() {
    use sha2::{Digest, Sha256};
    let base = tempfile::tempdir().unwrap();
    let lib = library(base.path());
    let grant = lib.resume_paid().unwrap();
    let expected: [u8; 32] = Sha256::digest(CLIP).into();
    let mut bad = grant.begin().unwrap();
    let mut corrupt = CLIP.to_owned();
    corrupt[28] ^= 1;
    bad.write_chunk(&corrupt).unwrap();
    assert_eq!(bad.finish_checked(expected), Err(INVALID_VIDEO));
    assert_eq!(fs::read_dir(&grant.0.path).unwrap().count(), 0);
    let mut good = grant.begin().unwrap();
    good.write_chunk(CLIP).unwrap();
    let saved = good.finish_checked(expected).unwrap();
    assert_eq!(lib.list().unwrap(), vec![saved]);
}

#[test]
fn interrupted_or_invalid_streams_never_publish_or_leave_partials() {
    let base = tempfile::tempdir().unwrap();
    let lib = library(base.path());
    let grant = lib.prepare_paid().unwrap();
    let empty = || assert_eq!(fs::read_dir(&grant.0.path).unwrap().count(), 0);
    empty();
    {
        let mut writer = grant.begin().unwrap();
        writer.write_chunk(&CLIP[..16]).unwrap();
        assert!(lib.list().unwrap().is_empty());
    }
    empty();
    let mut writer = grant.begin().unwrap();
    writer.write_chunk(CLIP).unwrap();
    writer.abort();
    writer.abort();
    assert_eq!(writer.write_chunk(CLIP), Err(CLOSED));
    assert_eq!(writer.finish(), Err(CLOSED));
    empty();
    for (offset, chunk) in [
        (0, vec![]),
        (0, vec![0; MAX_CHUNK_BYTES + 1]),
        (1, vec![1]),
        (MAX_VIDEO_BYTES, vec![1]),
        (u64::MAX, vec![1]),
    ] {
        let mut writer = grant.begin().unwrap();
        assert!(writer.write_at(offset, &chunk).is_err());
        empty();
        assert_eq!(writer.finish(), Err(CLOSED));
    }
    for data in [
        b"<html>not a video</html>".as_slice(),
        &CLIP[..20],
        &CLIP[..CLIP.len() - 1],
    ] {
        let mut writer = grant.begin().unwrap();
        writer.write_chunk(data).unwrap();
        assert_eq!(writer.finish(), Err(INVALID_VIDEO));
        empty();
    }
    let mut writer = grant.begin().unwrap();
    writer.write_chunk(CLIP).unwrap();
    assert_eq!(lib.list().unwrap(), vec![]);
    assert_eq!(writer.finish().unwrap(), save(&lib, CLIP));
    assert_eq!(fs::read_dir(&grant.0.path).unwrap().count(), 1);
}

#[test]
fn header_patch_deduplicates_and_cannot_publish_across_a_login_change() {
    let base = tempfile::tempdir().unwrap();
    let active = Arc::new(AtomicBool::new(true));
    let flag = active.clone();
    let lib = VideoLibrary::new(base.path(), library(base.path()).account(), move || {
        flag.load(Ordering::SeqCst)
    });
    let mut writer = lib.begin_write().unwrap();
    writer.write_chunk(&CLIP[..20]).unwrap();
    writer.write_chunk(&[0; 4]).unwrap();
    writer.write_chunk(&CLIP[24..]).unwrap();
    writer.write_at(20, &CLIP[20..24]).unwrap();
    let asset = writer.finish().unwrap();
    assert_eq!(asset, save(&lib, CLIP));
    let mut late = lib.begin_write().unwrap();
    late.write_chunk(CLIP).unwrap();
    active.store(false, Ordering::SeqCst);
    assert_eq!(late.finish(), Err(CHANGED));
    assert_eq!(library(base.path()).list().unwrap(), vec![asset]);
}

#[test]
fn exports_only_original_bytes_to_a_new_file_and_rechecks_authorization() {
    let base = tempfile::tempdir().unwrap();
    let lib = library(base.path());
    let asset = save(&lib, CLIP);
    let output = tempfile::tempdir().unwrap();
    let path = output.path().join("clip.MP4");
    assert!(lib.export(&asset.id, &path.with_extension("exe")).is_err());
    assert!(lib.export(&asset.id, Path::new("clip.mp4")).is_err());
    assert_eq!(lib.export_checked(&asset.id, &path, || false), Err(CHANGED));
    assert_eq!(fs::read_dir(output.path()).unwrap().count(), 0);
    assert!(
        lib.export_checked(&asset.id, &path, || {
            fs::write(&path, b"other").unwrap();
            true
        })
        .is_err()
    );
    assert_eq!(fs::read(&path).unwrap(), b"other");
    assert!(lib.export(&asset.id, &path).is_err());
    let another = output.path().join("another.mp4");
    lib.export(&asset.id, &another).unwrap();
    assert_eq!(fs::read(another).unwrap(), CLIP);
    assert_eq!(fs::read_dir(output.path()).unwrap().count(), 2);
}

#[test]
fn linked_or_corrupt_assets_are_never_reused_or_exported() {
    let base = tempfile::tempdir().unwrap();
    let lib = library(base.path());
    let asset = save(&lib, CLIP);
    let grant = lib.resume_paid().unwrap();
    let file = grant.0.file(&asset.id).unwrap();
    let alias = base.path().join("alias");
    fs::hard_link(&file, &alias).unwrap();
    assert!(lib.list().unwrap().is_empty());
    assert!(lib.metadata(&asset.id).is_err());
    assert!(lib.read_range(&asset.id, 0, 5).is_err());
    let mut stream = grant.begin().unwrap();
    stream.write_chunk(CLIP).unwrap();
    assert!(stream.finish().is_err());
    fs::remove_file(&alias).unwrap();
    let mut source = fs::OpenOptions::new().write(true).open(&file).unwrap();
    source.seek(SeekFrom::Start(28)).unwrap();
    source.write_all(b"y").unwrap();
    drop(source);
    assert_eq!(lib.read_range(&asset.id, 28, 1), Err(INVALID));
    let mut retry = grant.begin().unwrap();
    retry.write_chunk(CLIP).unwrap();
    assert_eq!(retry.finish(), Err(INVALID));
    let out = base.path().join("copy.mp4");
    assert_eq!(lib.export(&asset.id, &out), Err(INVALID));
    assert!(!out.exists());
    assert_eq!(fs::read(&file).unwrap()[28], b'y');
}

#[test]
fn a_paid_grant_never_follows_a_replaced_directory() {
    let base = tempfile::tempdir().unwrap();
    let lib = library(base.path());
    let grant = lib.resume_paid().unwrap();
    let old = base.path().join("previous");
    fs::rename(&grant.0.path, &old).unwrap();
    tools::ensure_private(&grant.0.path).unwrap();
    assert!(grant.begin().is_err());
    assert_eq!(fs::read_dir(&grant.0.path).unwrap().count(), 0);
    assert_eq!(fs::read_dir(old).unwrap().count(), 0);
}

#[test]
fn replacing_a_staging_path_does_not_delete_the_replacement() {
    let base = tempfile::tempdir().unwrap();
    let lib = library(base.path());
    let grant = lib.resume_paid().unwrap();
    let mut writer = grant.begin().unwrap();
    writer.write_chunk(CLIP).unwrap();
    let stage = fs::read_dir(&grant.0.path)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    fs::rename(&stage, base.path().join("moved")).unwrap();
    fs::write(&stage, b"other").unwrap();
    assert!(writer.finish().is_err());
    assert_eq!(fs::read(&stage).unwrap(), b"other");
    assert!(lib.list().unwrap().is_empty());
}

#[cfg(unix)]
#[test]
fn linked_directory_and_linked_file_are_rejected() {
    use std::os::unix::fs::symlink;
    let base = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let lib = library(base.path());
    let asset = save(&lib, CLIP);
    let clip = lib.resume_paid().unwrap().0.file(&asset.id).unwrap();
    let real = outside.path().join("original");
    fs::rename(&clip, &real).unwrap();
    symlink(&real, &clip).unwrap();
    assert!(lib.read_range(&asset.id, 0, 1).is_err());
    let dir = base.path().join("junction");
    symlink(outside.path(), &dir).unwrap();
    assert!(library(&dir).prepare_paid().is_err());
    assert!(lib.export(&asset.id, &dir.join("clip.mp4")).is_err());
    assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 1);
}
