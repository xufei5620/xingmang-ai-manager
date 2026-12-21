//! Bounded ISO BMFF inspection. Only visit known containers at a fixed depth.
//! Seek over sample data, including files with a trailing movie header.
use super::{INVALID_VIDEO as INVALID, MAX_VIDEO_BYTES, Result, VideoAsset};
use std::io::{Read, Seek, SeekFrom};

const MAX_BOXES: usize = 10_000;
const MAX_DURATION_MS: u64 = 365 * 24 * 60 * 60 * 1000;

#[derive(Clone, Copy)]
struct Atom {
    kind: [u8; 4],
    start: u64,
    end: u64,
}

struct Reader<'a, R> {
    input: &'a mut R,
    remaining: usize,
}

impl<R: Read + Seek> Reader<'_, R> {
    fn read(&mut self, pos: u64, bytes: &mut [u8]) -> Result<()> {
        self.input.seek(SeekFrom::Start(pos)).map_err(|_| INVALID)?;
        self.input.read_exact(bytes).map_err(|_| INVALID)
    }

    fn next(&mut self, pos: &mut u64, end: u64) -> Result<Option<Atom>> {
        if *pos == end {
            return Ok(None);
        }
        self.remaining = self.remaining.checked_sub(1).ok_or(INVALID)?;
        let left = end.checked_sub(*pos).filter(|n| *n >= 8).ok_or(INVALID)?;
        let mut header = [0; 8];
        self.read(*pos, &mut header)?;
        let kind = header[4..].try_into().map_err(|_| INVALID)?;
        let (size, prefix) = match u32::from_be_bytes(header[..4].try_into().unwrap()) {
            0 => (left, 8),
            1 if left >= 16 => {
                self.read(*pos + 8, &mut header)?;
                (u64::from_be_bytes(header), 16)
            }
            size => (u64::from(size), 8),
        };
        if !(prefix..=left).contains(&size) {
            return Err(INVALID);
        }
        let start = *pos + prefix;
        *pos += size;
        Ok(Some(Atom {
            kind,
            start,
            end: *pos,
        }))
    }

    fn prefix(&mut self, atom: Atom, limit: usize) -> Result<Vec<u8>> {
        let n = ((atom.end - atom.start) as usize).min(limit);
        let mut buf = vec![0; n];
        self.read(atom.start, &mut buf)?;
        Ok(buf)
    }

    fn check_type(&mut self, atom: Atom) -> Result<()> {
        let n = atom.end - atom.start;
        if &atom.kind != b"ftyp" || !(8..=65536).contains(&n) || !n.is_multiple_of(4) {
            return Err(INVALID);
        }
        let bytes = self.prefix(atom, n as usize)?;
        let compatible = bytes
            .as_chunks::<4>()
            .0
            .iter()
            .enumerate()
            .any(|(i, brand)| {
                i != 1
                    && (matches!(
                        brand,
                        b"isom"
                            | b"mp41"
                            | b"mp42"
                            | b"avc1"
                            | b"hvc1"
                            | b"M4V "
                            | b"dash"
                            | b"cmfc"
                            | b"MSNV"
                    ) || (&brand[..3] == b"iso" && brand[3].is_ascii_digit()))
            });
        if !compatible || matches!(&bytes[..4], b"avif" | b"avis" | b"heic" | b"mif1" | b"M4A ") {
            return Err(INVALID);
        }
        Ok(())
    }

    fn track(&mut self, parent: Atom) -> Result<Track> {
        let mut track = Track::default();
        let mut pos = parent.start;
        while let Some(atom) = self.next(&mut pos, parent.end)? {
            match &atom.kind {
                b"tkhd" => track.size = dimensions(&self.prefix(atom, 96)?),
                b"mdia" => {
                    let mut child = atom.start;
                    while let Some(header) = self.next(&mut child, atom.end)? {
                        match &header.kind {
                            b"hdlr" => {
                                let data = self.prefix(header, 12)?;
                                track.handler = data.get(8..12).and_then(|s| s.try_into().ok());
                            }
                            b"mdhd" => {
                                track.duration =
                                    timing(&self.prefix(header, 32)?).and_then(|t| t.1);
                            }
                            _ => {}
                        }
                    }
                }
                _ => {}
            }
        }
        Ok(track)
    }

    fn movie(&mut self, parent: Atom, asset: &mut VideoAsset) -> Result<()> {
        let mut pos = parent.start;
        let mut movie = None;
        let mut fragment = None;
        let mut video = None;
        let mut fallback = None;
        while let Some(atom) = self.next(&mut pos, parent.end)? {
            match &atom.kind {
                b"mvhd" => movie = timing(&self.prefix(atom, 32)?),
                b"mvex" => {
                    let mut child = atom.start;
                    while let Some(header) = self.next(&mut child, atom.end)? {
                        if &header.kind == b"mehd" {
                            fragment = ticks(&self.prefix(header, 12)?, 4);
                        }
                    }
                }
                b"trak" => {
                    let track = self.track(atom)?;
                    if track.handler.as_ref() == Some(b"vide") {
                        video.get_or_insert(track);
                    } else if track.handler.is_none() && track.size.is_some() {
                        fallback.get_or_insert(track);
                    }
                }
                _ => {}
            }
        }
        let video = video.or(fallback).ok_or(INVALID)?;
        if let Some((width, height)) = video.size {
            asset.width = Some(width);
            asset.height = Some(height);
        }
        asset.duration_ms = movie
            .and_then(|t| t.1)
            .or(video.duration)
            .or_else(|| milliseconds(fragment?, movie?.0));
        Ok(())
    }
}

#[derive(Default)]
struct Track {
    handler: Option<[u8; 4]>,
    size: Option<(u32, u32)>,
    duration: Option<u64>,
}

fn word(bytes: &[u8], offset: usize) -> Option<u32> {
    Some(u32::from_be_bytes(
        bytes.get(offset..offset + 4)?.try_into().ok()?,
    ))
}

fn dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let start = match bytes.first()? {
        0 => 76,
        1 => 88,
        _ => return None,
    };
    let fixed = |offset| {
        let n = ((u64::from(word(bytes, offset)?) + 32768) >> 16) as u32;
        (1..=65535).contains(&n).then_some(n)
    };
    let w = fixed(start)?;
    let h = fixed(start + 4)?;
    let matrix = start - 36;
    let rotated = word(bytes, matrix)? == 0
        && word(bytes, matrix + 16)? == 0
        && (word(bytes, matrix + 4)? as i32).unsigned_abs() == 65536
        && (word(bytes, matrix + 12)? as i32).unsigned_abs() == 65536;
    Some(if rotated { (h, w) } else { (w, h) })
}

fn milliseconds(ticks: u64, scale: u32) -> Option<u64> {
    let scale = u64::from(scale);
    let ms = ticks
        .checked_mul(1000)?
        .checked_add(scale / 2)?
        .checked_div(scale)?;
    (1..=MAX_DURATION_MS).contains(&ms).then_some(ms)
}

fn ticks(bytes: &[u8], start: usize) -> Option<u64> {
    match bytes.first()? {
        0 => {
            let n = word(bytes, start)?;
            (n != u32::MAX).then_some(u64::from(n))
        }
        1 => {
            let n = u64::from_be_bytes(bytes.get(start..start + 8)?.try_into().ok()?);
            (n != u64::MAX).then_some(n)
        }
        _ => None,
    }
}

fn timing(bytes: &[u8]) -> Option<(u32, Option<u64>)> {
    let pos = match bytes.first()? {
        0 => 12,
        1 => 20,
        _ => return None,
    };
    let scale = word(bytes, pos)?;
    Some((
        scale,
        ticks(bytes, pos + 4).and_then(|n| milliseconds(n, scale)),
    ))
}

fn segment_ms(bytes: &[u8]) -> Option<u64> {
    let pos = match bytes.first()? {
        0 => 24,
        1 => 32,
        _ => return None,
    };
    let count = usize::from(u16::from_be_bytes(
        bytes.get(pos - 2..pos)?.try_into().ok()?,
    ));
    let records = bytes.get(pos..pos + count * 12)?;
    let mut total = 0;
    for record in records.as_chunks::<12>().0 {
        total += u64::from(word(record, 4)?);
    }
    milliseconds(total, word(bytes, 8)?)
}

pub(super) fn inspect(input: &mut (impl Read + Seek), bytes: u64) -> Result<VideoAsset> {
    if !(16..=MAX_VIDEO_BYTES).contains(&bytes) {
        return Err(INVALID);
    }
    let mut reader = Reader {
        input,
        remaining: MAX_BOXES,
    };
    let mut asset = VideoAsset {
        id: String::new(),
        bytes,
        width: None,
        height: None,
        duration_ms: None,
    };
    let mut pos = 0;
    let first = reader.next(&mut pos, bytes)?.ok_or(INVALID)?;
    reader.check_type(first)?;
    let mut movie = false;
    let mut data = false;
    let mut segment_budget = 4 * 1024 * 1024;
    let mut duration = 0;
    while let Some(atom) = reader.next(&mut pos, bytes)? {
        let len = (atom.end - atom.start) as usize;
        match &atom.kind {
            b"ftyp" => return Err(INVALID),
            b"moov" if movie => return Err(INVALID),
            b"moov" => {
                reader.movie(atom, &mut asset)?;
                movie = true;
            }
            b"mdat" => data |= len != 0,
            b"sidx" if len <= 256 * 1024 && len <= segment_budget => {
                segment_budget -= len;
                duration += segment_ms(&reader.prefix(atom, len)?).unwrap_or_default();
            }
            _ => {}
        }
    }
    if !movie || !data {
        return Err(INVALID);
    }
    if asset.duration_ms.is_none() && (1..=MAX_DURATION_MS).contains(&duration) {
        asset.duration_ms = Some(duration);
    }
    Ok(asset)
}
