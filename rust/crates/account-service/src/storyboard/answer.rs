use super::{
    MAX_CAPTION, MAX_PROMPT, MAX_TITLE, StoryboardError, StoryboardPlan, StoryboardRequest,
    StoryboardShot, StreamError, space,
};
use crate::chat_stream::OUTPUT_BYTES;
use serde_json::Value;

// The UI limits are UTF-16 lengths. Collapse whitespace before cutting, but
// never emit a dangling half of a supplementary character at the boundary.
fn clean(value: &str, limit: usize) -> String {
    let mut output = String::new();
    let mut remaining = limit;
    let mut gap = false;
    for c in value.chars() {
        if c.is_ascii_control() || space(c) {
            gap = !output.is_empty();
            continue;
        }
        let units = c.len_utf16() + usize::from(gap);
        if units > remaining {
            break;
        }
        if gap {
            output.push(' ');
            gap = false;
        }
        output.push(c);
        remaining -= units;
    }
    output
}

fn object(text: &str) -> Option<Value> {
    let candidate = text
        .split_once("```")
        .and_then(|(_, rest)| rest.split_once("```"))
        .map_or(text, |(body, _)| body);
    let json = candidate.get(candidate.find('{')?..=candidate.rfind('}')?)?;
    serde_json::from_str(json).ok()
}

/// Parse only the final assistant text, never an intermediate stream prefix.
pub fn parse(text: &str, request: &StoryboardRequest) -> Result<StoryboardPlan, StoryboardError> {
    request.validate()?;
    if text.len() > OUTPUT_BYTES {
        return Err(StoryboardError::Stream(StreamError::OutputLimit));
    }
    let invalid = StoryboardError::Unreadable;
    let raw = object(text).ok_or(invalid)?;
    let entries = raw["shots"].as_array().ok_or(invalid)?;
    let mut shots = Vec::with_capacity(usize::from(request.shot_count));
    for entry in entries.iter().take(usize::from(request.shot_count)) {
        let prompt = clean(entry["prompt"].as_str().ok_or(invalid)?, MAX_PROMPT);
        if prompt.is_empty() {
            return Err(invalid);
        }
        let caption = entry["caption"]
            .as_str()
            .filter(|_| request.captions)
            .map(|s| clean(s, MAX_CAPTION))
            .filter(|s| !s.is_empty());
        shots.push(StoryboardShot { prompt, caption });
    }
    if shots.is_empty() {
        return Err(invalid);
    }
    let title = raw["title"]
        .as_str()
        .map(|s| clean(s, MAX_TITLE))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| clean(&request.idea, 12));
    Ok(StoryboardPlan { title, shots })
}

/// A local editing sample. It has no account handle and cannot send a request.
pub fn preview(request: &StoryboardRequest) -> Result<StoryboardPlan, StoryboardError> {
    request.validate()?;
    let framing = request.framing()?;
    let title = clean(&request.idea, 12);
    let idea = clean(&request.idea, MAX_PROMPT);
    let details = [
        "从侧面跟随主体，让背景缓慢掠过。",
        "切到近景，捕捉动作开始时的细节。",
        "从低处向上摇镜，带出周围环境。",
        "越过前景，缓慢推进到主体。",
        "从正上方俯拍，一条运动轨迹穿过画面。",
        "固定机位，焦点从前景移向主体。",
        "贴近地面跟拍，让主体穿过一片光影。",
        "绕到主体另一侧，动作保持连贯。",
        "用特写定格动作中的关键瞬间。",
        "平视拍摄，镜头随主体缓缓停下。",
    ];
    let mut shots = Vec::with_capacity(usize::from(request.shot_count));
    for i in 0..request.shot_count {
        let camera = if i == 0 {
            "从全景缓慢推近，让主体进入画面。"
        } else if i + 1 == request.shot_count {
            "镜头缓缓拉远，留出片刻静止的远景收尾。"
        } else {
            details[usize::from(i - 1)]
        };
        let prompt = clean(
            &format!("{framing}，{} 秒。{camera}{idea}", request.seconds_per_shot),
            MAX_PROMPT,
        );
        let caption = request.captions.then(|| title.clone());
        shots.push(StoryboardShot { prompt, caption });
    }
    Ok(StoryboardPlan { title, shots })
}
