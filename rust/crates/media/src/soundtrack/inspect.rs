use super::SoundError;

pub const MAX_MUSIC_BYTES: usize = 128 * 1024 * 1024;

/// A candidate container, never a guarantee that a codec can decode it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MusicFormat {
    Mp3,
    M4a,
    Wav,
    Ogg,
}

impl MusicFormat {
    pub fn mime(self) -> &'static str {
        match self {
            Self::Mp3 => "audio/mpeg",
            Self::M4a => "audio/mp4",
            Self::Wav => "audio/wav",
            Self::Ogg => "audio/ogg",
        }
    }

    pub fn extension(self) -> &'static str {
        match self {
            Self::Mp3 => "mp3",
            Self::M4a => "m4a",
            Self::Wav => "wav",
            Self::Ogg => "ogg",
        }
    }

    fn matches(self, mime: &str) -> bool {
        let aliases: &[&str] = match self {
            Self::Mp3 => &["audio/mp3"],
            Self::M4a => &["audio/x-m4a", "video/mp4"],
            Self::Wav => &["audio/x-wav"],
            Self::Ogg => &["application/ogg"],
        };
        mime.is_empty()
            || mime.eq_ignore_ascii_case("application/octet-stream")
            || mime.eq_ignore_ascii_case(self.mime())
            || aliases.iter().any(|alias| mime.eq_ignore_ascii_case(alias))
    }
}

/// Inspect a complete bounded file without ever consulting its name. Successful
/// inspection still requires a separate track and codec check before playback.
pub fn inspect_music(bytes: &[u8], declared_mime: Option<&str>) -> Result<MusicFormat, SoundError> {
    if bytes.len() > MAX_MUSIC_BYTES {
        return Err(SoundError::TooLarge);
    }
    let format = if bytes.starts_with(b"RIFF") && wave(bytes).is_some() {
        MusicFormat::Wav
    } else if bytes.starts_with(b"OggS") && ogg(bytes).is_some() {
        MusicFormat::Ogg
    } else if bytes.get(4..8) == Some(b"ftyp") && mp4(bytes).is_some() {
        MusicFormat::M4a
    } else if mp3(bytes).is_some() {
        MusicFormat::Mp3
    } else {
        return Err(SoundError::Unreadable);
    };
    if let Some(mime) = declared_mime
        && !format.matches(mime.split(';').next().unwrap_or_default().trim())
    {
        return Err(SoundError::MimeMismatch);
    }
    Ok(format)
}

fn wave(bytes: &[u8]) -> Option<()> {
    let size = u32::from_le_bytes(bytes.get(4..8)?.try_into().ok()?) as usize;
    let mut body = bytes.get(8..)?.get(..size)?.strip_prefix(b"WAVE")?;
    let mut format = false;
    let mut data = false;
    while !body.is_empty() {
        let (header, rest) = body.split_at_checked(8)?;
        let size = u32::from_le_bytes(header[4..].try_into().ok()?) as usize;
        let chunk = rest.get(..size)?;
        match &header[..4] {
            b"fmt " => {
                let info = chunk.get(..16)?;
                format = info[..2] != [0; 2]
                    && info[2..4] != [0; 2]
                    && info[4..8] != [0; 4]
                    && info[12..14] != [0; 2];
            }
            b"data" => data |= !chunk.is_empty(),
            _ => {}
        }
        // Odd RIFF chunk lengths include a pad byte outside the chunk.
        body = rest.get(size + size % 2..)?;
    }
    (format && data).then_some(())
}

fn ogg(bytes: &[u8]) -> Option<()> {
    let (header, rest) = bytes.split_at_checked(27)?;
    if header[4] != 0 || header[5] & 3 != 2 {
        return None;
    }
    let (lacing, rest) = rest.split_at_checked(usize::from(header[26]))?;
    if lacing.iter().map(|&n| usize::from(n)).sum::<usize>() > rest.len() {
        return None;
    }
    let last = lacing.iter().position(|&part| part < 255)?;
    let len = lacing[..=last].iter().map(|&part| usize::from(part)).sum();
    let first = rest.get(..len)?;
    ((first.starts_with(b"OpusHead") && len >= 19)
        || (first.starts_with(b"\x01vorbis") && len >= 30)
        || (first.starts_with(b"\x7fFLAC") && len >= 9))
        .then_some(())
}

fn mp3(bytes: &[u8]) -> Option<()> {
    let mut frames = bytes;
    if bytes.starts_with(b"ID3") {
        let (tag, rest) = bytes.split_at_checked(10)?;
        if !(2..=4).contains(&tag[3]) || tag[6..].iter().any(|b| b & 0x80 != 0) {
            return None;
        }
        let size = tag[6..]
            .iter()
            .fold(0usize, |v, &b| (v << 7) | usize::from(b));
        let footer = if tag[3] == 4 && tag[5] & 0x10 != 0 {
            10
        } else {
            0
        };
        frames = rest.get(size + footer..)?;
    }
    // An ID3 tag alone (or an AAC sync word) is not a Layer III frame.
    let header = frames.get(..4)?;
    if header[0] != 0xff || header[1] & 0xe6 != 0xe2 {
        return None;
    }
    let version = (header[1] >> 3) & 3;
    let bitrate = usize::from(header[2] >> 4);
    let frequency = usize::from((header[2] >> 2) & 3);
    let rate = [44100usize, 48000, 32000].get(frequency)?
        / match version {
            3 => 1,
            2 => 2,
            0 => 4,
            _ => return None,
        };
    let kbps = if version == 3 {
        [
            0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
        ]
    } else {
        [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
    };
    let scale = if version == 3 { 144000 } else { 72000 };
    let length = scale * kbps.get(bitrate)? / rate + usize::from((header[2] >> 1) & 1);
    (length >= 4 && frames.len() >= length).then_some(())
}

fn mp4(mut bytes: &[u8]) -> Option<()> {
    let (tag, file_type) = take_box(&mut bytes)?;
    if tag != *b"ftyp" || file_type.len() < 8 {
        return None;
    }
    let mut samples = false;
    let mut audio = false;
    while !bytes.is_empty() {
        let (tag, contents) = take_box(&mut bytes)?;
        match &tag {
            b"mdat" => samples |= !contents.is_empty(),
            b"moov" => audio |= has_audio(contents, &[*b"trak", *b"mdia", *b"hdlr"])?,
            _ => {}
        }
    }
    (samples && audio).then_some(())
}

// Only a handler in the expected hierarchy counts, never a 'soun' substring
// in arbitrary payload. Recursion depth is fixed by the static path above.
fn has_audio(mut bytes: &[u8], path: &[[u8; 4]]) -> Option<bool> {
    let Some((expected, tail)) = path.split_first() else {
        return Some(bytes.get(8..12) == Some(b"soun"));
    };
    while !bytes.is_empty() {
        let (tag, contents) = take_box(&mut bytes)?;
        if tag == *expected && has_audio(contents, tail)? {
            return Some(true);
        }
    }
    Some(false)
}

fn take_box<'a>(bytes: &mut &'a [u8]) -> Option<([u8; 4], &'a [u8])> {
    let len = u32::from_be_bytes(bytes.get(..4)?.try_into().ok()?);
    let tag = bytes.get(4..8)?.try_into().ok()?;
    let (size, header) = match len {
        0 => (bytes.len(), 8),
        1 => {
            let extended = u64::from_be_bytes(bytes.get(8..16)?.try_into().ok()?);
            (usize::try_from(extended).ok()?, 16)
        }
        n => (n as usize, 8),
    };
    let (current, rest) = bytes.split_at_checked(size)?;
    *bytes = rest;
    Some((tag, current.get(header..)?))
}
