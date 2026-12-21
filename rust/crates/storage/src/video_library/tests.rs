use super::*;
use std::sync::atomic::{AtomicBool, Ordering};

fn library(base: &Path) -> VideoLibrary {
    VideoLibrary::new(base, AccountId::new(Realm::Xingmang, 7).unwrap(), || true)
}

const CLIP: &[u8] = b"\0\0\0\x14ftypisom\0\0\0\0mp42\0\0\0\x09mdatx\
    \0\0\0\x2cmoov\0\0\0\x24trak\0\0\0\x1cmdia\0\0\0\x14hdlr\0\0\0\0\0\0\0\0vide";

mod metadata;
mod safety;

fn save(lib: &VideoLibrary, data: &[u8]) -> VideoAsset {
    let mut pending = lib.resume_paid().unwrap().begin().unwrap();
    for chunk in data.chunks(47_003) {
        pending.write_chunk(chunk).unwrap();
    }
    pending.finish().unwrap()
}

#[test]
fn ids_and_restarted_reads_are_account_scoped_and_never_paths() {
    let base = tempfile::tempdir().unwrap();
    let lib = library(base.path());
    assert!(lib.list().unwrap().is_empty());
    assert_eq!(fs::read_dir(base.path()).unwrap().count(), 0);
    let clip = save(&lib, CLIP);
    assert_eq!(clip.id.len(), 43);
    assert_eq!(clip.bytes, CLIP.len() as u64);
    let restarted = library(base.path());
    assert_eq!(restarted.metadata(&clip.id).unwrap(), clip);
    assert_eq!(restarted.read_range(&clip.id, 3, 9).unwrap(), &CLIP[3..12]);
    for (realm, uid) in [(Realm::Legacy, 7), (Realm::Xingmang, 8)] {
        let other = VideoLibrary::new(base.path(), AccountId::new(realm, uid).unwrap(), || true);
        assert!(other.list().unwrap().is_empty());
        assert!(other.metadata(&clip.id).is_err());
        assert!(other.read_range(&clip.id, 0, 1).is_err());
        assert_ne!(save(&other, CLIP).id, clip.id);
    }
    assert!(lib.metadata("../bad").is_err());
    assert!(lib.read_range(&clip.id, u64::MAX, 1).is_err());
    assert!(lib.read_range(&clip.id, 0, usize::MAX).is_err());
}

#[test]
fn paid_capability_can_only_finish_under_the_original_owner_after_logout() {
    let base = tempfile::tempdir().unwrap();
    let active = Arc::new(AtomicBool::new(true));
    let flag = active.clone();
    let lib = VideoLibrary::new(base.path(), library(base.path()).account(), move || {
        flag.load(Ordering::SeqCst)
    });
    let paid = lib.prepare_paid().unwrap();
    active.store(false, Ordering::SeqCst);
    let mut writer = paid.begin().unwrap();
    writer.write_chunk(CLIP).unwrap();
    let clip = writer.finish().unwrap();
    assert!(lib.prepare_paid().is_err());
    assert!(lib.resume_paid().is_err());
    assert!(lib.list().is_err());
    assert!(lib.metadata(&clip.id).is_err());
    assert!(lib.read_range(&clip.id, 0, 1).is_err());
    assert!(lib.export(&clip.id, &base.path().join("late.mp4")).is_err());
    assert_eq!(library(base.path()).list().unwrap(), vec![clip]);
}
