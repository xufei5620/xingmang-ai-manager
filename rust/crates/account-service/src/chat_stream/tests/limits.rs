use super::*;

#[test]
fn header_timeout_is_distinct_from_total_time_and_silence() {
    let start = Instant::now();
    let sent = start + Duration::from_secs(90);
    let mut stream = ChatStream::with_start(Realm::Legacy, start, sent);
    assert_eq!(stream.next_deadline(), Some(sent + Duration::from_secs(60)));
    assert!(stream.tick(sent + Duration::from_secs(59)).is_empty());
    let events = stream.headers(
        ResponseHead::new(200, "text/event-stream"),
        sent + CONNECTION_TIMEOUT,
    );
    assert_eq!(failed(&events), StreamError::ConnectionTimeout);
    assert!(matches!(
        &events[..],
        [Event::End {
            stats: Stats {
                duration_ms: 150_000,
                ..
            },
            ..
        }]
    ));
    let sent = start + TOTAL_TIMEOUT - Duration::from_secs(5);
    let mut stream = ChatStream::with_start(Realm::Legacy, start, sent);
    assert_eq!(stream.next_deadline(), Some(start + TOTAL_TIMEOUT));
    assert_eq!(
        failed(&stream.tick(start + TOTAL_TIMEOUT)),
        StreamError::TotalTimeout(Received::None)
    );
}

#[test]
fn batching_is_timed_from_first_output_and_never_delays_a_terminal_event() {
    let now = Instant::now();
    let mut stream = open(Realm::Legacy, now);
    assert!(stream.push(THINK, now).is_empty());
    assert!(
        stream
            .push(ANSWER, now + Duration::from_millis(49))
            .is_empty()
    );
    assert_eq!(
        stream.next_deadline(),
        Some(now + Duration::from_millis(50))
    );
    assert!(
        matches!(&stream.tick(now + BATCH_INTERVAL)[..], [Event::Delta { sequence: 1, content, reasoning }] if content == "前半段" && reasoning == "想")
    );
    let later = now + Duration::from_millis(51);
    assert!(stream.push(ANSWER, later).is_empty());
    assert!(matches!(
        &stream.push(DONE, later)[..],
        [
            Event::Delta { sequence: 2, .. },
            Event::End {
                sequence: 3,
                outcome: Outcome::Complete,
                ..
            }
        ]
    ));
}

#[test]
fn only_nonempty_reads_extend_idle_and_timeouts_disclose_partial_billing() {
    let start = Instant::now();
    for (input, expected) in [
        (b": PING\n\n".as_slice(), Received::None),
        (THINK, Received::Reasoning),
        (ANSWER, Received::Content),
    ] {
        let mut stream = open(Realm::Xingmang, start);
        assert_eq!(
            stream.next_deadline(),
            Some(start + Duration::from_secs(180))
        );
        let later = start + Duration::from_secs(170);
        assert!(stream.push(input, later).is_empty());
        let deadline = later + IDLE_TIMEOUT;
        let batch = stream.push(b"", deadline - Duration::from_millis(1));
        assert_eq!(batch.len(), usize::from(expected != Received::None));
        assert_eq!(stream.next_deadline(), Some(deadline));
        let error = failed(&stream.push(DONE, deadline));
        assert_eq!(error, StreamError::IdleTimeout(expected));
        assert_eq!(error.message().contains("计费"), expected != Received::None);
        assert!(stream.tick(deadline + TOTAL_TIMEOUT).is_empty());
    }
}

#[test]
fn reasoning_pings_and_partial_bytes_keep_alive_but_the_total_cap_still_wins() {
    let start = Instant::now();
    let mut stream = open(Realm::Xingmang, start);
    for n in 1..18 {
        let frame = if n % 2 == 0 { THINK } else { b": PING\n\n" };
        let now = start + Duration::from_secs(n * 100);
        let _ = stream.push(frame, now);
        assert!(stream.outcome().is_none());
    }
    let now = start + Duration::from_secs(1799);
    let _ = stream.push(ANSWER, now);
    let _ = stream.push(THINK, now);
    let events = stream.tick(start + Duration::from_secs(1800));
    assert!(
        matches!(&events[0], Event::Delta {content, reasoning, ..} if content == "前半段" && reasoning == "想")
    );
    assert_eq!(
        failed(&events),
        StreamError::TotalTimeout(Received::Content)
    );
    assert!(failed(&events).message().contains("计费"));
    let mut stream = open(Realm::Legacy, start);
    for (n, piece) in DONE.chunks(1).enumerate() {
        // A 14-byte marker must arrive before the independent total cap.
        let _ = stream.push(piece, start + Duration::from_secs(n as u64 * 120));
    }
    assert_eq!(stream.outcome(), Some(Outcome::Complete));
}

#[test]
fn event_limit_excludes_the_split_delimiter_but_counts_multiline_bytes() {
    let now = Instant::now();
    let frame = vec![b':'; EVENT_BYTES];
    let mut stream = open(Realm::Xingmang, now);
    assert!(stream.push(&frame, now).is_empty());
    for byte in b"\r\n\r\n".chunks(1) {
        assert!(stream.push(byte, now).is_empty());
    }
    assert_eq!(stream.push(DONE, now).len(), 1);
    let mut stream = open(Realm::Xingmang, now);
    assert!(stream.push(&frame[..EVENT_BYTES - 2], now).is_empty());
    assert_eq!(failed(&stream.push(b"\r\n:", now)), StreamError::EventLimit);
}

#[test]
fn per_field_and_combined_limits_count_utf8_bytes_atomically() {
    let now = Instant::now();
    let exact = "😶".repeat(FRAGMENT_BYTES / 4);
    let oversized = format!("{exact}x");
    for key in ["reasoning", "content"] {
        let data =
            format!("data: {{\"choices\":[{{\"delta\":{{\"{key}\":\"{oversized}\"}}}}]}}\n\n");
        let mut stream = open(Realm::Xingmang, now);
        assert_eq!(
            failed(&stream.push(data.as_bytes(), now)),
            StreamError::FragmentLimit
        );
    }
    let body = format!(
        "data: {{\"choices\":[{{\"delta\":{{\"content\":\"{exact}\",\"reasoning\":\"{exact}\"}}}}]}}\n\n"
    );
    let mut stream = open(Realm::Xingmang, now);
    for _ in 0..OUTPUT_BYTES / (2 * FRAGMENT_BYTES) {
        assert!(stream.push(body.as_bytes(), now).is_empty());
    }
    let events = stream.push(THINK, now);
    assert_eq!(failed(&events), StreamError::OutputLimit);
    assert!(
        matches!(&events[0], Event::Delta {content, reasoning, ..} if content.len() == OUTPUT_BYTES/2 && reasoning.len() == OUTPUT_BYTES/2)
    );
}

#[test]
fn response_limit_includes_every_heartbeat_across_reads() {
    let now = Instant::now();
    let mut bytes = vec![b':'; EVENT_BYTES];
    bytes[EVENT_BYTES - 2..].copy_from_slice(b"\n\n");
    let mut stream = open(Realm::Legacy, now);
    for _ in 0..RESPONSE_BYTES / EVENT_BYTES {
        assert!(stream.push(&bytes, now).is_empty());
    }
    assert_eq!(failed(&stream.push(b":", now)), StreamError::ResponseLimit);
}
