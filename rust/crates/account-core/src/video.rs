//! Video parameters for the chat composer and host. The host must still check
//! the exact group, model and asset ownership against the current account.

use crate::chat_models::{Mode, model_mode};
use std::fmt;

pub mod canvas;

#[cfg(test)]
mod tests;

pub const CHAT_PROMPT_LIMIT: usize = 1_500;
pub const GROK_SIZES: &[(u16, u16)] = &[
    (1280, 720),
    (720, 1280),
    (1024, 1024),
    (1024, 768),
    (768, 1024),
];
pub const MINIMAX_MODES: &[&str] = &["t2va", "i2va", "fl2va", "l2va", "ref2va"];
pub const MINIMAX_RESOLUTIONS: &[&str] = &["480p", "720p"];
pub const MINIMAX_RATIOS: &[&str] = &[
    "16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "9:21", "4:5", "5:4",
];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Provider {
    Grok,
    MiniMax,
}

impl Provider {
    pub fn for_model(model: &str) -> Option<Self> {
        if model != trim(model) || model_mode(model) != Some(Mode::Video) {
            return None;
        }
        match model {
            "minimax-h3-mini" | "minimax-h3-fast" | "minimax-h3-base" => Some(Self::MiniMax),
            _ if model.to_ascii_lowercase().starts_with("grok-imagine-video") => Some(Self::Grok),
            _ => None,
        }
    }

    pub fn seconds(self) -> std::ops::RangeInclusive<u8> {
        match self {
            Self::Grok => 1..=15,
            Self::MiniMax => 5..=15,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Aspect {
    #[default]
    Landscape,
    Portrait,
    Square,
}

impl Aspect {
    pub fn variants() -> &'static [Self] {
        &[Self::Landscape, Self::Portrait, Self::Square]
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Landscape => "横屏 16:9",
            Self::Portrait => "竖屏 9:16",
            Self::Square => "方形 1:1",
        }
    }

    pub fn ratio(self) -> &'static str {
        match self {
            Self::Landscape => "16:9",
            Self::Portrait => "9:16",
            Self::Square => "1:1",
        }
    }

    fn dimensions(self) -> (u16, u16) {
        match self {
            Self::Landscape => (1280, 720),
            Self::Portrait => (720, 1280),
            Self::Square => (1024, 1024),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ChatSettings {
    pub seconds: u8,
    pub aspect: Aspect,
}

impl Default for ChatSettings {
    fn default() -> Self {
        Self {
            seconds: 5,
            aspect: Aspect::Landscape,
        }
    }
}

/// The chat picker has fewer choices than the generation endpoint.
pub fn chat_seconds_choices(model: &str) -> &'static [u8] {
    match Provider::for_model(model) {
        Some(Provider::Grok) => &[3, 4, 5, 6, 8, 10, 12, 15],
        Some(Provider::MiniMax) => &[5, 6, 8, 10, 12, 15],
        None => &[],
    }
}

impl ChatSettings {
    pub fn for_model(self, model: &str) -> Self {
        let seconds = chat_seconds_choices(model)
            .iter()
            .copied()
            .min_by_key(|choice| choice.abs_diff(self.seconds))
            .unwrap_or(self.seconds);
        Self { seconds, ..self }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Parameters {
    pub seconds: u8,
    pub width: Option<u16>,
    pub height: Option<u16>,
    pub mode: Option<String>,
    pub resolution: Option<String>,
    pub aspect_ratio: Option<String>,
    pub prompt_optimization: Option<bool>,
}

impl Default for Parameters {
    fn default() -> Self {
        Self {
            seconds: 5,
            width: None,
            height: None,
            mode: None,
            resolution: None,
            aspect_ratio: None,
            prompt_optimization: None,
        }
    }
}

#[derive(Clone, Default, Eq, PartialEq)]
pub struct Request {
    pub request_id: String,
    pub group: String,
    pub model: String,
    pub prompt: String,
    pub params: Parameters,
    pub image_asset_ids: Vec<String>,
    pub video_asset_ids: Vec<String>,
    pub audio_asset_ids: Vec<String>,
}

impl fmt::Debug for Request {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Request")
            .field("provider", &Provider::for_model(&self.model))
            .field("seconds", &self.params.seconds)
            .field("images", &self.image_asset_ids.len())
            .field("videos", &self.video_asset_ids.len())
            .field("audio", &self.audio_asset_ids.len())
            .finish_non_exhaustive()
    }
}

impl Request {
    pub fn chat(
        request_id: &str,
        group: &str,
        model: &str,
        prompt: &str,
        settings: ChatSettings,
        images: &[String],
        file_count: usize,
    ) -> Result<Self, Error> {
        let prompt = trim(prompt);
        if prompt.is_empty() {
            return Err(Error::EmptyPrompt);
        }
        if file_count != 0 {
            return Err(Error::Files);
        }
        if prompt.encode_utf16().count() > CHAT_PROMPT_LIMIT {
            return Err(Error::ChatPromptLimit);
        }
        if images.len() > 1 {
            return Err(Error::StartImageLimit);
        }
        let settings = settings.for_model(model);
        let mut params = Parameters {
            seconds: settings.seconds,
            ..Parameters::default()
        };
        match Provider::for_model(model) {
            Some(Provider::Grok) => {
                let (width, height) = settings.aspect.dimensions();
                params.width = Some(width);
                params.height = Some(height);
            }
            Some(Provider::MiniMax) => {
                params.mode = Some(if images.is_empty() { "t2va" } else { "i2va" }.into());
                params.resolution = Some("720p".into());
                params.aspect_ratio = Some(settings.aspect.ratio().into());
                params.prompt_optimization = Some(false);
            }
            None if !images.is_empty() => return Err(Error::StartImageUnsupported),
            None => return Err(Error::UnsupportedModel),
        }
        let cleaned: String = prompt.chars().filter(|&c| !invalid_control(c)).collect();
        let request = Self {
            request_id: request_id.into(),
            group: group.into(),
            model: model.into(),
            prompt: trim(&cleaned).into(),
            params,
            image_asset_ids: images.to_vec(),
            ..Self::default()
        };
        request.validate()?;
        Ok(request)
    }

    /// The service rechecks the final payload, including imported drafts.
    pub fn validate(&self) -> Result<Provider, Error> {
        if !identifier(&self.request_id, 160) || !identifier(&self.group, 128) {
            return Err(Error::Identifier);
        }
        let provider = Provider::for_model(&self.model).ok_or(Error::UnsupportedModel)?;
        if trim(&self.prompt).is_empty() {
            return Err(Error::EmptyPrompt);
        }
        let limit = match provider {
            Provider::Grok => 40_000,
            Provider::MiniMax => 30_000,
        };
        if self.prompt.encode_utf16().count() > limit || self.prompt.chars().any(invalid_control) {
            return Err(Error::InvalidPrompt);
        }
        if !provider.seconds().contains(&self.params.seconds) {
            return Err(Error::Duration(provider));
        }
        if !self.video_asset_ids.is_empty() {
            return Err(Error::ReferenceVideo);
        }
        let images = self.image_asset_ids.len();
        let audio = self.audio_asset_ids.len();
        match provider {
            Provider::Grok => {
                if images > 1 || audio != 0 {
                    return Err(Error::GrokMedia);
                }
                if self.params.mode.is_some()
                    || self.params.resolution.is_some()
                    || self.params.aspect_ratio.is_some()
                    || self.params.prompt_optimization.is_some()
                {
                    return Err(Error::GrokOptions);
                }
                match (self.params.width, self.params.height) {
                    (None, None) => {}
                    (Some(w), Some(h)) if GROK_SIZES.contains(&(w, h)) => {}
                    _ => return Err(Error::Dimensions),
                }
            }
            Provider::MiniMax => {
                if self.params.width.is_some() || self.params.height.is_some() {
                    return Err(Error::Dimensions);
                }
                if !MINIMAX_RESOLUTIONS
                    .contains(&self.params.resolution.as_deref().unwrap_or("720p"))
                {
                    return Err(Error::Resolution);
                }
                if !MINIMAX_RATIOS.contains(&self.params.aspect_ratio.as_deref().unwrap_or("16:9"))
                {
                    return Err(Error::Ratio);
                }
                if images > 9 || audio > 3 {
                    return Err(Error::MediaLimit);
                }
                match self.params.mode.as_deref() {
                    Some("t2va") if images + audio != 0 => return Err(Error::TextOnly),
                    Some("i2va" | "l2va") if images != 1 || audio != 0 => {
                        return Err(Error::SingleFrame);
                    }
                    Some("fl2va") if images != 2 || audio != 0 => return Err(Error::FramePair),
                    Some("ref2va") if images + audio == 0 => return Err(Error::ReferenceRequired),
                    Some(mode) if MINIMAX_MODES.contains(&mode) => {}
                    _ => return Err(Error::Mode),
                }
            }
        }
        let mut seen = std::collections::HashSet::new();
        for id in self.image_asset_ids.iter().chain(&self.audio_asset_ids) {
            if !asset_id(id) {
                return Err(Error::Asset);
            }
            if !seen.insert(id) {
                return Err(Error::Duplicate);
            }
        }
        Ok(provider)
    }

    /// A per-call price already includes the group multiplier. Duration is descriptive.
    pub fn quote(&self, prices: &[Price], balance_usd: Option<f64>) -> String {
        let usd = prices
            .iter()
            .find(|row| {
                !self.group.is_empty()
                    && !self.model.is_empty()
                    && row.group == self.group
                    && row.model == self.model
            })
            .and_then(|row| row.per_call_usd)
            .filter(|n| n.is_finite() && *n >= 0.0);
        let estimate = match usd {
            Some(n) if n > 0.0 && n < 0.005 => "预计不到 $0.01（估算）".to_owned(),
            Some(n) => format!("预计约 {}（估算）", dollars(n)),
            None => "暂时无法估算费用".to_owned(),
        };
        let mut text = format!(
            "用「{}」生成 1 段、{} 秒，单独计费，{estimate}。",
            self.model, self.params.seconds
        );
        if let Some(balance) = balance_usd.filter(|n| n.is_finite()) {
            text.push_str(&format!("当前余额 {}。", dollars(balance)));
        }
        text
    }
}

#[derive(Clone, Default, PartialEq)]
pub struct Price {
    pub group: String,
    pub model: String,
    /// Already adjusted USD per call, or None for any other billing method.
    pub per_call_usd: Option<f64>,
}

// Match the existing en-US formatter: round decimal ties away from zero and
// put a minus sign before the currency symbol only for visible debt.
pub fn dollars(amount: f64) -> String {
    let value = amount.abs().to_string();
    let (whole, fraction) = value.split_once('.').unwrap_or((&value, ""));
    let mut fraction = fraction.bytes().chain(std::iter::repeat(b'0'));
    let mut digits: Vec<_> = whole.bytes().chain(fraction.by_ref().take(2)).collect();
    if fraction.next().is_some_and(|n| n >= b'5') {
        let mut carry = true;
        for digit in digits.iter_mut().rev() {
            if *digit < b'9' {
                *digit += 1;
                carry = false;
                break;
            }
            *digit = b'0';
        }
        if carry {
            digits.insert(0, b'1');
        }
    }
    let negative = amount < 0.0 && digits.iter().any(|&digit| digit != b'0');
    let mut text = String::from(if negative { "-$" } else { "$" });
    let point = digits.len() - 2;
    for (i, digit) in digits.into_iter().enumerate() {
        if i == point {
            text.push('.');
        } else if i > 0 && i < point && (point - i).is_multiple_of(3) {
            text.push(',');
        }
        text.push(digit as char);
    }
    text
}

fn trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

fn identifier(value: &str, limit: usize) -> bool {
    !value.is_empty()
        && value == trim(value)
        && value.encode_utf16().count() <= limit
        && !value.bytes().any(|byte| byte.is_ascii_control())
}

fn invalid_control(c: char) -> bool {
    c.is_ascii_control() && !matches!(c, '\r' | '\n' | '\t')
}

fn asset_id(value: &str) -> bool {
    value.len() == 43
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    Identifier,
    UnsupportedModel,
    EmptyPrompt,
    InvalidPrompt,
    ChatPromptLimit,
    Files,
    StartImageLimit,
    StartImageUnsupported,
    Duration(Provider),
    Asset,
    Duplicate,
    Dimensions,
    GrokOptions,
    Resolution,
    Ratio,
    Mode,
    ReferenceVideo,
    GrokMedia,
    MediaLimit,
    TextOnly,
    SingleFrame,
    FramePair,
    ReferenceRequired,
    Candidates,
    Protocol,
    AudioSwitch,
    Incompatible(canvas::Field),
    Locked,
    Busy,
    Slot,
    SlotLimit,
    MissingSlot,
    PendingSlot,
    UnexpandedBatch,
}

impl Error {
    pub fn message(self) -> &'static str {
        match self {
            Self::Identifier => "视频请求标识或分组格式错误",
            Self::UnsupportedModel => "当前视频模型不受支持，请更换模型",
            Self::EmptyPrompt => "请先输入消息内容",
            Self::InvalidPrompt => "视频描述包含无效字符或超过模型长度限制",
            Self::ChatPromptLimit => "单条视频描述最多 1500 个字符",
            Self::Files => "生成视频时无法附带文件，请先移除文件，或切换回「智能对话」",
            Self::StartImageLimit => "生成视频仅支持 1 张开头图，请先移除多余的图片",
            Self::StartImageUnsupported => "当前模型不支持以图片生成视频，请更换模型，或先移除图片",
            Self::Duration(Provider::Grok) => "Grok 视频时长需为 1 到 15 秒的整数",
            Self::Duration(Provider::MiniMax) => "MiniMax 视频时长需为 5 到 15 秒的整数",
            Self::Asset => "视频参考素材编号格式错误",
            Self::Duplicate => "视频参考素材不能重复",
            Self::Dimensions => "当前模型不支持此画面尺寸",
            Self::GrokOptions => "Grok 视频不支持保留的生成参数，请核对并重置",
            Self::Resolution => "MiniMax 视频分辨率需为 480p 或 720p",
            Self::Ratio => "MiniMax 视频比例不受支持",
            Self::Mode => "MiniMax 视频模式不正确",
            Self::ReferenceVideo => "当前模型不支持参考视频，请移除参考视频",
            Self::GrokMedia => "Grok 视频最多使用一张参考图片，不支持参考音频",
            Self::MediaLimit => "MiniMax 最多使用 9 张图片和 3 段音频",
            Self::TextOnly => "文生视频模式不接受参考素材",
            Self::SingleFrame => "图生视频或尾帧模式仅接受一张图片",
            Self::FramePair => "首尾帧模式需要且仅接受两张图片",
            Self::ReferenceRequired => "参考素材模式需要至少一张图片或一段音频",
            Self::Candidates => "桌面端一次只能生成一段视频，请先核对视频生成数量",
            Self::Protocol => "桌面端不支持此视频接口，已保留原参数",
            Self::AudioSwitch => "桌面端不支持独立生成音频开关，已保留原参数",
            Self::Incompatible(field) => match field {
                canvas::Field::Duration => "保存的时长与当前视频模型不兼容",
                canvas::Field::Size => "保存的画面尺寸与当前视频模型不兼容",
                canvas::Field::Mode => "保存的生成模式与当前视频模型不兼容",
                canvas::Field::Resolution => "保存的分辨率与当前视频模型不兼容",
                canvas::Field::AspectRatio => "保存的比例与当前视频模型不兼容",
                canvas::Field::PromptOptimization => "当前视频模型不支持提示词优化",
            },
            Self::Locked => "视频节点或所在分组已锁定或禁用",
            Self::Busy => "视频正在排队或生成，请完成或停止后再修改",
            Self::Slot => "视频参考位置无效或重复，请核对连线和批次位置",
            Self::SlotLimit => "视频参考素材最多保存 12 个位置",
            Self::MissingSlot => "已保留缺失的素材位置，请恢复输入或明确移除失效位置",
            Self::PendingSlot => "部分素材尚未就绪，请先完成上游节点或重新选择素材",
            Self::UnexpandedBatch => "整组输出数量尚未确认，请等待上游完成后重试",
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for Error {}
