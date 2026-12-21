use super::*;
use crate::{
    Client, Failure, Login, Realm,
    chat_stream::{ChatStream, OUTPUT_BYTES, Received, ResponseHead},
};
use serde_json::json;
use std::{cell::Cell, time::Instant};

const GOOD: &str = r#"{"title":"回家","shots":[{"prompt":"橘猫在雨里","caption":"下雨了"}]}"#;

fn idea() -> StoryboardRequest {
    StoryboardRequest {
        idea: "  一只橘猫在雨夜的东京找回家的路\n".into(),
        shot_count: 3,
        seconds_per_shot: 6,
        aspect: "9:16".into(),
        captions: true,
    }
}

#[test]
fn validates_utf16_idea_control_codes_and_the_full_shot_range_before_dispatch() {
    let mut input = idea();
    for invalid in [
        "", "  \t\n", "\u{feff}", "a\x00b", "a\x0bb", "a\x1fb", "a\x7f",
    ] {
        input.idea = invalid.into();
        assert_eq!(input.validate(), Err(StoryboardError::Idea));
    }
    input.idea = "🐈".repeat(MAX_IDEA / 2);
    input.validate().unwrap();
    input.idea.push('a');
    assert_eq!(input.validate(), Err(StoryboardError::Idea));
    input.idea = "雨夜\t东京\r\n回家".into();
    for (count, seconds) in [(1, 1), (12, 15)] {
        input.shot_count = count;
        input.seconds_per_shot = seconds;
        input.validate().unwrap();
    }
    for count in [0, 13, u8::MAX] {
        input.shot_count = count;
        assert_eq!(input.validate(), Err(StoryboardError::ShotCount));
    }
    input.shot_count = 1;
    for seconds in [0, 16, u8::MAX] {
        input.seconds_per_shot = seconds;
        assert_eq!(input.validate(), Err(StoryboardError::Seconds));
    }
    input.aspect = "4:3".into();
    assert_eq!(input.validate(), Err(StoryboardError::Aspect));
}

#[test]
fn preserves_the_idea_as_a_separate_user_message_and_describes_each_frame() {
    let mut input = idea();
    for (aspect, framing) in [
        ("9:16", "竖屏 9:16"),
        ("16:9", "横屏 16:9"),
        ("1:1", "方形 1:1"),
    ] {
        input.aspect = aspect.into();
        let prompt = input.chat_request(" GPT ", " gpt-5.6-sol ").unwrap();
        assert_eq!(prompt.group, "GPT");
        assert_eq!(prompt.model, "gpt-5.6-sol");
        assert_eq!(
            prompt.parameters,
            Parameters {
                temperature: Some(0.7),
                ..Default::default()
            }
        );
        assert_eq!(prompt.messages.len(), 2);
        assert_eq!(prompt.messages[0].role, Role::System);
        assert_eq!(prompt.messages[1].role, Role::User);
        assert_eq!(prompt.messages[1].content, input.idea.trim());
        let system = &prompt.messages[0].content;
        for clause in [
            "shots 正好 3 个",
            framing,
            "每个镜头 6 秒",
            "每一个 prompt 里完整重复写",
            if input.captions {
                "15 个字以内"
            } else {
                "caption 一律写空字符串"
            },
        ] {
            assert!(system.contains(clause));
        }
        assert!(!system.contains("橘猫"));
        input.captions = false;
    }
}

#[test]
fn reads_fences_cleans_controls_and_ignores_excess_entries_even_if_malformed() {
    let raw = json!({
        "title": "回家\n的猫",
        "shots": [
            {"prompt":"雨夜东京街头，\t一只橘猫\n抬头看霓虹", "caption":" 下雨了 "},
            {"prompt":" 橘猫\u{7f}   穿过人群", "caption":"\u{1f}"},
            {"prompt":"橘猫跳上台阶", "caption":"找到了"},
            42
        ]
    });
    let fence = "\x60\x60\x60";
    let text = format!("忽略外面的 {{}}\n{fence}json\n{raw}\n{fence}\n{{}}");
    let plan = parse(&text, &idea()).unwrap();
    assert_eq!(plan.title, "回家 的猫");
    assert_eq!(plan.shots.len(), 3);
    assert_eq!(plan.shots[0].prompt, "雨夜东京街头， 一只橘猫 抬头看霓虹");
    assert_eq!(plan.shots[0].caption.as_deref(), Some("下雨了"));
    assert_eq!(plan.shots[1].prompt, "橘猫 穿过人群");
    assert_eq!(plan.shots[1].caption, None);
    assert_eq!(plan.shots[2].caption.as_deref(), Some("找到了"));
}

#[test]
fn accepts_short_plans_falls_back_to_the_idea_and_respects_the_caption_switch() {
    let mut input = idea();
    input.captions = false;
    let text = r#"好的 {"title":2,"shots":[{"prompt":"橘猫在雨里","caption":"别写"}]} 完成"#;
    let plan = parse(text, &input).unwrap();
    assert_eq!(plan.title, "一只橘猫在雨夜的东京找回");
    assert_eq!(plan.shots.len(), 1);
    assert_eq!(plan.shots[0].caption, None);
    assert_eq!(plan.shots[0].prompt, "橘猫在雨里");
}

#[test]
fn limits_titles_prompts_and_captions_without_slicing_a_unicode_scalar() {
    let text = json!({
        "title":"题".repeat(100),
        "shots":[
            {"prompt":"画".repeat(2_000), "caption":"字".repeat(100)},
            {"prompt": format!("{}🐈", "画".repeat(1_499)), "caption":"🐈".repeat(31)}
        ]
    });
    let plan = parse(&text.to_string(), &idea()).unwrap();
    assert_eq!(plan.title, "题".repeat(40));
    assert_eq!(plan.shots[0].prompt, "画".repeat(1_500));
    assert_eq!(plan.shots[0].caption, Some("字".repeat(60)));
    assert_eq!(plan.shots[1].prompt, "画".repeat(1_499));
    assert_eq!(plan.shots[1].caption, Some("🐈".repeat(30)));
    assert_eq!(
        parse(&"x".repeat(OUTPUT_BYTES + 1), &idea()),
        Err(StoryboardError::Stream(StreamError::OutputLimit))
    );
}

#[test]
fn refuses_invalid_structure_or_any_unusable_requested_shot_without_echoing_it() {
    for text in [
        "我没法写",
        "}先结束{",
        r#"{"shots":["#,
        r#"{"title":"x"}"#,
        r#"{"shots":[]}"#,
        r#"{"shots":["橘猫"]}"#,
        r#"{"shots":[{"prompt":"  \n "}]}"#,
        r#"{"shots":[{"prompt":42}]}"#,
        r#"{"shots":[{"prompt":"valid"},null]}"#,
    ] {
        let error = parse(text, &idea()).unwrap_err();
        assert_eq!(error, StoryboardError::Unreadable);
        assert!(!error.message().contains(text));
    }
}

#[test]
fn preview_is_local_deterministic_and_honors_the_same_limits() {
    let mut input = idea();
    input.idea = "雨".repeat(2_000);
    for count in 1..=12 {
        input.shot_count = count;
        input.captions = count % 2 == 0;
        let result = preview(&input).unwrap();
        assert_eq!(result, preview(&input).unwrap());
        assert_eq!(result.shots.len(), usize::from(count));
        assert_eq!(result.title, "雨".repeat(12));
        for shot in &result.shots {
            assert!(shot.prompt.contains("竖屏 9:16，6 秒"));
            assert!(shot.prompt.encode_utf16().count() <= MAX_PROMPT);
            assert_eq!(shot.caption.is_some(), input.captions);
        }
        assert!(result.shots.windows(2).all(|s| s[0].prompt != s[1].prompt));
    }
}

// Feed real ChatStream boundaries instead of manufacturing already-decoded
// successes. Splits fall inside multibyte characters and JSON escape sequences.
fn receive(emit: &mut dyn FnMut(Event), status: u16, media: &str, body: &str) -> Outcome {
    let now = Instant::now();
    let mut stream = ChatStream::new(Realm::Xingmang, now);
    stream
        .headers(ResponseHead::new(status, media), now)
        .into_iter()
        .for_each(&mut *emit);
    for chunk in body.as_bytes().chunks(7) {
        stream.push(chunk, now).into_iter().for_each(&mut *emit);
    }
    stream.finish(now).into_iter().for_each(emit);
    stream.outcome().unwrap()
}

fn message(text: &str, reason: &str) -> String {
    let payload = json!({"choices":[{"message":{"content":text},"finish_reason":reason}]});
    format!("data: {payload}\n\n")
}

#[test]
fn accumulates_only_assistant_content_until_the_stream_is_complete() {
    let mut body = String::new();
    for part in [r#"{"shots":["#, r#"{"prompt":"橘猫"}]}"#] {
        let chunk = json!({"choices":[{"delta":{"reasoning_content":"不要显示", "content":part}}]});
        body.push_str(&format!("data: {chunk}\n\n"));
    }
    body.push_str("data: [DONE]\n\n");
    let mut attempts = 0;
    let plan = generate_with(
        &idea(),
        "GPT",
        "gpt-5.6-sol",
        true,
        || true,
        |_, emit| {
            attempts += 1;
            Ok(receive(emit, 200, "text/event-stream", &body))
        },
    )
    .unwrap();
    assert_eq!(attempts, 1);
    assert_eq!(plan.shots.len(), 1);
    assert_eq!(plan.shots[0].prompt, "橘猫");
}

#[test]
fn only_a_complete_malformed_plan_can_trigger_one_more_identical_request() {
    for second in [GOOD, "还是没有写好"] {
        let mut attempts = 0;
        let result = generate_with(
            &idea(),
            "GPT",
            "gpt-5.6-sol",
            true,
            || true,
            |sent, emit| {
                attempts += 1;
                assert_eq!(sent.group, "GPT");
                assert_eq!(sent.model, "gpt-5.6-sol");
                assert_eq!(sent.messages[1].content, idea().idea.trim());
                assert_eq!(sent.parameters.temperature, Some(0.7));
                let body = message(
                    if attempts == 1 {
                        "我先想想"
                    } else {
                        second
                    },
                    "stop",
                );
                Ok(receive(emit, 200, "text/event-stream", &body))
            },
        );
        assert_eq!(attempts, 2);
        assert_eq!(result, parse(second, &idea()));
    }
}

#[test]
fn does_not_retry_a_cutoff_failed_http_response_or_closed_stream_even_with_valid_json() {
    let stream = "text/event-stream";
    let eof = format!(
        "data: {}\n\n",
        json!({"choices":[{"delta":{"content":GOOD}}]})
    );
    for (status, media, body, expected) in [
        (
            200,
            stream,
            message(GOOD, "max_output_tokens"),
            StoryboardError::CutOff(CutOff::Length),
        ),
        (
            200,
            stream,
            message(GOOD, "safety"),
            StoryboardError::CutOff(CutOff::Filtered),
        ),
        (
            200,
            stream,
            eof,
            StoryboardError::Stream(StreamError::Closed),
        ),
        (
            200,
            "application/json",
            GOOD.into(),
            StoryboardError::Stream(StreamError::InvalidStream),
        ),
        (
            403,
            "application/json",
            r#"{"code":"INSUFFICIENT_BALANCE"}"#.into(),
            StoryboardError::Stream(StreamError::Balance),
        ),
    ] {
        let mut calls = 0;
        let result = generate_with(
            &idea(),
            "GPT",
            "gpt-5.6-sol",
            true,
            || true,
            |_, emit| {
                calls += 1;
                Ok(receive(emit, status, media, &body))
            },
        );
        assert_eq!(calls, 1);
        assert_eq!(result, Err(expected));
    }
}

#[test]
fn no_second_attempt_for_timeout_quota_network_or_cancellation() {
    for failure in [
        Err(Problem::Timeout),
        Err(Problem::Quota),
        Err(Problem::Stopped),
        Err(Problem::Service(Failure::Network)),
        Ok(Outcome::Canceled),
        Ok(Outcome::Failed(StreamError::IdleTimeout(Received::Content))),
        Ok(Outcome::Failed(StreamError::ConnectionTimeout)),
        Ok(Outcome::Failed(StreamError::Network)),
    ] {
        let mut calls = 0;
        let error = generate_with(
            &idea(),
            "GPT",
            "gpt-5.6-sol",
            true,
            || true,
            |_, _| {
                calls += 1;
                failure
            },
        )
        .unwrap_err();
        assert_eq!(calls, 1);
        assert_ne!(error, StoryboardError::Unreadable);
    }
}

#[test]
fn stop_or_sign_out_after_the_answer_prevents_both_writes_and_retries() {
    for text in [GOOD, "写坏了"] {
        let active = Cell::new(true);
        let mut calls = 0;
        let result = generate_with(
            &idea(),
            "GPT",
            "gpt-5.6-sol",
            true,
            || active.get(),
            |_, emit| {
                calls += 1;
                let answer = receive(emit, 200, "text/event-stream", &message(text, "stop"));
                active.set(false);
                Ok(answer)
            },
        );
        assert_eq!(result, Err(StoryboardError::Stopped));
        assert_eq!(calls, 1);
    }
}

#[test]
fn no_chat_or_model_lookup_before_confirmation_validation_and_cancellation_checks() {
    let input = idea();
    for (group, model, authorized, active, error) in [
        (
            "GPT",
            "gpt-5.6-sol",
            false,
            true,
            StoryboardError::Confirmation,
        ),
        ("GPT", "gpt-5.6-sol", true, false, StoryboardError::Stopped),
        ("", "gpt-5.6-sol", true, true, StoryboardError::Group),
        ("GPT", "\0", true, true, StoryboardError::Model),
        ("GPT", &"m".repeat(129), true, true, StoryboardError::Model),
    ] {
        let result = generate_with(
            &input,
            group,
            model,
            authorized,
            || active,
            |_, _| unreachable!(),
        );
        assert_eq!(result, Err(error));
    }
    let invalid = StoryboardRequest {
        shot_count: 0,
        ..input
    };
    assert_eq!(
        generate_with(
            &invalid,
            "GPT",
            "gpt-5.6-sol",
            true,
            || true,
            |_, _| unreachable!()
        ),
        Err(StoryboardError::ShotCount)
    );
}

#[test]
fn the_account_handle_rejects_nontext_unavailable_and_signed_out_targets_offline() {
    let client = Client::sample(Realm::Xingmang);
    let Login::Verified(session) = client.login("preview", "example", true).unwrap() else {
        panic!("missing sample session");
    };
    let chat = session.chat().unwrap();
    let stop = AtomicBool::new(false);
    for (group, model) in [
        ("图片模型", "gpt-image-2"),
        ("图片模型", "grok-imagine-video"),
        ("GPT", "gpt-unknown"),
    ] {
        assert_eq!(
            generate(&chat, group, model, &idea(), true, &stop),
            Err(StoryboardError::Chat(Problem::Model))
        );
    }
    stop.store(true, Ordering::Release);
    assert_eq!(
        generate(&chat, "GPT", "gpt-5.6-sol", &idea(), true, &stop),
        Err(StoryboardError::Stopped)
    );
    stop.store(false, Ordering::Release);
    assert!(session.sign_out());
    assert_eq!(
        generate(&chat, "GPT", "gpt-5.6-sol", &idea(), true, &stop),
        Err(StoryboardError::Stopped)
    );
}
