//! A storyboard is a single confirmed operation on the selected text model.
//! No draft, reasoning text or partial response leaves this service.
use crate::{
    chat::{Chat, Message, Parameters, Problem, Request, Role},
    chat_stream::{CutOff, Event, Outcome, StreamError},
};
use std::sync::atomic::{AtomicBool, Ordering};
use zeroize::Zeroizing;

mod answer;
#[cfg(test)]
mod tests;

pub use answer::{parse, preview};

pub const MAX_IDEA: usize = 2_000;
pub const MAX_SHOTS: u8 = 12;
pub const MAX_SECONDS: u8 = 15;
pub const MAX_PROMPT: usize = 1_500;
pub const MAX_CAPTION: usize = 60;
pub const MAX_TITLE: usize = 40;

#[derive(Clone)]
pub struct StoryboardRequest {
    pub idea: String,
    pub shot_count: u8,
    pub seconds_per_shot: u8,
    pub aspect: String,
    pub captions: bool,
}

#[derive(Clone, PartialEq, Eq)]
#[cfg_attr(test, derive(Debug))]
pub struct StoryboardShot {
    pub prompt: String,
    pub caption: Option<String>,
}

#[derive(Clone, PartialEq, Eq)]
#[cfg_attr(test, derive(Debug))]
pub struct StoryboardPlan {
    pub title: String,
    pub shots: Vec<StoryboardShot>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StoryboardError {
    Idea,
    Aspect,
    ShotCount,
    Seconds,
    Group,
    Model,
    Confirmation,
    Stopped,
    Unreadable,
    CutOff(CutOff),
    Chat(Problem),
    Stream(StreamError),
}

impl StoryboardError {
    pub fn message(self) -> &'static str {
        match self {
            Self::Idea => "想法要写 1 到 2000 个字",
            Self::Aspect => "成片画面比例不受支持",
            Self::ShotCount => "镜头数要在 1 到 12 个之间",
            Self::Seconds => "每个镜头要在 1 到 15 秒之间",
            Self::Group => "分镜分组格式错误",
            Self::Model => "分镜模型格式错误",
            Self::Confirmation => "请先确认编写分镜的费用。格式有误时会再请求一次，最多计费两次。",
            Self::Stopped => "已停止生成分镜",
            Self::Unreadable => {
                "本次 AI 未按格式生成分镜，请将想法描述得更具体，或更换文字模型后重试"
            }
            Self::CutOff(CutOff::Length) => "分镜内容超出单次生成上限。请减少镜头数量后重试。",
            Self::CutOff(CutOff::Filtered) => {
                "回答因触发内容安全审核而中止，结果不完整。请调整内容后重试。"
            }
            Self::Chat(problem) => problem.message(),
            Self::Stream(error) => error.message(),
        }
    }
}

fn space(c: char) -> bool {
    c.is_whitespace() || c == '\u{feff}'
}

impl StoryboardRequest {
    pub fn validate(&self) -> Result<(), StoryboardError> {
        if self.idea.encode_utf16().take(MAX_IDEA + 1).count() > MAX_IDEA
            || self.idea.trim_matches(space).is_empty()
            || self
                .idea
                .chars()
                .any(|c| c.is_ascii_control() && !matches!(c, '\r' | '\n' | '\t'))
        {
            return Err(StoryboardError::Idea);
        }
        self.framing()?;
        if !(1..=MAX_SHOTS).contains(&self.shot_count) {
            return Err(StoryboardError::ShotCount);
        }
        if !(1..=MAX_SECONDS).contains(&self.seconds_per_shot) {
            return Err(StoryboardError::Seconds);
        }
        Ok(())
    }

    fn framing(&self) -> Result<&'static str, StoryboardError> {
        match self.aspect.as_str() {
            "16:9" => Ok("横屏 16:9"),
            "9:16" => Ok("竖屏 9:16"),
            "1:1" => Ok("方形 1:1"),
            _ => Err(StoryboardError::Aspect),
        }
    }

    fn chat_request(&self, group: &str, model: &str) -> Result<Request, StoryboardError> {
        self.validate()?;
        let identifier = |value: &str| {
            value.encode_utf16().take(129).count() <= 128
                && !value.trim_matches(space).is_empty()
                && !value.contains('\0')
        };
        if !identifier(group) {
            return Err(StoryboardError::Group);
        }
        if !identifier(model) {
            return Err(StoryboardError::Model);
        }
        let count = self.shot_count;
        let seconds = self.seconds_per_shot;
        let framing = self.framing()?;
        let captions = if self.captions {
            "caption 是烧在这一镜画面上的一句字幕：15 个字以内，口语，和画面对得上；这一镜不需要字幕就写空字符串。"
        } else {
            "caption 一律写空字符串。"
        };
        let system = format!(
            "你是短视频分镜师。用户给一句想法，你把它拆成几个镜头；每个镜头会交给 AI 视频模型单独生成一段片段，最后按顺序拼成一条成片。\n\
             只输出一个 JSON 对象，不要解释、不要 Markdown：{{\"title\":\"\",\"shots\":[{{\"prompt\":\"\",\"caption\":\"\"}}]}}\n\
             shots 正好 {count} 个，按播放顺序排；成片是{framing}，每个镜头 {seconds} 秒。\n\
             prompt 写给视频模型看：一段话写清主体、动作、场景、镜头运动、光线和画风，是 {seconds} 秒内演得完的一件事。\n\
             每个镜头是分开生成的，互相看不到，所以人物的长相和穿着、场景和画风要在每一个 prompt 里完整重复写，前后保持一致。\n\
             prompt 里不要写字幕、文字、水印和 Logo。\n\
             {captions}\n\
             title 是成片标题，12 个字以内。prompt、caption 和 title 都用用户想法的语言写。"
        );
        Ok(Request {
            group: group.trim_matches(space).to_owned(),
            model: model.trim_matches(space).to_owned(),
            messages: vec![
                Message {
                    role: Role::System,
                    content: system,
                },
                Message {
                    role: Role::User,
                    content: self.idea.trim_matches(space).to_owned(),
                },
            ],
            parameters: Parameters {
                temperature: Some(0.7),
                ..Default::default()
            },
        })
    }
}

/// Run on a worker. Confirmation covers this plan only, including at most
/// one additional paid completion if the first complete reply is malformed.
/// The caller scopes the stop flag to this task and checks it before saving.
pub fn generate(
    chat: &Chat,
    group: &str,
    model: &str,
    request: &StoryboardRequest,
    authorized: bool,
    stop: &AtomicBool,
) -> Result<StoryboardPlan, StoryboardError> {
    generate_with(
        request,
        group,
        model,
        authorized,
        || !stop.load(Ordering::Acquire) && chat.current(),
        |prompt, emit| chat.send(prompt, stop, emit),
    )
}

fn generate_with(
    request: &StoryboardRequest,
    group: &str,
    model: &str,
    authorized: bool,
    current: impl Fn() -> bool,
    mut send: impl FnMut(Request, &mut dyn FnMut(Event)) -> Result<Outcome, Problem>,
) -> Result<StoryboardPlan, StoryboardError> {
    if !authorized {
        return Err(StoryboardError::Confirmation);
    }
    let prompt = request.chat_request(group, model)?;
    let check = || current().then_some(()).ok_or(StoryboardError::Stopped);
    let mut ask = |prompt| {
        check()?;
        let mut text = Zeroizing::new(String::new());
        let outcome = send(prompt, &mut |event| {
            if let Event::Delta { content, .. } = event {
                text.push_str(&content);
            }
        });
        check()?;
        match outcome {
            Ok(Outcome::Complete) => Ok(text),
            Ok(Outcome::Canceled) | Err(Problem::Stopped) => Err(StoryboardError::Stopped),
            Ok(Outcome::CutOff(reason)) => Err(StoryboardError::CutOff(reason)),
            Ok(Outcome::Failed(error)) => Err(StoryboardError::Stream(error)),
            Err(problem) => Err(StoryboardError::Chat(problem)),
        }
    };

    // Only the parser can authorize a second attempt. A transport, account,
    // moderation or truncation failure never takes this path, even with text.
    let result = match parse(&ask(prompt.clone())?, request) {
        Err(StoryboardError::Unreadable) => parse(&ask(prompt)?, request),
        other => other,
    };
    check()?;
    result
}
