//! A local, deterministic render plan. Decoding, font measurement, codec
//! probing, encoding and committing the resulting file belong to the host.

mod captions;
pub mod encoding;
mod geometry;
#[cfg(test)]
mod tests;
pub use captions::CaptionLayout;
pub use geometry::{Placement, Rect, Rotation};

pub const MAX_CLIPS: usize = 50;
pub const MAX_DURATION_SECONDS: u32 = 600;
pub const MIN_SEGMENT_SECONDS: f64 = 0.2;
pub const MAX_CAPTION_LENGTH: usize = 200;
pub const AUDIO_SAMPLE_RATE: u32 = 48_000;
pub const AUDIO_CHANNELS: u16 = 2;
pub const TRIM_CHOICES: [f64; 6] = [0.0, 0.5, 1.0, 1.5, 2.0, 3.0];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    Start,
    End,
}

/// The editor keeps a full second. The lower-level renderer also handles
/// shorter source clips and fine cuts on its own separate 0.2 s boundary.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Trim {
    pub start: f64,
    pub end: f64,
}

impl Trim {
    pub fn restore(duration: f64, start: f64, end: f64) -> Self {
        let valid = |n| if TRIM_CHOICES.contains(&n) { n } else { 0.0 };
        let pair = Self {
            start: valid(start),
            end: valid(end),
        };
        if duration.is_finite() && pair.remaining(duration) >= 1.0 {
            pair
        } else {
            Self::default()
        }
    }

    pub fn remaining(self, duration: f64) -> f64 {
        duration - self.start - self.end
    }

    pub fn choices(&self, side: Side, duration: f64) -> Vec<f64> {
        let (current, other) = match side {
            Side::Start => (self.start, self.end),
            Side::End => (self.end, self.start),
        };
        TRIM_CHOICES
            .into_iter()
            .filter(|&choice| {
                choice == current || (duration.is_finite() && duration - other - choice >= 1.0)
            })
            .collect()
    }

    /// Return true only when the previous export actually became stale.
    pub fn set(&mut self, side: Side, duration: f64, value: f64) -> bool {
        if !self.choices(side, duration).contains(&value) {
            return false;
        }
        let current = match side {
            Side::Start => &mut self.start,
            Side::End => &mut self.end,
        };
        if *current == value {
            return false;
        }
        *current = value;
        true
    }
}

pub fn normalize_caption(text: &str) -> String {
    text.split(['\r', '\n'])
        .map(|s| s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}'))
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum FrameRate {
    #[default]
    Fps24,
    Fps25,
    Fps30,
}

impl FrameRate {
    pub fn fps(self) -> u32 {
        match self {
            Self::Fps24 => 24,
            Self::Fps25 => 25,
            Self::Fps30 => 30,
        }
    }

    pub fn samples_per_frame(self) -> u32 {
        AUDIO_SAMPLE_RATE / self.fps()
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Clip {
    /// Source timestamps in seconds. Negative preroll is never played.
    pub start: f64,
    pub end: f64,
    pub trim_start: f64,
    pub trim_end: f64,
    pub caption: String,
    pub has_audio: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Segment {
    pub clip_index: usize,
    pub source_start: f64,
    /// Exclusive physical trim boundary before rounding onto the output clock.
    pub source_end: f64,
    pub first_frame: u32,
    pub frame_count: u32,
    pub frame_rate: FrameRate,
    pub fade_in_frames: u32,
    pub fade_out_frames: u32,
    pub caption: String,
    pub has_audio: bool,
}

impl Segment {
    /// All supported output rates divide 48 kHz exactly. Carry integer sample
    /// positions across cuts to avoid accumulating rounding error.
    pub fn audio_window(&self) -> std::ops::Range<u64> {
        let step = u64::from(self.frame_rate.samples_per_frame());
        let start = u64::from(self.first_frame) * step;
        start..start + u64::from(self.frame_count) * step
    }

    /// Position is measured in frames relative to this segment. Draw the
    /// caption before applying the black overlay so the text fades too.
    pub fn fade_level(&self, position: f64) -> f64 {
        if !position.is_finite() {
            return 0.0;
        }
        let mut level = 1.0_f64;
        if self.fade_in_frames != 0 {
            level = level.min(position / f64::from(self.fade_in_frames));
        }
        if self.fade_out_frames != 0 {
            level = level
                .min((f64::from(self.frame_count) - position) / f64::from(self.fade_out_frames));
        }
        level.clamp(0.0, 1.0)
    }

    /// Zero past the final sample, including any padding from rounding up.
    pub fn audio_level(&self, local_sample: u64) -> f64 {
        let step = u64::from(self.frame_rate.samples_per_frame());
        if local_sample >= u64::from(self.frame_count) * step
            || local_sample as f64 / f64::from(AUDIO_SAMPLE_RATE)
                >= self.source_end - self.source_start
        {
            return 0.0;
        }
        self.fade_level(local_sample as f64 / step as f64)
    }

    pub fn frame(&self, local: u32) -> Option<Frame> {
        if local >= self.frame_count {
            return None;
        }
        let fps = f64::from(self.frame_rate.fps());
        let source_seconds = self.source_start + f64::from(local) / fps;
        if !source_seconds.is_finite() || source_seconds >= self.source_end {
            return None;
        }
        let index = self.first_frame.checked_add(local)?;
        Some(Frame {
            index,
            clip_index: self.clip_index,
            source_seconds,
            output_seconds: f64::from(index) / fps,
            duration_seconds: 1.0 / fps,
            level: self.fade_level(f64::from(local) + 0.5),
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Frame {
    /// Presentation timestamp in ticks at the output frame rate.
    pub index: u32,
    pub clip_index: usize,
    pub source_seconds: f64,
    pub output_seconds: f64,
    pub duration_seconds: f64,
    pub level: f64,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Aspect {
    Landscape,
    #[default]
    Portrait,
    Square,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Resolution {
    P480,
    #[default]
    P720,
    P1080,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Fit {
    #[default]
    Cover,
    Contain,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Transition {
    #[default]
    Cut,
    Fade,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum CaptionSize {
    Small,
    #[default]
    Medium,
    Large,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum CaptionPosition {
    #[default]
    Bottom,
    Middle,
    Top,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct CaptionStyle {
    pub size: CaptionSize,
    pub position: CaptionPosition,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Options {
    pub aspect: Aspect,
    pub resolution: Resolution,
    pub frame_rate: FrameRate,
    pub fit: Fit,
    pub transition: Transition,
    pub fade_out: bool,
    /// Disabled captions have no layout or settings controls.
    pub captions: Option<CaptionStyle>,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            aspect: Aspect::Portrait,
            resolution: Resolution::P720,
            frame_rate: FrameRate::Fps24,
            fit: Fit::Cover,
            transition: Transition::Cut,
            fade_out: false,
            captions: Some(CaptionStyle::default()),
        }
    }
}

impl Options {
    pub fn output_size(self) -> (u32, u32) {
        // Resolution is the short edge. Round the long edge up to an even
        // number so that the output can use 4:2:0 chroma subsampling.
        let short: u32 = match self.resolution {
            Resolution::P480 => 480,
            Resolution::P720 => 720,
            Resolution::P1080 => 1080,
        };
        let long = (short * 8).div_ceil(9) * 2;
        match self.aspect {
            Aspect::Landscape => (long, short),
            Aspect::Portrait => (short, long),
            Aspect::Square => (short, short),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Plan {
    pub width: u32,
    pub height: u32,
    pub frame_rate: FrameRate,
    pub fit: Fit,
    pub captions: Option<CaptionStyle>,
    pub frame_count: u32,
    pub duration: f64,
    pub segments: Vec<Segment>,
}

impl Plan {
    pub fn build(clips: &[Clip], options: Options) -> Result<Self, Error> {
        check_clip_count(clips.len())?;
        let fps = options.frame_rate.fps();
        let max_frames = u64::from(MAX_DURATION_SECONDS * fps);
        let mut next_frame = 0_u64;
        let mut segments = Vec::with_capacity(clips.len());
        for (clip_index, clip) in clips.iter().enumerate() {
            let number = clip_index + 1;
            let origin = clip.start.max(0.0);
            if !clip.start.is_finite() || !clip.end.is_finite() || clip.end <= origin {
                return Err(Error::Duration(number));
            }
            if ![clip.trim_start, clip.trim_end]
                .iter()
                .all(|v| v.is_finite() && *v >= 0.0)
            {
                return Err(Error::Trim(number));
            }
            let source_start = origin + clip.trim_start;
            let source_end = clip.end - clip.trim_end;
            let length = source_end - source_start;
            if !length.is_finite() || source_start + 1.0 / f64::from(fps) <= source_start {
                return Err(Error::Duration(number));
            }
            if length < MIN_SEGMENT_SECONDS {
                return Err(Error::TooShort(number));
            }
            let caption = if options.captions.is_some() {
                if clip
                    .caption
                    .encode_utf16()
                    .take(MAX_RAW_CAPTION + 1)
                    .count()
                    > MAX_RAW_CAPTION
                {
                    return Err(Error::Caption(number));
                }
                let text = normalize_caption(&clip.caption);
                if text.chars().count() > MAX_CAPTION_LENGTH {
                    return Err(Error::Caption(number));
                }
                text
            } else {
                String::new()
            };
            let frames = (length * f64::from(fps)).round() as u64;
            let first_frame = next_frame;
            next_frame = next_frame.saturating_add(frames);
            if next_frame > max_frames {
                // Keep counting the remaining shots for the full duration in
                // the error message, without materializing an oversized plan.
                continue;
            }
            let frame_count = frames as u32;
            let last = number == clips.len();
            let transition = if options.transition == Transition::Fade {
                ((0.4 * f64::from(fps)).round() as u32).min(frame_count / 3)
            } else {
                0
            };
            let fade_out_frames = if !last {
                transition
            } else if options.fade_out {
                fps.min(frame_count / 2)
            } else {
                0
            };
            let segment = Segment {
                clip_index,
                source_start,
                source_end,
                first_frame: first_frame as u32,
                frame_count,
                frame_rate: options.frame_rate,
                fade_in_frames: if clip_index == 0 { 0 } else { transition },
                fade_out_frames,
                caption,
                has_audio: clip.has_audio,
            };
            if segment.frame(frame_count - 1).is_none() {
                return Err(Error::Duration(number));
            }
            segments.push(segment);
        }
        if next_frame > max_frames {
            return Err(Error::TooLong(next_frame.div_ceil(u64::from(fps))));
        }
        let frame_count = next_frame as u32;
        let (width, height) = options.output_size();
        Ok(Self {
            width,
            height,
            frame_rate: options.frame_rate,
            fit: options.fit,
            captions: options.captions,
            frame_count,
            duration: f64::from(frame_count) / f64::from(fps),
            segments,
        })
    }

    pub fn audio_frames(&self) -> u64 {
        u64::from(self.frame_count) * u64::from(self.frame_rate.samples_per_frame())
    }

    /// Frame indices and PTS are global, while source timestamps reset at a cut.
    pub fn frame(&self, index: u32) -> Option<Frame> {
        let next = self.segments.partition_point(|s| s.first_frame <= index);
        let segment = self.segments.get(next.checked_sub(1)?)?;
        segment.frame(index.checked_sub(segment.first_frame)?)
    }

    pub fn needs_audio(&self, clip_gain: f64, music_gain: Option<f64>) -> Result<bool, Error> {
        if !(0.0..=1.0).contains(&clip_gain)
            || music_gain.is_some_and(|n| !(0.0..=1.0).contains(&n))
        {
            return Err(Error::Gain);
        }
        Ok(music_gain.is_some() || (clip_gain > 0.0 && self.segments.iter().any(|s| s.has_audio)))
    }
}

const MAX_RAW_CAPTION: usize = MAX_CAPTION_LENGTH * 5;

fn check_clip_count(count: usize) -> Result<(), Error> {
    match count {
        0 => Err(Error::Empty),
        1..=MAX_CLIPS => Ok(()),
        _ => Err(Error::TooMany),
    }
}

pub fn format_duration(seconds: f64) -> String {
    if !seconds.is_finite() {
        return "时长未知".into();
    }
    let seconds = seconds.max(0.0).round() as u64;
    if seconds >= 3600 {
        format!("{} 小时 {} 分钟", seconds / 3600, seconds % 3600 / 60)
    } else if seconds >= 60 {
        format!("{} 分 {} 秒", seconds / 60, seconds % 60)
    } else {
        format!("{seconds} 秒")
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    Empty,
    TooMany,
    Duration(usize),
    Trim(usize),
    TooShort(usize),
    Caption(usize),
    TooLong(u64),
    Frame,
    Dimensions,
    TextMetrics,
    Gain,
    CodecList,
    VideoEncoder,
    AudioEncoder,
    EmptyClip(usize),
    ClipBytes(usize),
    TotalBytes(u64),
    MusicBytes,
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Empty => f.write_str("至少需要一段片段才能合成成片"),
            Self::TooMany => write!(f, "一次最多拼 {MAX_CLIPS} 段片段"),
            Self::Duration(n) => write!(f, "第 {n} 段片段的时长无法读取"),
            Self::Trim(n) => write!(f, "第 {n} 段的裁剪时间无效"),
            Self::TooShort(n) => write!(
                f,
                "第 {n} 段裁剪首尾后不足 {MIN_SEGMENT_SECONDS} 秒，无法使用"
            ),
            Self::Caption(n) => write!(f, "第 {n} 段的字幕过长，最多 {MAX_CAPTION_LENGTH} 个字"),
            Self::TooLong(seconds) => write!(
                f,
                "成片最长 10 分钟，现在是 {}",
                format_duration(*seconds as f64)
            ),
            Self::Frame => f.write_str("视频帧编号或时间戳无效"),
            Self::Dimensions => f.write_str("视频画面尺寸无效"),
            Self::TextMetrics => f.write_str("无法测量字幕宽度，请检查所选字体"),
            Self::Gain => f.write_str("音量应在 0 到 1 之间"),
            Self::CodecList => f.write_str("请选择至少一种可用的编码格式"),
            Self::VideoEncoder => f.write_str("本机系统没有可用的视频编码器，无法导出视频"),
            Self::AudioEncoder => f.write_str("本机系统没有可用的音频编码器，无法导出带声音的视频"),
            Self::EmptyClip(n) => write!(f, "第 {n} 段片段是空的"),
            Self::ClipBytes(n) => write!(f, "第 {n} 段片段过大，单段最大 512 MB"),
            Self::TotalBytes(bytes) => {
                let mib = bytes / (1024 * 1024);
                if mib == 1024 {
                    f.write_str("片段总大小超过 1 GB，请减少片段后再合成")
                } else {
                    write!(f, "片段总大小超过 {mib} MB，请减少片段后再合成")
                }
            }
            Self::MusicBytes => {
                f.write_str("该歌曲无法读取，请更换配乐后重试（支持 MP3、M4A、WAV、OGG）")
            }
        }
    }
}

impl std::error::Error for Error {}
