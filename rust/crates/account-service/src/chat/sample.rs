//! The offline exchange cannot dispatch a paid request, even in a build
//! which also contains the real HTTPS transport.
use super::{Attempt, Flow, Problem};
use crate::chat_stream::ResponseHead;
use std::time::Duration;

pub(super) fn models(attempt: Attempt<'_>, group: &str) -> Result<Vec<String>, Problem> {
    if !attempt.directory()?.1.iter().any(|g| g.name == group) {
        return Err(Problem::Group);
    }
    let names: &[&str] = match group {
        "GPT" | "Codex_pro" => &["gpt-5.6-sol", "gpt-6.3-astra"],
        "Claude-MAX" | "Claude-MAX(不限客户端)" => &["claude-opus-5-5", "claude-sonnet-5"],
        "Grok" | "grok-heavy" => &["grok-4.6"],
        "Gemini" => &["gemini-4-neon"],
        "图片模型" => &[
            "gpt-image-2.6-flare",
            "gpt-image-2",
            "gemini-3-pro-image-preview",
            "grok-imagine-image",
        ],
        _ => &[],
    };
    let mut models: Vec<_> = names.iter().map(|s| s.to_string()).collect();
    if group == "图片模型" && attempt.chat.account().realm().supports_video() {
        models.extend(
            [
                "grok-imagine-video-1.5",
                "grok-imagine-video",
                "minimax-h3-base",
                "minimax-h3-fast",
                "minimax-h3-mini",
            ]
            .map(str::to_owned),
        );
    }
    Ok(models)
}

pub(super) fn answer(flow: &mut Flow<'_>) {
    flow.headers(ResponseHead::new(200, "text/event-stream"));
    for frame in [
        r#"{"choices":[{"delta":{"reasoning_content":"正在演示如何分段显示回复。"}}]}"#,
        r#"{"choices":[{"delta":{"content":"这是本地演示回复。"}}]}"#,
        r#"{"choices":[{"delta":{"content":"消息没有发送到外部服务，也不会产生费用。"}}]}"#,
        r#"{"choices":[{"delta":{},"finish_reason":"stop"}]}"#,
    ] {
        if !flow.poll() {
            return;
        }
        flow.push(format!("data: {frame}\n\n").as_bytes());
        // Make the stop action observable without waiting for a network.
        for _ in 0..12 {
            if !flow.poll() {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}
