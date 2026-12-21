//! Name and visibility rules from ai-chat-protocol.ts, ai-image-model-catalog.ts
//! and features/chat/state.ts. Unknown text models remain selectable. Unknown
//! video transports must never fall through to a paid text request.
use super::Mode;
use std::collections::HashSet;

pub(super) const TEXT_DEFAULT: &str = "gpt-5.6-sol";
pub(super) const IMAGE_ORDER: &[&str] = &[
    "gpt-image-2.6-flare",
    "gpt-image-2.5-flare",
    "gpt-image-2",
    "gpt-image-2.6-sunburst",
    "gpt-image-2.5-sunburst",
    "gemini-3.1-flash-image",
    "jimeng_high_aes_general_v21_L",
    "grok-imagine-image-2.0",
    "grok-imagine-image-quality",
    "grok-imagine-image",
    "grok-imagine-video-1.5",
    "grok-imagine-video",
    "minimax-h3-base",
    "minimax-h3-fast",
    "minimax-h3-mini",
];

impl Mode {
    pub(super) fn defaults(self) -> &'static [&'static str] {
        match self {
            Self::Text => &[TEXT_DEFAULT],
            Self::Image => &IMAGE_ORDER[..3],
            Self::Video => &IMAGE_ORDER[10..],
        }
    }
}

pub(super) fn identifier(value: &str) -> Option<&str> {
    let id = value.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    (!id.is_empty()
        && id.encode_utf16().count() <= 128
        && !id.bytes().any(|b| b.is_ascii_control()))
    .then_some(id)
}

pub(super) struct Model {
    pub id: String,
    pub mode: Mode,
    pub vendor: &'static str,
    pub alias: Option<Alias>,
}

pub(super) fn models(raw: Vec<String>, video: bool) -> Vec<Model> {
    let mut seen = HashSet::new();
    raw.iter()
        .filter_map(|id| {
            let id = identifier(id)?;
            if !seen.insert(id) {
                return None;
            }
            let name = id.to_ascii_lowercase();
            let mode = classify(id, &name)?;
            if mode == Mode::Video && !video {
                return None;
            }
            Some(Model {
                id: id.to_owned(),
                mode,
                vendor: vendor(&name),
                alias: alias(&name),
            })
        })
        .collect()
}

fn suffix(s: &str) -> bool {
    s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

fn versioned(s: &str, prefix: &str) -> bool {
    s.strip_prefix(prefix)
        .is_some_and(|tail| tail.is_empty() || tail.strip_prefix('-').is_some_and(suffix))
}

/// All separator strings are ASCII, so the next byte is a UTF-8 boundary.
fn segments<'a>(s: &'a str, separators: &'a str) -> impl Iterator<Item = &'a str> {
    std::iter::once(s).chain(
        s.char_indices()
            .filter(move |&(_, c)| separators.contains(c))
            .map(|(i, _)| &s[i + 1..]),
    )
}

fn token(s: &str, prefix: &str, separators: &str, digits: bool) -> bool {
    s.strip_prefix(prefix).is_some_and(|rest| {
        rest.chars()
            .next()
            .is_none_or(|c| separators.contains(c) || (digits && c.is_ascii_digit()))
    })
}

fn looks_like_video(s: &str) -> bool {
    if s.strip_prefix("minimax-h")
        .is_some_and(|r| r.starts_with(|c: char| c.is_ascii_digit()))
    {
        return true;
    }
    segments(s, "-_./").any(|part| {
        token(part, "sora", "", true)
            || token(part, "sora-", "", true)
            || [
                "video", "veo", "kling", "vidu", "seedance", "hailuo", "t2v", "i2v",
            ]
            .iter()
            .any(|word| token(part, word, "-_./", true))
    })
}

fn gemini_image(s: &str) -> bool {
    let short = |value: &str| value.len() <= 64 && suffix(value);
    let family = s.strip_prefix("gemini-").unwrap_or(s);
    if family == "nano-banana" || family.strip_prefix("nano-banana-").is_some_and(short) {
        return true;
    }
    s.strip_prefix("gemini-").is_some_and(|name| {
        name.match_indices("-image").any(|(i, _)| {
            let tail = &name[i + "-image".len()..];
            short(&name[..i]) && (tail.is_empty() || tail.strip_prefix('-').is_some_and(short))
        })
    })
}

fn wan_image(s: &str) -> bool {
    let Some(version) = s
        .strip_prefix("wan")
        .and_then(|tail| tail.split_once("-t2i"))
    else {
        return false;
    };
    let number = version.0.strip_prefix('x').unwrap_or(version.0);
    number.matches('.').count() <= 1
        && number
            .split('.')
            .all(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
        && token(version.1, "", "-_.", false)
}

fn images_api(s: &str) -> bool {
    if segments(s, "-_.").any(|part| token(part, "edit", "-_.", true)) {
        return false;
    }
    token(s, "dall-e", "-", false)
        || s.starts_with("imagen-")
        || wan_image(s)
        || segments(s, "/")
            .any(|p| token(p, "qwen-image", "-_.", false) || token(p, "z-image", "-_.", false))
        || segments(s, "/_-")
            .any(|p| token(p, "flux", "-.", false) || token(p, "seedream", "-_.", true))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ImageFamily {
    Gpt,
    Gemini,
    Jimeng,
    Grok,
    Other,
}

enum Kind {
    Text,
    Image(ImageFamily),
    Video,
}

/// Only visible image models have a family. A provider-like prefix on a
/// generic Images API identifier never grants edit or mask capabilities.
pub fn image_family(id: &str) -> Option<ImageFamily> {
    let id = identifier(id)?;
    match kind(id, &id.to_ascii_lowercase())? {
        Kind::Image(family) => Some(family),
        _ => None,
    }
}

pub(super) fn classify(id: &str, lower: &str) -> Option<Mode> {
    Some(match kind(id, lower)? {
        Kind::Text => Mode::Text,
        Kind::Image(_) => Mode::Image,
        Kind::Video => Mode::Video,
    })
}

fn kind(id: &str, lower: &str) -> Option<Kind> {
    if id == "gpt-image-2-2026-04-21" {
        return None;
    }
    if versioned(lower, "grok-imagine-video")
        || matches!(
            id,
            "minimax-h3-mini" | "minimax-h3-fast" | "minimax-h3-base"
        )
    {
        return Some(Kind::Video);
    }
    if lower.strip_prefix("gpt-image-").is_some_and(suffix) {
        return Some(Kind::Image(ImageFamily::Gpt));
    }
    if lower
        .strip_prefix("jimeng_")
        .is_some_and(|r| suffix(r) && !r.contains(['.', '-']))
    {
        return Some(Kind::Image(ImageFamily::Jimeng));
    }
    if versioned(lower, "grok-imagine-image") {
        return Some(Kind::Image(ImageFamily::Grok));
    }
    if looks_like_video(lower) {
        return None;
    }
    Some(if gemini_image(lower) {
        Kind::Image(ImageFamily::Gemini)
    } else if images_api(lower) {
        Kind::Image(ImageFamily::Other)
    } else {
        Kind::Text
    })
}

pub(super) const VENDORS: &[(&str, &[&str])] = &[
    ("OpenAI", &["gpt", "chatgpt", "codex", "dall-e", "sora"]),
    ("Claude", &["claude"]),
    ("Gemini", &["gemini", "imagen", "veo", "nano-banana"]),
    ("Grok", &["grok"]),
    ("DeepSeek", &["deepseek"]),
    ("通义千问", &["qwen", "qwq", "qvq"]),
    ("智谱 GLM", &["chatglm", "glm", "zhipu", "cogview"]),
    ("Kimi", &["kimi", "moonshot"]),
    ("MiniMax", &["minimax", "abab", "hailuo"]),
    ("即梦", &["jimeng"]),
    ("其他", &[""]),
];

fn vendor(name: &str) -> &'static str {
    if name.starts_with('o') && name.as_bytes().get(1).is_some_and(u8::is_ascii_digit) {
        return "OpenAI";
    }
    VENDORS
        .iter()
        .find(|(_, prefixes)| prefixes.iter().any(|p| name.starts_with(p)))
        .map_or("其他", |(label, _)| label)
}

#[derive(Clone, Copy)]
pub(super) struct Alias {
    pub label: &'static str,
    pub order: usize,
    pub rank: u8,
}

pub(super) fn alias(name: &str) -> Option<Alias> {
    const ALIASES: &[(&str, &str, &str)] = &[
        ("Nano Banana 3", "nano-banana-3", "gemini-nano-banana-3"),
        (
            "Nano Banana 2.1",
            "nano-banana-2.1",
            "gemini-nano-banana-2.1",
        ),
        (
            "Nano Banana 2 Lite",
            "nano-banana-2-lite",
            "gemini-3.1-flash-lite-image",
        ),
        ("Nano Banana 2", "nano-banana-2", "gemini-3.1-flash-image"),
        ("Nano Banana Pro", "nano-banana-pro", "gemini-3-pro-image"),
        ("Nano Banana", "nano-banana", "gemini-2.5-flash-image"),
    ];
    ALIASES
        .iter()
        .enumerate()
        .find_map(|(order, &(label, short, official))| {
            let rank = if name == short {
                0
            } else if name == official {
                1
            } else if official.ends_with("-image")
                && name.strip_suffix("-preview") == Some(official)
            {
                2
            } else {
                return None;
            };
            Some(Alias { label, order, rank })
        })
}

/// The default text model has lineage gpt-sol. Each numeric part contributes
/// version components, while longer integer parts are snapshot dates.
pub(super) fn sol_version(id: &str) -> Option<Vec<u16>> {
    let mut family = Vec::new();
    let mut version = Vec::new();
    for part in id.split(['-', '_']) {
        if part
            .split('.')
            .all(|n| (1..=4).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_digit()))
        {
            for n in part.split('.') {
                version.push(n.parse().ok()?);
            }
        } else if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            family.push(part);
        }
    }
    (family.len() == 2
        && family[0].eq_ignore_ascii_case("gpt")
        && family[1].eq_ignore_ascii_case("sol"))
    .then_some(version)
}
