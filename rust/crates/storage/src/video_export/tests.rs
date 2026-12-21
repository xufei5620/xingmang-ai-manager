use super::*;
use std::fs;
use std::path::Path;
use std::sync::Barrier;
use std::thread;
use xingmang_account_core::{AccountId, Realm};

// Structurally valid MP4 with a video track. These tests exercise the native
// byte sink and lifecycle only. No decoder, encoder or network is involved.
const CLIP: &[u8] = b"\0\0\0\x14ftypisom\0\0\0\0mp42\0\0\0\x09mdatx\
    \0\0\0\x2cmoov\0\0\0\x24trak\0\0\0\x1cmdia\0\0\0\x14hdlr\0\0\0\0\0\0\0\0vide";

fn account(id: u64) -> AccountId {
    AccountId::new(Realm::Xingmang, id).unwrap()
}

fn library(path: &Path) -> VideoLibrary {
    VideoLibrary::new(path, account(7), || true)
}

fn file_count(path: &Path) -> usize {
    fs::read_dir(path)
        .unwrap()
        .map(|entry| {
            let entry = entry.unwrap();
            if entry.file_type().unwrap().is_dir() {
                file_count(&entry.path())
            } else {
                1
            }
        })
        .sum()
}

#[test]
fn twenty_timeline_entries_share_a_padded_source_and_only_request_their_samples() {
    // As in the desktop streaming fixture the entries have identical MP4
    // samples and large, irrelevant free boxes. Deduplication stores one
    // 45 MiB original while the timeline addresses 900 MiB of logical input.
    const MIB: usize = 1024 * 1024;
    const SIZE: usize = 45 * MIB;
    let tmp = tempfile::tempdir().unwrap();
    let lib = library(tmp.path());
    let mut source = lib.begin_write().unwrap();
    source.write_chunk(CLIP).unwrap();
    let padding = SIZE - CLIP.len();
    source.write_chunk(&(padding as u32).to_be_bytes()).unwrap();
    source.write_chunk(b"free").unwrap();
    let mut left = padding - 8;
    let block = vec![0; MAX_CHUNK_BYTES];
    while left != 0 {
        let len = left.min(block.len());
        source.write_chunk(&block[..len]).unwrap();
        left -= len;
    }
    drop(block);
    let original = source.finish().unwrap();
    let win = ExportWindow::new();
    let mut input = 0;
    let mut requested = 0;
    let asset = win
        .run(&lib, |id| {
            let mut pos = win.write(id, 0, &CLIP[..28])?;
            for _ in 0..20 {
                let clip = win.source(id, &original.id)?;
                input += clip.bytes;
                let sample = win.read(id, &clip.id, 28, 29)?;
                requested += sample.len();
                pos = win.write(id, pos, &sample)?;
            }
            let total = win.write(id, pos, &CLIP[29..])?;
            assert_eq!(win.write(id, 20, &28u32.to_be_bytes())?, total);
            Ok(())
        })
        .unwrap();
    assert_eq!(input, 900 * MIB as u64);
    assert_eq!(requested, 20);
    assert_eq!(asset.bytes, CLIP.len() as u64 + 19);
    assert_eq!(
        (asset.width, asset.height, asset.duration_ms),
        (None, None, None)
    );
    assert_eq!(lib.read_range(&asset.id, 28, 20).unwrap(), vec![b'x'; 20]);
    let selected = tmp.path().join("result.mp4");
    lib.export(&asset.id, &selected).unwrap();
    assert_eq!(
        fs::read(&selected).unwrap(),
        lib.read_range(&asset.id, 0, 1024).unwrap()
    );
    assert_eq!(win.active(), 0);
}

#[test]
fn bad_input_ranges_end_only_their_own_export() {
    let tmp = tempfile::tempdir().unwrap();
    let lib = library(tmp.path());
    let win = ExportWindow::new();
    let clip = win
        .run(&lib, |id| win.write(id, 0, CLIP).map(drop))
        .unwrap();
    let kept = win.begin(&lib).unwrap();
    for (start, end) in [(4, 4), (5, 2), (0, u64::MAX), (0, clip.bytes + 1)] {
        let attempt = win.begin(&lib).unwrap();
        assert!(win.read(&attempt, &clip.id, start, end).is_err());
        assert_eq!(win.active(), 1);
    }
    assert_eq!(win.read(&kept, &clip.id, 0, clip.bytes).unwrap(), CLIP);
    assert!(win.abort(&kept));
    assert_eq!(file_count(tmp.path()), 1);
}

#[test]
fn closing_during_commit_cancels_the_in_flight_export() {
    use std::sync::atomic::AtomicUsize;
    let tmp = tempfile::tempdir().unwrap();
    let committing = Arc::new(AtomicBool::new(false));
    let ready = Arc::new(Barrier::new(2));
    let resume = Arc::new(Barrier::new(2));
    let (gate, leave, enabled) = (ready.clone(), resume.clone(), committing.clone());
    let checks = AtomicUsize::new(0);
    let lib = VideoLibrary::new(tmp.path(), account(7), move || {
        if enabled.load(Ordering::Acquire) && checks.fetch_add(1, Ordering::SeqCst) == 1 {
            gate.wait();
            leave.wait();
        }
        true
    });
    let win = ExportWindow::new();
    let id = win.begin(&lib).unwrap();
    win.write(&id, 0, CLIP).unwrap();
    let worker = win.handle();
    committing.store(true, Ordering::Release);
    let pending = thread::spawn(move || worker.finish(&id));
    ready.wait();
    let active = win.active();
    win.close();
    resume.wait();
    assert_eq!(active, 1);
    assert!(pending.join().unwrap().is_err());
    assert_eq!(file_count(tmp.path()), 0);
    assert!(lib.list().unwrap().is_empty());
}

#[test]
fn concurrent_begins_reserve_only_two_slots_and_foreign_windows_cannot_use_them() {
    let tmp = tempfile::tempdir().unwrap();
    let lib = library(tmp.path());
    let window = ExportWindow::new();
    let other = ExportWindow::new();
    let start = Arc::new(Barrier::new(3));
    let attempts = (0..3)
        .map(|_| {
            let gate = start.clone();
            let worker = window.handle();
            let lib = lib.clone();
            thread::spawn(move || {
                gate.wait();
                worker.begin(&lib)
            })
        })
        .collect::<Vec<_>>();
    let mut ids = Vec::new();
    for join in attempts {
        match join.join().unwrap() {
            Ok(id) => ids.push(id),
            Err(error) => assert_eq!(error, BUSY),
        }
    }
    assert_eq!(ids.len(), 2);
    assert_eq!(window.active(), 2);
    let id = &ids[0];
    let independent = other.begin(&lib).unwrap();
    assert!(other.write(id, 0, CLIP).is_err());
    assert!(other.finish(id).is_err());
    assert!(!other.abort(id));
    assert_eq!(window.write(id, 0, &CLIP[..20]).unwrap(), 20);
    assert_eq!(
        window.write(id, 20, &CLIP[20..]).unwrap(),
        CLIP.len() as u64
    );
    assert!(lib.list().unwrap().is_empty());
    let clip = window.finish(id).unwrap();
    assert_eq!(lib.read_range(&clip.id, 0, CLIP.len()).unwrap(), CLIP);
    assert_eq!(window.active(), 1);
    assert!(window.abort(&ids[1]));
    assert!(!window.abort(&ids[1]));
    assert_eq!(window.active(), 0);
    assert_eq!(other.active(), 1);
    drop(independent);
    assert_eq!(file_count(tmp.path()), 1);
}

#[test]
fn login_changes_revoke_pending_writes_and_close_invalidates_surviving_workers() {
    let tmp = tempfile::tempdir().unwrap();
    let flag = Arc::new(AtomicBool::new(true));
    let active = flag.clone();
    let lib = VideoLibrary::new(tmp.path(), account(7), move || {
        active.load(Ordering::Acquire)
    });
    let mut win = ExportWindow::new();
    let one = win.begin(&lib).unwrap();
    let two = win.begin(&lib).unwrap();
    win.write(&one, 0, CLIP).unwrap();
    flag.store(false, Ordering::Release);
    assert!(win.finish(&one).is_err());
    assert!(win.write(&two, 0, CLIP).is_err());
    assert_eq!(file_count(tmp.path()), 0);

    let new_lib = VideoLibrary::new(tmp.path(), account(8), || true);
    let stale = win.handle();
    win.account_changed();
    assert!(stale.begin(&new_lib).is_err());
    let old = win.begin(&new_lib).unwrap();
    win.write(&old, 0, CLIP).unwrap();
    win.account_changed();
    assert_eq!(file_count(tmp.path()), 0);
    assert!(win.finish(&old).is_err());
    let first = win.begin(&new_lib).unwrap();
    let second = win.begin(&new_lib).unwrap();
    let worker = win.handle();
    drop(win);
    assert_eq!(worker.active(), 0);
    assert_eq!(file_count(tmp.path()), 0);
    assert!(worker.write(&first, 0, CLIP).is_err());
    assert!(worker.finish(&second).is_err());
    assert!(worker.begin(&new_lib).is_err());
}

#[test]
fn cancellation_errors_and_worker_unwind_release_slots_and_allow_a_fresh_run() {
    let tmp = tempfile::tempdir().unwrap();
    let lib = library(tmp.path());
    let window = ExportWindow::new();
    let partial = window.begin(&lib).unwrap();
    window.write(&partial, 0, CLIP).unwrap();
    assert!(window.abort(&partial));
    assert!(window.finish(&partial).is_err());
    assert!(
        window
            .run(&lib, |id| {
                window.write(id, 0, CLIP)?;
                Err("模拟编码失败")
            })
            .is_err()
    );
    let io = window.handle();
    let videos = lib.clone();
    let panic = thread::spawn(move || {
        let task = io.begin(&videos).unwrap();
        io.write(&task, 0, CLIP).unwrap();
        panic!("simulated encoder crash");
    });
    assert!(panic.join().is_err());
    let too_big = window.begin(&lib).unwrap();
    assert!(
        window
            .write(&too_big, 0, &vec![0; MAX_CHUNK_BYTES + 1])
            .is_err()
    );
    assert!(
        window
            .run(&lib, |id| window.write(id, 0, b"not an MP4").map(drop))
            .is_err()
    );
    assert_eq!(window.active(), 0);
    assert_eq!(file_count(tmp.path()), 0);
    let asset = window
        .run(&lib, |id| {
            window.write(id, 0, CLIP)?;
            Ok(())
        })
        .unwrap();
    assert_eq!(lib.list().unwrap(), vec![asset]);
    assert_eq!(window.active(), 0);
}

#[test]
fn resetting_a_window_while_a_begin_is_in_flight_cannot_resurrect_it() {
    let tmp = tempfile::tempdir().unwrap();
    let ready = Arc::new(Barrier::new(2));
    let resume = Arc::new(Barrier::new(2));
    let entered = AtomicBool::new(false);
    let gate = ready.clone();
    let leave = resume.clone();
    let library = VideoLibrary::new(tmp.path(), account(7), move || {
        if !entered.swap(true, Ordering::SeqCst) {
            gate.wait();
            leave.wait();
        }
        true
    });
    let mut win = ExportWindow::new();
    let worker = win.handle();
    let pending = thread::spawn(move || worker.begin(&library));
    ready.wait();
    let count = win.active();
    win.account_changed();
    resume.wait();
    assert_eq!(count, 1);
    assert!(pending.join().unwrap().is_err());
    assert_eq!(file_count(tmp.path()), 0);
}
