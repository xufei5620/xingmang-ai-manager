//! Wire samples follow the mock responses in electron/ai-chat-service.test.ts.
//! No production traffic, identities, keys or customer messages are recorded.
use super::*;

mod limits;
mod rejection;

const CHAT: &str = concat!(include_str!("fixtures/chat.sse"), "\n");
const REJECTED: &[u8] = include_bytes!("fixtures/rejected.json");
const BILLING: &str = concat!(include_str!("fixtures/legacy-billing.sse"), "\n");
const ANSWER: &[u8] = "data: {\"choices\":[{\"delta\":{\"content\":\"前半段\"}}]}\n\n".as_bytes();
const THINK: &[u8] = "data: {\"choices\":[{\"delta\":{\"reasoning\":\"想\"}}]}\n\n".as_bytes();
const DONE: &[u8] = b"data: [DONE]\n\n";

fn open(realm: Realm, now: Instant) -> ChatStream {
    let mut stream = ChatStream::new(realm, now);
    assert!(
        stream
            .headers(
                ResponseHead::new(200, "text/event-stream; charset=utf-8"),
                now
            )
            .is_empty()
    );
    stream
}

fn failed(events: &[Event]) -> StreamError {
    match events.last() {
        Some(Event::End {
            outcome: Outcome::Failed(error),
            ..
        }) => *error,
        _ => panic!("expected one terminal failure"),
    }
}

#[test]
fn errors_never_echo_a_rejected_body_or_an_upstream_url() {
    let now = Instant::now();
    let mut stream = ChatStream::new(Realm::Xingmang, now);
    assert!(
        stream
            .headers(ResponseHead::new(403, "application/json"), now)
            .is_empty()
    );
    for part in REJECTED.chunks(3) {
        assert!(stream.push(part, now).is_empty());
    }
    let events = stream.finish(now);
    let error = failed(&events);
    assert_eq!(error.code(), "upstream-http-error");
    assert_eq!(error.message(), "当前密钥无权使用所选模型或分组");
    assert!(matches!(
        &events[..],
        [Event::End {
            stats: Stats {
                received_bytes: 0,
                output_bytes: 0,
                ..
            },
            ..
        }]
    ));
    let mut stream = open(Realm::Xingmang, now);
    let events = stream.push(
        format!(
            "data: {}\n\n",
            std::str::from_utf8(REJECTED).unwrap().trim()
        )
        .as_bytes(),
        now,
    );
    assert_eq!(events.len(), 1);
    assert_eq!(failed(&events).message(), "AI 服务暂时无法完成请求");
}

#[test]
fn every_utf8_split_yields_one_final_batch_and_one_completion() {
    let start = Instant::now();
    let end = start + Duration::from_millis(19);
    for split in 0..=CHAT.len() {
        let mut stream = open(Realm::Xingmang, start);
        let (first, last) = CHAT.as_bytes().split_at(split);
        let mut events = stream.push(first, end);
        events.extend(stream.push(last, end));
        assert!(
            matches!(&events[..], [
            Event::Delta { sequence: 1, content, reasoning },
            Event::End { sequence: 2, outcome: Outcome::Complete, stats: Stats { duration_ms: 19, received_bytes, output_bytes: 12 } }
        ] if content == "你好" && reasoning == "思考" && *received_bytes == CHAT.len()),
            "split at {split}"
        );
        assert!(stream.finish(end).is_empty());
        assert_eq!(stream.next_deadline(), None);
    }
}

#[test]
fn cancellation_closes_the_old_reader_even_after_another_request_starts() {
    let start = Instant::now();
    let now = start + BATCH_INTERVAL;
    let mut stream = open(Realm::Xingmang, start);
    assert!(stream.push(THINK, start).is_empty());
    assert!(stream.push(ANSWER, start).is_empty());
    let batch = stream.tick(now);
    assert!(
        matches!(&batch[..], [Event::Delta { sequence: 1, content, reasoning }] if content == "前半段" && reasoning == "想")
    );
    assert!(stream.push(ANSWER, now).is_empty());
    assert!(matches!(
        &stream.cancel(now)[..],
        [Event::End {
            sequence: 2,
            outcome: Outcome::Canceled,
            ..
        }]
    ));
    let mut next = open(Realm::Xingmang, now);
    assert!(stream.push(CHAT.as_bytes(), now).is_empty());
    assert!(stream.finish(now).is_empty());
    assert!(stream.interrupt(ErrorKind::ConnectionReset, now).is_empty());
    assert!(stream.cancel(now).is_empty());
    assert!(stream.tick(now + TOTAL_TIMEOUT).is_empty());
    assert!(
        stream
            .headers(ResponseHead::new(200, "text/event-stream"), now)
            .is_empty()
    );
    assert_eq!(stream.outcome(), Some(Outcome::Canceled));
    assert_eq!(next.push(CHAT.as_bytes(), now).len(), 2);
}

#[test]
fn comments_multiline_data_and_all_eols_work_one_byte_at_a_time() {
    let now = Instant::now();
    for eol in ["\n", "\r\n", "\r"] {
        let input = concat!(
            "\u{feff}: PING\n\n",
            "data: {\"type\":\"ping\"}\n\ndata:\n\n",
            "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\"}}]}\n\n",
            "event: message\nid: 8\ndata: {\"choices\":[\n",
            "data:{\"message\":{\"refusal\":\"无法处理😶\",\"reasoning\":\"想\"},\"finish_reason\":\"stop\"}]}\n\n",
            "data: {not json\n\n"
        ).replace('\n', eol);
        let mut stream = open(Realm::Xingmang, now);
        let events: Vec<_> = input
            .as_bytes()
            .chunks(1)
            .flat_map(|b| stream.push(b, now))
            .collect();
        assert!(matches!(&events[..], [
            Event::Delta {content, reasoning, ..},
            Event::End {outcome: Outcome::Complete, ..}
        ] if content == "无法处理😶" && reasoning == "想"));
    }
}

#[test]
fn delta_wins_over_message_and_only_the_first_choice_is_used() {
    let now = Instant::now();
    let mut stream = open(Realm::Xingmang, now);
    let data = concat!(
        "data: {\"choices\":[{\"delta\":{},\"message\":{\"content\":\"duplicate\"},\"finish_reason\":\"  \"}]}\n\n",
        "data: {\"choices\":[{\"delta\":{\"refusal\":\"no\",\"reasoning_content\":\"first\",\"reasoning\":\"duplicate\"}},",
        "{\"delta\":{\"content\":\"other\"},\"finish_reason\":\"stop\"}]}\n\n"
    );
    assert!(stream.push(data.as_bytes(), now).is_empty());
    assert!(matches!(&stream.push(DONE, now)[..], [
        Event::Delta {content, reasoning, ..}, Event::End {outcome: Outcome::Complete, ..}
    ] if content == "no" && reasoning == "first"));
}

#[test]
fn finish_reasons_distinguish_caps_filters_and_normal_completion_without_done() {
    let now = Instant::now();
    for (name, expected) in [
        ("length", Outcome::CutOff(CutOff::Length)),
        (" MAX_TOKENS ", Outcome::CutOff(CutOff::Length)),
        ("max_output_tokens", Outcome::CutOff(CutOff::Length)),
        ("content_filter", Outcome::CutOff(CutOff::Filtered)),
        ("SAFETY", Outcome::CutOff(CutOff::Filtered)),
        ("refusal", Outcome::CutOff(CutOff::Filtered)),
        ("stop", Outcome::Complete),
        ("tool_calls", Outcome::Complete),
    ] {
        let mut stream = open(Realm::Xingmang, now);
        let empty = expected == Outcome::CutOff(CutOff::Filtered);
        if !empty {
            assert!(stream.push(ANSWER, now).is_empty());
        }
        let frame =
            format!("data: {{\"choices\":[{{\"delta\":{{}},\"finish_reason\":\"{name}\"}}]}}\n\n");
        let events = stream.push(frame.as_bytes(), now);
        assert_eq!(stream.outcome(), Some(expected));
        assert_eq!(events.len(), if empty { 1 } else { 2 });
        if !empty {
            assert!(matches!(&events[0], Event::Delta { content, .. } if content == "前半段"));
        }
        assert!(stream.push(DONE, now).is_empty());
    }
    assert!(CutOff::Filtered.notice(false).contains("安全审核"));
    assert!(CutOff::Length.notice(false).contains("继续"));
    assert!(CutOff::Length.notice(true).contains("调大"));
}

#[test]
fn eof_flushes_a_valid_tail_but_requires_an_explicit_completion() {
    let now = Instant::now();
    for marker in [
        "data: [DONE]",
        "data: {\"choices\":[{\"finish_reason\":\"stop\"}]}",
    ] {
        let mut stream = open(Realm::Xingmang, now);
        assert!(stream.push(marker.as_bytes(), now).is_empty());
        assert!(matches!(
            &stream.finish(now)[..],
            [Event::End {
                outcome: Outcome::Complete,
                ..
            }]
        ));
    }
    let mut stream = open(Realm::Xingmang, now);
    assert!(stream.push(&ANSWER[..ANSWER.len() - 2], now).is_empty());
    let events = stream.finish(now);
    assert!(matches!(&events[0], Event::Delta { content, .. } if content == "前半段"));
    assert_eq!(failed(&events), StreamError::Closed);
    assert!(stream.push(DONE, now).is_empty());
}

#[test]
fn invalid_utf8_and_malformed_data_are_not_connection_failures() {
    let now = Instant::now();
    for input in [
        b"data: \xff".as_slice(),
        b"data: []\n\n",
        b"data: null\n\n",
        b"data: {not json\n\n",
    ] {
        let mut stream = open(Realm::Xingmang, now);
        assert_eq!(failed(&stream.push(input, now)), StreamError::InvalidStream);
    }
    let mut stream = open(Realm::Xingmang, now);
    assert!(stream.push(b"data: \xe4\xb8", now).is_empty());
    assert_eq!(failed(&stream.finish(now)), StreamError::InvalidStream);
}

#[test]
fn interrupted_reads_flush_valid_output_and_never_trust_an_unframed_marker() {
    let now = Instant::now();
    for (kind, expected) in [
        (ErrorKind::ConnectionReset, StreamError::ConnectionReset),
        (ErrorKind::UnexpectedEof, StreamError::Closed),
    ] {
        let mut stream = open(Realm::Xingmang, now);
        assert!(stream.push(ANSWER, now).is_empty());
        assert!(stream.push(b"data: [DONE]", now).is_empty());
        let events = stream.interrupt(kind, now);
        assert!(matches!(&events[0], Event::Delta {content, ..} if content == "前半段"));
        assert_eq!(failed(&events), expected);
        assert!(stream.finish(now).is_empty());
    }
}

#[test]
fn legacy_balance_requires_the_exact_billing_envelope_and_realm() {
    let now = Instant::now();
    for (realm, sse, bare) in [
        (Realm::Legacy, StreamError::Balance, StreamError::Balance),
        (Realm::Xingmang, StreamError::Upstream, StreamError::Closed),
    ] {
        let mut stream = open(realm, now);
        assert_eq!(failed(&stream.push(BILLING.as_bytes(), now)), sse);
        let mut stream = open(realm, now);
        let bare_body = b"data: {\"type\":\"ping\"}\n\n{\"error\":{\"message\":\"insufficient balance\",\"type\":\"billing_error\"}}";
        assert!(stream.push(bare_body, now).is_empty());
        assert_eq!(failed(&stream.finish(now)), bare);
    }
    for frame in [
        BILLING.replace("insufficient balance", "daily usage limit exceeded"),
        BILLING.replace("billing_error", "insufficient_user_quota"),
        String::from("data: {\"type\":\"upstream_error\"}\n\n"),
    ] {
        let mut stream = open(Realm::Legacy, now);
        assert_eq!(
            failed(&stream.push(frame.as_bytes(), now)),
            StreamError::Upstream
        );
    }
}
