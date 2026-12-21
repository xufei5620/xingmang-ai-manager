use super::*;
use std::io::{Cursor, Read, Seek, SeekFrom};

#[test]
fn rejects_truncated_boxes_unrelated_formats_audio_only_and_excessive_headers() {
    let inspect = |input: &[u8]| mp4::inspect(&mut Cursor::new(input), input.len() as u64);
    for n in 0..CLIP.len() {
        assert_eq!(inspect(&CLIP[..n]), Err(INVALID_VIDEO));
    }
    let mut wrong_brand = CLIP.to_owned();
    wrong_brand[8..12].copy_from_slice(b"avif");
    assert_eq!(inspect(&wrong_brand), Err(INVALID_VIDEO));
    let mut audio = CLIP.to_owned();
    audio[CLIP.len() - 4..].copy_from_slice(b"soun");
    assert_eq!(inspect(&audio), Err(INVALID_VIDEO));
    let mut extended = CLIP.to_owned();
    extended[20..24].copy_from_slice(&1u32.to_be_bytes());
    extended.splice(28..28, 17u64.to_be_bytes());
    assert!(inspect(&extended).is_ok());
    extended[28..36].copy_from_slice(&u64::MAX.to_be_bytes());
    assert_eq!(inspect(&extended), Err(INVALID_VIDEO));
    let mut crowded = CLIP.to_owned();
    crowded.extend(b"\0\0\0\x08free".repeat(10_001));
    assert_eq!(inspect(&crowded), Err(INVALID_VIDEO));
}

fn atom(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
    [
        ((body.len() + 8) as u32).to_be_bytes().as_slice(),
        kind,
        body,
    ]
    .concat()
}

fn film(media: usize, ms: u32, rotated: bool, extra: &[u8]) -> Vec<u8> {
    let mut mvhd = [0u8; 20];
    mvhd[12..16].copy_from_slice(&1000u32.to_be_bytes());
    mvhd[16..].copy_from_slice(&ms.to_be_bytes());
    let mut tkhd = [0u8; 84];
    tkhd[76..80].copy_from_slice(&(1920u32 << 16).to_be_bytes());
    tkhd[80..].copy_from_slice(&(1080u32 << 16).to_be_bytes());
    if rotated {
        tkhd[44..48].copy_from_slice(&65536i32.to_be_bytes());
        tkhd[52..56].copy_from_slice(&(-65536i32).to_be_bytes());
    }
    let mdia = atom(b"mdia", &atom(b"hdlr", b"\0\0\0\0\0\0\0\0vide"));
    let trak = atom(b"trak", &[atom(b"tkhd", &tkhd), mdia].concat());
    let moov = atom(
        b"moov",
        &[atom(b"mvhd", &mvhd), trak, extra.to_owned()].concat(),
    );
    [CLIP[..20].to_owned(), atom(b"mdat", &vec![1; media]), moov].concat()
}

#[test]
fn trailing_headers_are_read_without_buffering_sample_data() {
    struct Counter(Cursor<Vec<u8>>, usize);
    impl Read for Counter {
        fn read(&mut self, bytes: &mut [u8]) -> std::io::Result<usize> {
            let n = self.0.read(bytes)?;
            self.1 += n;
            Ok(n)
        }
    }
    impl Seek for Counter {
        fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
            self.0.seek(pos)
        }
    }
    let data = film(4 * 1024 * 1024, 8750, true, &[]);
    let size = data.len() as u64;
    let mut counter = Counter(Cursor::new(data), 0);
    let asset = mp4::inspect(&mut counter, size).unwrap();
    assert_eq!(
        (asset.width, asset.height, asset.duration_ms),
        (Some(1080), Some(1920), Some(8750))
    );
    assert!(counter.1 < 8192);
}

#[test]
fn fragments_use_movie_extends_or_the_sum_of_segment_indexes() {
    let extra = atom(b"mvex", &atom(b"mehd", &12_340u64.to_be_bytes()));
    let data = film(64, 0, false, &extra);
    let movie = mp4::inspect(&mut Cursor::new(&data), data.len() as u64).unwrap();
    assert_eq!(movie.duration_ms, Some(12_340));
    let mut data = film(64, 0, false, &[]);
    for ms in [3000u32, 4500] {
        let mut segment = [0; 36];
        segment[8..12].copy_from_slice(&1000u32.to_be_bytes());
        segment[23] = 1;
        segment[28..32].copy_from_slice(&ms.to_be_bytes());
        data.extend(atom(b"sidx", &segment));
    }
    let movie = mp4::inspect(&mut Cursor::new(&data), data.len() as u64).unwrap();
    assert_eq!(movie.duration_ms, Some(7500));
}

#[test]
fn seeking_verifies_only_the_blocks_it_needs_and_never_returns_the_footer() {
    let base = tempfile::tempdir().unwrap();
    let lib = library(base.path());
    let bytes = film(800_000, 3000, false, &[]);
    let asset = save(&lib, &bytes);
    let start = 256 * 1024 - 2;
    assert_eq!(
        lib.read_range(&asset.id, start as u64, 16).unwrap(),
        bytes[start..start + 16]
    );
    assert_eq!(
        lib.read_range(&asset.id, asset.bytes - 4, 100).unwrap(),
        &bytes[bytes.len() - 4..]
    );
    assert!(
        lib.read_range(&asset.id, asset.bytes, 16)
            .unwrap()
            .is_empty()
    );
    let path = lib.resume_paid().unwrap().0.file(&asset.id).unwrap();
    let mut changed = fs::OpenOptions::new().write(true).open(&path).unwrap();
    changed.seek(SeekFrom::Start(600_000)).unwrap();
    changed.write_all(&[2]).unwrap();
    drop(changed);
    assert_eq!(lib.read_range(&asset.id, 0, 8).unwrap(), &bytes[..8]);
    assert!(lib.read_range(&asset.id, 600_000, 1).is_err());
    assert!(
        lib.export(&asset.id, &base.path().join("invalid.mp4"))
            .is_err()
    );
}
