use super::*;

fn mp3() -> Vec<u8> {
    let mut frame = vec![0xff, 0xfb, 0x90, 0];
    frame.resize(417, 0);
    [b"ID3\x04\0\0\0\0\0\x03tag".as_slice(), &frame].concat()
}

fn wave() -> Vec<u8> {
    let mut bytes = b"RIFF\x26\0\0\0WAVEfmt \x10\0\0\0".to_vec();
    bytes.extend_from_slice(b"\x01\0\x01\0\x40\x1f\0\0\x80\x3e\0\0\x02\0\x10\0");
    bytes.extend_from_slice(b"data\x02\0\0\0\0\0");
    bytes
}

fn ogg() -> Vec<u8> {
    let mut bytes = b"OggS\0\x02".to_vec();
    bytes.resize(26, 0);
    bytes.extend_from_slice(b"\x01\x13OpusHead\x01\x02");
    bytes.resize(47, 0);
    bytes
}

fn atom(name: &[u8; 4], data: &[u8]) -> Vec<u8> {
    let length = (data.len() as u32 + 8).to_be_bytes();
    [length.as_slice(), name, data].concat()
}

fn m4a(handler: &[u8; 4]) -> Vec<u8> {
    let header = atom(b"hdlr", &[&[0u8; 8][..], handler].concat());
    [
        atom(b"ftyp", b"M4A \0\0\0\0isom"),
        atom(b"mdat", b"soun"),
        atom(b"moov", &atom(b"trak", &atom(b"mdia", &header))),
    ]
    .concat()
}

#[test]
fn probes_bytes_and_checks_mime_without_trusting_names() {
    for (bytes, format, alias) in [
        (mp3(), MusicFormat::Mp3, " AUDIO/MP3; codec=mp3"),
        (wave(), MusicFormat::Wav, "audio/x-wav"),
        (ogg(), MusicFormat::Ogg, "application/ogg"),
        (m4a(b"soun"), MusicFormat::M4a, "audio/x-m4a"),
    ] {
        for mime in [
            None,
            Some(alias),
            Some(format.mime()),
            Some("application/octet-stream"),
        ] {
            assert_eq!(inspect_music(&bytes, mime), Ok(format));
        }
        assert_eq!(
            inspect_music(&bytes, Some("text/html")),
            Err(SoundError::MimeMismatch)
        );
        for end in 0..bytes.len() {
            assert_eq!(
                inspect_music(&bytes[..end], None),
                Err(SoundError::Unreadable)
            );
        }
    }
}

#[test]
fn rejects_video_only_tracks_and_signature_only_inputs() {
    for data in [
        &m4a(b"vide")[..],
        b"recording.mp3",
        b"ID3\x04\0\0\0\0\0\0",
        b"\xff\xf1\x50\x80",
        b"OggS",
        b"RIFF\0\0\0\0WAVE",
        b"\0\0\0\x0cftypM4A ",
        b"<html>not music</html>",
        b"\0\0\0\x01ftyp\xff\xff\xff\xff\xff\xff\xff\xff",
    ] {
        assert_eq!(inspect_music(data, None), Err(SoundError::Unreadable));
    }
}

#[test]
fn does_not_overrun_bogus_declared_lengths_or_spin_on_short_boxes() {
    for mut bytes in [mp3(), wave(), ogg(), m4a(b"soun")] {
        for index in 0..bytes.len() {
            let original = bytes[index];
            for value in [0, 1, 255] {
                bytes[index] = value;
                let _ = inspect_music(&bytes, None);
            }
            bytes[index] = original;
        }
    }
}
