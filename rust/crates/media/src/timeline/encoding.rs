//! Codec selection only. A caller supplies the platform's answer for the
//! actual dimensions and audio format. No encoder is implied by a file suffix.
use super::{AUDIO_CHANNELS, AUDIO_SAMPLE_RATE, Error, FrameRate, Plan, check_clip_count};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum VideoCodec {
    H264,
    Vp9,
    Av1,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AudioCodec {
    Aac,
    Opus,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Container {
    Mp4,
    Webm,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ContainerPreference {
    Mp4,
    Auto,
    Webm,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FastStart {
    Off,
    Fragmented,
    InMemory,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Preferences {
    pub video: Vec<VideoCodec>,
    pub audio: Vec<AudioCodec>,
    pub container: ContainerPreference,
    pub prefer_webm_without_aac: bool,
    pub mp4_fast_start: Option<FastStart>,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            video: vec![VideoCodec::H264, VideoCodec::Vp9, VideoCodec::Av1],
            audio: vec![AudioCodec::Aac, AudioCodec::Opus],
            container: ContainerPreference::Mp4,
            prefer_webm_without_aac: false,
            mp4_fast_start: None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Encoding {
    pub video: VideoCodec,
    pub audio: Option<AudioCodec>,
    pub container: Container,
    pub mp4_fast_start: Option<FastStart>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Probe {
    Video {
        codec: VideoCodec,
        width: u32,
        height: u32,
        frame_rate: FrameRate,
    },
    Audio {
        codec: AudioCodec,
        sample_rate: u32,
        channels: u16,
    },
}

impl Plan {
    /// Return None from the host callback when initializing a probe fails.
    /// A failed probe skips just that codec. Silent output never probes audio.
    pub fn choose_encoding(
        &self,
        needs_audio: bool,
        streaming: bool,
        preferences: &Preferences,
        mut probe: impl FnMut(Probe) -> Option<bool>,
    ) -> Result<Encoding, Error> {
        if preferences.video.is_empty() || preferences.audio.is_empty() {
            return Err(Error::CodecList);
        }
        let webm_video: Vec<_> = preferences
            .video
            .iter()
            .copied()
            .filter(|v| *v != VideoCodec::H264)
            .collect();
        let mut select = |container| {
            let (videos, audios): (&[_], &[_]) = match container {
                Container::Mp4 => (&preferences.video, &preferences.audio),
                Container::Webm => {
                    let video = if webm_video.is_empty() {
                        &[VideoCodec::Vp9, VideoCodec::Av1][..]
                    } else {
                        &webm_video
                    };
                    (video, &[AudioCodec::Opus])
                }
            };
            let video = videos
                .iter()
                .copied()
                .find(|&codec| {
                    probe(Probe::Video {
                        codec,
                        width: self.width,
                        height: self.height,
                        frame_rate: self.frame_rate,
                    }) == Some(true)
                })
                .ok_or(Error::VideoEncoder)?;
            let audio = if needs_audio {
                Some(
                    audios
                        .iter()
                        .copied()
                        .find(|&codec| {
                            probe(Probe::Audio {
                                codec,
                                sample_rate: AUDIO_SAMPLE_RATE,
                                channels: AUDIO_CHANNELS,
                            }) == Some(true)
                        })
                        .ok_or(Error::AudioEncoder)?,
                )
            } else {
                None
            };
            let mp4_fast_start = (container == Container::Mp4).then_some(
                preferences.mp4_fast_start.unwrap_or(if streaming {
                    FastStart::Off
                } else {
                    FastStart::InMemory
                }),
            );
            Ok(Encoding {
                container,
                video,
                audio,
                mp4_fast_start,
            })
        };
        match preferences.container {
            ContainerPreference::Mp4 => select(Container::Mp4),
            ContainerPreference::Webm => select(Container::Webm),
            ContainerPreference::Auto => {
                let mp4 = select(Container::Mp4)?;
                let missing_aac = needs_audio && mp4.audio != Some(AudioCodec::Aac);
                if mp4.video != VideoCodec::H264
                    || (missing_aac && preferences.prefer_webm_without_aac)
                {
                    // A valid MP4 with Opus is better than an unsupported WebM pair.
                    return Ok(select(Container::Webm).unwrap_or(mp4));
                }
                Ok(mp4)
            }
        }
    }
}

const MIB: u64 = 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum InputMode {
    Buffered { device_memory_gib: Option<f64> },
    Streaming,
}

/// Check metadata before asking a decoder to open the input. Streaming avoids
/// the in-memory aggregate cap but each source retains its own size limit.
pub fn check_input_bytes(clips: &[u64], music: Option<u64>, mode: InputMode) -> Result<(), Error> {
    check_clip_count(clips.len())?;
    let mut total = 0;
    for (i, &size) in clips.iter().enumerate() {
        if size == 0 {
            return Err(Error::EmptyClip(i + 1));
        }
        if size > 512 * MIB {
            return Err(Error::ClipBytes(i + 1));
        }
        total += size;
    }
    if let InputMode::Buffered { device_memory_gib } = mode {
        let limit = device_memory_gib
            .filter(|n| n.is_finite() && *n > 0.0)
            .map_or(1024, |n| (n * 128.0).clamp(256.0, 1024.0) as u64)
            * MIB;
        if total > limit {
            return Err(Error::TotalBytes(limit));
        }
    }
    if music.is_some_and(|n| n == 0 || n > 128 * MIB) {
        return Err(Error::MusicBytes);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::timeline::{Aspect, Clip, Options};

    fn plan() -> Plan {
        Plan::build(
            &[Clip {
                end: 5.0,
                has_audio: true,
                ..Clip::default()
            }],
            Options {
                aspect: Aspect::Landscape,
                frame_rate: FrameRate::Fps30,
                ..Options::default()
            },
        )
        .unwrap()
    }

    fn available(video: &[VideoCodec], audio: &[AudioCodec]) -> impl FnMut(Probe) -> Option<bool> {
        move |input| {
            Some(match input {
                Probe::Video { codec, .. } => video.contains(&codec),
                Probe::Audio { codec, .. } => audio.contains(&codec),
            })
        }
    }

    #[test]
    fn probes_only_required_tracks_and_continues_after_initialization_failure() {
        let plan = plan();
        let prefs = Preferences::default();
        let mut asked = Vec::new();
        let encoding = plan
            .choose_encoding(true, true, &prefs, |p| {
                asked.push(p);
                Some(true)
            })
            .unwrap();
        assert_eq!(
            asked,
            [
                Probe::Video {
                    codec: VideoCodec::H264,
                    width: 1280,
                    height: 720,
                    frame_rate: FrameRate::Fps30
                },
                Probe::Audio {
                    codec: AudioCodec::Aac,
                    sample_rate: 48_000,
                    channels: 2
                },
            ]
        );
        assert_eq!(
            encoding,
            Encoding {
                container: Container::Mp4,
                video: VideoCodec::H264,
                audio: Some(AudioCodec::Aac),
                mp4_fast_start: Some(FastStart::Off)
            }
        );
        let video_only = plan
            .choose_encoding(false, false, &prefs, |p| match p {
                Probe::Video {
                    codec: VideoCodec::H264,
                    ..
                } => None,
                Probe::Video { .. } => Some(true),
                Probe::Audio { .. } => panic!("unexpected audio probe"),
            })
            .unwrap();
        assert_eq!(video_only.video, VideoCodec::Vp9);
        assert_eq!(video_only.audio, None);
        assert_eq!(video_only.mp4_fast_start, Some(FastStart::InMemory));
        assert_eq!(
            plan.choose_encoding(false, false, &prefs, available(&[VideoCodec::Av1], &[]))
                .unwrap()
                .video,
            VideoCodec::Av1
        );
        assert_eq!(
            plan.choose_encoding(true, false, &prefs, available(&[], &[])),
            Err(Error::VideoEncoder)
        );
        assert_eq!(
            plan.choose_encoding(true, false, &prefs, available(&[VideoCodec::H264], &[])),
            Err(Error::AudioEncoder)
        );
    }

    #[test]
    fn container_preferences_never_pair_webm_with_avc_or_aac() {
        use {AudioCodec::*, VideoCodec::*};
        let plan = plan();
        let mut prefs = Preferences::default();
        let old = plan
            .choose_encoding(true, true, &prefs, available(&[Vp9], &[Opus]))
            .unwrap();
        assert_eq!(old.container, Container::Mp4);
        assert_eq!(old.audio, Some(Opus));
        prefs.container = ContainerPreference::Auto;
        let webm = plan
            .choose_encoding(true, true, &prefs, available(&[Vp9], &[Opus]))
            .unwrap();
        assert_eq!(
            webm,
            Encoding {
                container: Container::Webm,
                video: Vp9,
                audio: Some(Opus),
                mp4_fast_start: None
            }
        );
        assert_eq!(
            plan.choose_encoding(true, true, &prefs, available(&[Vp9], &[Aac]))
                .unwrap()
                .container,
            Container::Mp4
        );
        assert_eq!(
            plan.choose_encoding(true, true, &prefs, available(&[H264, Vp9], &[Opus]))
                .unwrap()
                .container,
            Container::Mp4
        );
        prefs.prefer_webm_without_aac = true;
        assert_eq!(
            plan.choose_encoding(true, true, &prefs, available(&[H264, Vp9], &[Opus]))
                .unwrap(),
            webm
        );
        prefs.container = ContainerPreference::Webm;
        assert_eq!(
            plan.choose_encoding(true, true, &prefs, available(&[H264, Vp9], &[Aac, Opus]))
                .unwrap(),
            webm
        );
        assert_eq!(
            plan.choose_encoding(false, true, &prefs, available(&[H264], &[])),
            Err(Error::VideoEncoder)
        );
        assert_eq!(
            plan.choose_encoding(true, true, &prefs, available(&[Vp9], &[Aac])),
            Err(Error::AudioEncoder)
        );
        prefs.video = vec![H264];
        prefs.audio = vec![Aac];
        assert_eq!(
            plan.choose_encoding(true, true, &prefs, available(&[Vp9], &[Opus]))
                .unwrap(),
            webm
        );
        prefs.audio.clear();
        assert_eq!(
            plan.choose_encoding(true, true, &prefs, available(&[Vp9], &[Opus])),
            Err(Error::CodecList)
        );
    }

    #[test]
    fn only_buffered_input_has_an_aggregate_memory_cap() {
        let buffered = |device_memory_gib| InputMode::Buffered { device_memory_gib };
        let clips = [512 * MIB, 512 * MIB];
        assert_eq!(
            check_input_bytes(&clips, Some(128 * MIB), buffered(None)),
            Ok(())
        );
        assert_eq!(
            check_input_bytes(&clips, None, buffered(Some(4.0))),
            Err(Error::TotalBytes(512 * MIB))
        );
        assert_eq!(
            check_input_bytes(&clips, None, buffered(Some(0.5))),
            Err(Error::TotalBytes(256 * MIB))
        );
        assert_eq!(
            check_input_bytes(&[512 * MIB; 3], None, InputMode::Streaming),
            Ok(())
        );
        assert_eq!(
            check_input_bytes(&[512 * MIB; 3], None, buffered(Some(f64::NAN))),
            Err(Error::TotalBytes(1024 * MIB))
        );
        assert_eq!(
            check_input_bytes(&[512 * MIB + 1], None, InputMode::Streaming),
            Err(Error::ClipBytes(1))
        );
        assert_eq!(
            check_input_bytes(&[3, 0], None, InputMode::Streaming),
            Err(Error::EmptyClip(2))
        );
        assert_eq!(
            check_input_bytes(&[3], Some(128 * MIB + 1), InputMode::Streaming),
            Err(Error::MusicBytes)
        );
    }
}
