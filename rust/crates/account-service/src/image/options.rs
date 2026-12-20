use super::{Picture, Problem};
use crate::provision::decode::label;
use xingmang_account_core::chat_models::{Mode, model_mode};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Family {
    Gpt,
    Gemini,
    Jimeng,
    Grok,
    Other,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SizePolicy {
    Divisible { min: u32, max: u32, divisor: u32 },
    Presets(&'static [&'static str]),
    Auto,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Quality {
    #[default]
    Low,
    Medium,
    High,
    Auto,
}

impl Quality {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Auto => "auto",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Resolution {
    #[default]
    K1,
    K2,
    K4,
}

impl Resolution {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::K1 => "1K",
            Self::K2 => "2K",
            Self::K4 => "4K",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Capability {
    pub family: Family,
    pub supports_edits: bool,
    pub supports_mask: bool,
    pub sizes: SizePolicy,
    pub qualities: &'static [Quality],
    pub resolutions: &'static [Resolution],
}

pub const PRESETS: &[&str] = &[
    "1024x1024",
    "1536x1152",
    "1152x1536",
    "1280x720",
    "720x1280",
    "1536x1024",
    "1024x1536",
    "1280x1024",
    "1024x1280",
    "1792x768",
];

// Preserve the relay's per-preset pixel choices. Rounding the same ratios
// algebraically yields different values for several of the 2K presets.
const TIERS: [(&str, &str, &str); 10] = [
    ("1:1", "2048x2048", "4096x4096"),
    ("4:3", "2048x1536", "4096x3072"),
    ("3:4", "1536x2048", "3072x4096"),
    ("16:9", "1920x1088", "3840x2160"),
    ("9:16", "1088x1920", "2160x3840"),
    ("3:2", "2048x1360", "4096x2736"),
    ("2:3", "1360x2048", "2736x4096"),
    ("5:4", "2048x1648", "4096x3280"),
    ("4:5", "1648x2048", "3280x4096"),
    ("21:9", "2048x880", "4096x1760"),
];

pub fn capability(model: &str) -> Option<Capability> {
    if !identifier(model, 128) || model_mode(model) != Some(Mode::Image) {
        return None;
    }
    let name = model.to_ascii_lowercase();
    let family = if name.starts_with("gpt-image-") {
        Family::Gpt
    } else if name.starts_with("jimeng_") {
        Family::Jimeng
    } else if name.starts_with("grok-imagine-image") {
        Family::Grok
    } else if name.starts_with("nano-banana") || name.starts_with("gemini-") && is_gemini(&name) {
        Family::Gemini
    } else {
        Family::Other
    };
    let legacy = name == "nano-banana"
        || ["gemini-1.", "gemini-1-", "gemini-2.", "gemini-2-"]
            .iter()
            .any(|p| name.starts_with(p));
    Some(Capability {
        family,
        supports_edits: matches!(family, Family::Gpt | Family::Grok | Family::Gemini),
        supports_mask: model == "gpt-image-2",
        sizes: match family {
            Family::Gpt | Family::Jimeng => SizePolicy::Divisible {
                min: 256,
                max: if family == Family::Gpt { 4096 } else { 1024 },
                divisor: 16,
            },
            Family::Gemini => SizePolicy::Presets(PRESETS),
            Family::Grok | Family::Other => SizePolicy::Auto,
        },
        qualities: if family == Family::Gpt {
            &[Quality::Low, Quality::Medium, Quality::High, Quality::Auto]
        } else {
            &[]
        },
        resolutions: if family == Family::Gpt || (family == Family::Gemini && !legacy) {
            &[Resolution::K1, Resolution::K2, Resolution::K4]
        } else {
            &[Resolution::K1]
        },
    })
}

fn is_gemini(name: &str) -> bool {
    // A generic provider identifier may itself contain "gemini-", e.g.
    // gemini-flux. Only actual Gemini image IDs use Chat Completions.
    name.starts_with("gemini-nano-banana") || (name.contains("-image") && !name.contains('/'))
}

fn identifier(value: &str, max: usize) -> bool {
    label(value, max) && value.trim() == value && !value.contains("://")
}

pub(super) fn valid_id(value: &str) -> bool {
    value.len() == 43
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

/// Exactly one paid request. Empty sources select generation. A mask has
/// to be a validated in-memory PNG, never a path supplied by a document.
#[derive(Clone, Default)]
pub struct Request {
    pub request_id: String,
    pub group: String,
    pub model: String,
    pub prompt: String,
    pub size: Option<String>,
    pub quality: Option<Quality>,
    pub resolution: Option<Resolution>,
    pub sources: Vec<String>,
    pub mask: Option<Picture>,
}

impl Request {
    pub fn validate(&self) -> Result<(), Problem> {
        if !identifier(&self.request_id, 160) || !identifier(&self.group, 128) {
            return Err(Problem::Identifier);
        }
        if self
            .prompt
            .trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
            .is_empty()
            || self.prompt.encode_utf16().take(40_001).count() > 40_000
            || self
                .prompt
                .bytes()
                .any(|b| b.is_ascii_control() && !matches!(b, b'\t' | b'\n' | b'\r'))
        {
            return Err(Problem::Prompt);
        }
        let cap = capability(&self.model).ok_or(Problem::Model)?;
        if self.sources.len() > 4
            || self
                .sources
                .iter()
                .enumerate()
                .any(|(i, id)| !valid_id(id) || self.sources[..i].contains(id))
        {
            return Err(Problem::Source);
        }
        if self.mask.as_ref().is_some_and(|m| {
            !cap.supports_mask
                || self.sources.len() != 1
                || m.mime() != "image/png"
                || m.original().len() >= 4 * 1024 * 1024
                || m.size().0.max(m.size().1) > 4096
        }) {
            return Err(Problem::Mask);
        }
        if !self.sources.is_empty() && !cap.supports_edits {
            return Err(Problem::Edit);
        }
        self.dimensions(cap)?;
        Ok(())
    }

    pub(super) fn dimensions(&self, cap: Capability) -> Result<Dimensions, Problem> {
        let resolution = self.resolution.unwrap_or_default();
        if !cap.resolutions.contains(&resolution) {
            return Err(Problem::Resolution);
        }
        if self.size.as_deref().is_some_and(|s| !label(s, 32)) {
            return Err(Problem::Size(cap.sizes));
        }
        if cap.sizes == SizePolicy::Auto {
            return Ok(Dimensions::Auto);
        }
        let size = self
            .size
            .as_deref()
            .unwrap_or("1024x1024")
            .trim()
            .to_ascii_lowercase();
        let preset = PRESETS.iter().position(|s| *s == size).map(|i| TIERS[i]);
        let SizePolicy::Divisible { min, max, divisor } = cap.sizes else {
            return preset
                .map(|v| Dimensions::Aspect(v.0))
                .ok_or(Problem::Size(cap.sizes));
        };
        let axis = |part: &str| {
            if !(3..=4).contains(&part.len()) || !part.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let n = part.parse::<u32>().ok()?;
            ((min..=max).contains(&n) && n.is_multiple_of(divisor)).then_some(n)
        };
        let (w, h) = size
            .split_once('x')
            .and_then(|(w, h)| Some((axis(w)?, axis(h)?)))
            .ok_or(Problem::Size(cap.sizes))?;
        if cap.family == Family::Jimeng {
            return Ok(Dimensions::Pixels(w, h));
        }
        let version_two = self
            .model
            .to_ascii_lowercase()
            .strip_prefix("gpt-image-2")
            .is_some_and(|tail| tail.is_empty() || tail.starts_with(['.', '-']));
        let value = if !version_two || resolution == Resolution::K1 {
            size
        } else if let Some((_, two, four)) = preset {
            if resolution == Resolution::K2 {
                two
            } else {
                four
            }
            .to_owned()
        } else {
            let target = if resolution == Resolution::K2 {
                2048
            } else {
                4096
            };
            let edge = w.max(h);
            let scale =
                |v: u32| (((v * (target / divisor) + edge / 2) / edge) * divisor).clamp(min, max);
            format!("{}x{}", scale(w), scale(h))
        };
        Ok(Dimensions::Size(value))
    }
}

pub(super) enum Dimensions {
    Auto,
    Pixels(u32, u32),
    Aspect(&'static str),
    Size(String),
}
