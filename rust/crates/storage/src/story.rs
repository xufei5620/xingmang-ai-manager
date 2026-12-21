//! Video studio projects. Only references to owned media are stored here.
//! A reference identifies a candidate asset, never a path or a grant of access.

mod compose;
mod edit;
#[cfg(test)]
mod tests;
mod wire;

use serde::Serialize;
use std::fmt;
use xingmang_account_core::video::{self, Aspect, ChatSettings};
pub use xingmang_media::timeline::{Side as TrimSide, TRIM_CHOICES};

pub const MAX_SHOTS: usize = 12;
pub const MAX_IDEA_LENGTH: usize = 2_000;
pub const MAX_PROMPT_LENGTH: usize = video::CHAT_PROMPT_LIMIT;
pub const MAX_CAPTION_LENGTH: usize = 60;
pub const MAX_TITLE_LENGTH: usize = 40;
pub const SHOT_COUNTS: [u8; 9] = [1, 2, 3, 4, 5, 6, 8, 10, 12];
pub const SECONDS_CHOICES: [u8; 8] = [3, 4, 5, 6, 8, 10, 12, 15];
pub const ASPECTS: [&str; 3] = ["16:9", "9:16", "1:1"];
pub const RESOLUTIONS: [u16; 3] = [480, 720, 1080];
pub const FITS: [&str; 2] = ["cover", "contain"];
pub const TRANSITIONS: [&str; 2] = ["cut", "fade"];
pub const CAPTION_SIZES: [&str; 3] = ["small", "medium", "large"];
pub const CAPTION_POSITIONS: [&str; 3] = ["bottom", "middle", "top"];
pub const CLIP_SOUNDS: [&str; 3] = ["normal", "quiet", "off"];
pub const UNCONFIRMED_MESSAGE: &str = "视频提交结果不明确，服务端可能已创建任务，请勿立即重复提交";

#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub idea: String,
    pub shot_count: u8,
    pub seconds_per_shot: u8,
    pub aspect: String,
    pub captions: bool,
    pub text_model: String,
    pub text_group: String,
    pub video_model: String,
    pub video_group: String,
    pub image_model: String,
    pub image_group: String,
    pub resolution: u16,
    pub fit: String,
    pub transition: String,
    pub fade_out: bool,
    pub caption_size: String,
    pub caption_position: String,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            idea: String::new(),
            shot_count: 4,
            seconds_per_shot: 6,
            aspect: "9:16".into(),
            captions: true,
            text_model: String::new(),
            text_group: String::new(),
            video_model: String::new(),
            video_group: String::new(),
            image_model: String::new(),
            image_group: String::new(),
            resolution: 720,
            fit: "cover".into(),
            transition: "cut".into(),
            fade_out: false,
            caption_size: "medium".into(),
            caption_position: "bottom".into(),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Clip {
    pub asset_id: String,
    pub thumbnail_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_seconds: Option<f64>,
}

impl Clip {
    pub fn new(asset_id: impl Into<String>) -> Self {
        let asset_id = asset_id.into();
        Self {
            thumbnail_url: format!("xingmang-asset://thumb/v2/video/{asset_id}"),
            asset_id,
            ..Self::default()
        }
    }
}

impl From<&crate::video_library::VideoAsset> for Clip {
    fn from(asset: &crate::video_library::VideoAsset) -> Self {
        Self {
            width: asset.width,
            height: asset.height,
            duration_seconds: asset
                .duration_ms
                .filter(|&ms| ms > 0)
                .map(|ms| ms as f64 / 1000.0),
            ..Self::new(&asset.id)
        }
    }
}

impl From<&crate::video_tasks::FinishedVideo> for Clip {
    fn from(asset: &crate::video_tasks::FinishedVideo) -> Self {
        Self {
            width: asset.width,
            height: asset.height,
            duration_seconds: asset.duration_seconds,
            ..Self::new(&asset.asset_id)
        }
    }
}

#[derive(Clone, Default, PartialEq)]
pub struct ClipSource {
    pub prompt: String,
    pub clip: Clip,
    pub image_asset_id: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShotImage {
    pub asset_id: String,
    #[serde(skip)]
    pub url: String,
}

impl ShotImage {
    pub fn new(asset_id: &str) -> Option<Self> {
        valid_asset_id(asset_id).then(|| Self {
            asset_id: asset_id.into(),
            url: format!("xingmang-asset://image/{asset_id}"),
        })
    }
}

#[derive(Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Music {
    pub asset_id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_seconds: Option<f64>,
    pub clip_sound: String,
}

impl Default for Music {
    fn default() -> Self {
        Self {
            asset_id: String::new(),
            name: String::new(),
            duration_seconds: None,
            clip_sound: "quiet".into(),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum ShotStatus {
    #[default]
    Idle,
    Queued,
    Generating,
    Done,
    Failed,
}

#[derive(Clone, Default, Eq, PartialEq)]
pub struct DrawDownload {
    pub request_id: String,
    pub offered: bool,
    pub busy: bool,
    pub note: Option<String>,
}

#[derive(Clone, Default, PartialEq)]
pub struct Shot {
    pub id: String,
    pub prompt: String,
    pub caption: String,
    pub image: Option<ShotImage>,
    pub seconds: Option<u8>,
    pub clip: Option<Clip>,
    pub borrowed: bool,
    pub trim_start: f64,
    pub trim_end: f64,
    pub request_id: Option<String>,
    pub unconfirmed: bool,
    pub unrecorded: bool,

    // Local progress and error text must never survive a restart. See wire.rs.
    pub drawing: Option<String>,
    pub draw_error: Option<String>,
    pub draw_download: Option<DrawDownload>,
    pub status: ShotStatus,
    pub stage: Option<String>,
    pub progress: Option<u8>,
    pub delayed: bool,
    pub error: Option<String>,
}

#[derive(Clone, PartialEq, Serialize)]
pub struct Project {
    pub version: u8,
    pub settings: Settings,
    pub title: String,
    pub shots: Vec<Shot>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub music: Option<Music>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exported: Option<Clip>,
}

impl Default for Project {
    fn default() -> Self {
        Self::new(Settings::default())
    }
}

// Draft text and temporary error details may be private, including in debug output.
impl fmt::Debug for Project {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Project")
            .field("shots", &self.shots.len())
            .field("exported", &self.exported.is_some())
            .finish_non_exhaustive()
    }
}

impl fmt::Debug for Shot {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Shot")
            .field("status", &self.status)
            .finish_non_exhaustive()
    }
}

impl fmt::Debug for ClipSource {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ClipSource").finish_non_exhaustive()
    }
}

impl fmt::Debug for DrawDownload {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DrawDownload")
            .field("offered", &self.offered)
            .finish_non_exhaustive()
    }
}

impl fmt::Debug for Settings {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Settings")
            .field("shot_count", &self.shot_count)
            .finish_non_exhaustive()
    }
}

impl fmt::Debug for Music {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Music")
            .field("duration", &self.duration_seconds)
            .finish_non_exhaustive()
    }
}

impl Project {
    pub fn new(settings: Settings) -> Self {
        Self {
            version: 1,
            settings,
            title: String::new(),
            shots: Vec::new(),
            music: None,
            exported: None,
        }
    }

    pub fn is_empty(&self) -> bool {
        trim(&self.settings.idea).is_empty() && self.shots.is_empty()
    }

    pub fn draft_name(&self) -> String {
        let title = trim(&self.title);
        if !title.is_empty() {
            return title.into();
        }
        let idea = plain_text(&self.settings.idea)
            .split(js_space)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        if idea.is_empty() {
            "未命名视频".into()
        } else if idea.encode_utf16().count() > 24 {
            format!("{}…", limited(&idea, 24))
        } else {
            idea
        }
    }

    pub fn draft_progress(&self) -> String {
        let count = self.shots.len();
        if count == 0 {
            "尚未编写分镜".into()
        } else if self.exported.is_some() {
            format!("已合成 · {count} 个镜头")
        } else {
            let made = self.shots.iter().filter(|s| s.clip.is_some()).count();
            format!("{count} 个镜头 · 已生成 {made} 段")
        }
    }
}

impl Shot {
    pub fn new(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            ..Self::default()
        }
    }

    pub fn is_busy(&self) -> bool {
        matches!(self.status, ShotStatus::Queued | ShotStatus::Generating)
    }

    pub fn is_drawing(&self) -> bool {
        self.drawing.is_some()
    }

    pub fn seconds(&self, settings: &Settings) -> u8 {
        let seconds = self.seconds.unwrap_or(settings.seconds_per_shot);
        if settings.video_model.is_empty() {
            seconds
        } else {
            clamp_seconds(seconds, &settings.video_model)
        }
    }

    pub fn problem(&self, index: usize) -> Option<String> {
        let number = index.saturating_add(1);
        if plain_text(&self.prompt).is_empty() {
            Some(format!("第 {number} 个镜头尚未填写画面描述"))
        } else if self.prompt.encode_utf16().count() > MAX_PROMPT_LENGTH {
            Some(format!(
                "第 {number} 个镜头的画面描述过长，请删减至 {MAX_PROMPT_LENGTH} 个字以内"
            ))
        } else {
            None
        }
    }

    pub fn clip_request(
        &self,
        settings: &Settings,
        request_id: &str,
    ) -> Result<video::Request, String> {
        if !valid_id(request_id) {
            return Err("视频请求编号无效".into());
        }
        if self.prompt.encode_utf16().count() > MAX_PROMPT_LENGTH {
            return Err(format!("画面描述最多 {MAX_PROMPT_LENGTH} 个字"));
        }
        let aspect = Aspect::variants()
            .iter()
            .copied()
            .find(|a| a.ratio() == settings.aspect)
            .ok_or("不支持该画面比例")?;
        let images = self
            .image
            .as_ref()
            .map_or(&[][..], |image| std::slice::from_ref(&image.asset_id));
        video::Request::chat(
            request_id,
            &settings.video_group,
            &settings.video_model,
            &plain_text(&self.prompt),
            ChatSettings {
                aspect,
                seconds: self.seconds(settings),
            },
            images,
            0,
        )
        .map_err(|error| error.to_string())
    }
}

// A draft without a selected model can still be edited. Submission separately
// requires a supported model via video::Request::chat.
fn choices(model: &str) -> &'static [u8] {
    match video::chat_seconds_choices(model) {
        [] => &SECONDS_CHOICES,
        choices => choices,
    }
}

pub fn seconds_choices(model: &str) -> Vec<u8> {
    choices(model).to_vec()
}

pub fn clamp_seconds(seconds: u8, model: &str) -> u8 {
    choices(model)
        .iter()
        .copied()
        .min_by_key(|x| x.abs_diff(seconds))
        .unwrap_or(seconds)
}

fn valid_asset_id(s: &str) -> bool {
    s.len() == 43
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

pub fn valid_id(s: &str) -> bool {
    (1..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

fn trim(text: &str) -> &str {
    text.trim_matches(js_space)
}

pub fn plain_text(text: &str) -> String {
    let cleaned: String = text
        .chars()
        .filter(|c| !c.is_ascii_control() || matches!(c, '\t' | '\r' | '\n'))
        .collect();
    trim(&cleaned).into()
}

// Legacy limits are JavaScript string lengths. Keep whole Unicode scalars
// when the final character would straddle the UTF-16 boundary.
fn limited(text: &str, max: usize) -> String {
    let mut remaining = max;
    text.chars()
        .take_while(|c| {
            if c.len_utf16() > remaining {
                return false;
            }
            remaining -= c.len_utf16();
            true
        })
        .collect()
}
