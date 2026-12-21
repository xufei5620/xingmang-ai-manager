//! Video-studio sound processing. The file probe identifies only a candidate
//! container. A decoder must still find a playable track and yield real PCM.

mod inspect;
mod music;
mod pcm;

pub use inspect::{MAX_MUSIC_BYTES, MusicFormat, inspect_music};
pub use music::{MusicMixer, MusicSource};
pub use pcm::{DecodedAudio, PcmAssembler, PcmChunk, mix_to_stereo};

#[cfg(test)]
mod tests;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum ClipSound {
    Normal,
    #[default]
    Quiet,
    Off,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Gains {
    pub clip: f64,
    pub music: f64,
}

impl Default for Gains {
    // Removing the song restores the full original audio.
    fn default() -> Self {
        Self {
            clip: 1.0,
            music: 0.0,
        }
    }
}

impl ClipSound {
    pub fn gains(self) -> Gains {
        match self {
            Self::Normal => Gains {
                clip: 1.0,
                music: 0.3,
            },
            Self::Quiet => Gains {
                clip: 0.3,
                music: 0.7,
            },
            Self::Off => Gains {
                clip: 0.0,
                music: 0.9,
            },
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SoundError {
    Unreadable,
    TooLarge,
    MimeMismatch,
    InvalidAudio,
    InvalidWindow,
    Finished,
    Output,
}

impl std::fmt::Display for SoundError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(match self {
            Self::Unreadable => "该歌曲无法读取，请更换配乐后重试（支持 MP3、M4A、WAV、OGG）",
            Self::TooLarge => "配乐文件不能超过 128 MiB，请更换配乐后重试。",
            Self::MimeMismatch => "配乐标注的格式与实际内容不一致，请更换配乐后重试。",
            Self::InvalidAudio => "音频采样数据或音量无效。",
            Self::InvalidWindow => "音频片段的时间或顺序无效。",
            Self::Finished => "音频合成已结束。",
            Self::Output => "音频写入失败。",
        })
    }
}

impl std::error::Error for SoundError {}
