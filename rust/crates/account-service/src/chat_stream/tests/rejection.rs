use super::*;

fn response(realm: Realm, head: ResponseHead<'_>, body: &[u8]) -> StreamError {
    let now = Instant::now();
    let mut stream = ChatStream::new(realm, now);
    let mut events = stream.headers(head, now);
    for chunk in body.chunks(41) {
        events.extend(stream.push(chunk, now));
    }
    events.extend(stream.finish(now));
    assert_eq!(events.len(), 1);
    failed(&events)
}

#[test]
fn non_stream_pages_redirects_and_gateway_challenges_are_classified_without_body_text() {
    use StreamError::*;
    for (status, media, expected) in [
        (200, "application/json", InvalidStream),
        (200, "text/html; charset=utf-8", Intercepted),
        (200, "application/xhtml+xml", Intercepted),
        (200, "not-text/event-stream", InvalidStream),
        (307, "text/event-stream", Network),
        (403, "application/json", Forbidden),
        (502, "text/html", ServiceUnavailable),
        (522, "application/json", ServiceUnavailable),
    ] {
        assert_eq!(
            response(Realm::Xingmang, ResponseHead::new(status, media), REJECTED),
            expected
        );
    }
    let mut head = ResponseHead::new(403, "text/html");
    head.edge_challenge = true;
    assert_eq!(response(Realm::Legacy, head, REJECTED), ServiceUnavailable);
}

#[test]
fn relay_rejections_preserve_safe_remedies_and_never_infer_balance_from_generic_quota() {
    use StreamError::*;
    for (status, body, expected) in [
        (
            403,
            r#"{"error":{"code":"insufficient_user_quota"}}"#,
            Balance,
        ),
        (
            403,
            r#"{"error":{"code":"pre_consume_token_quota_failed"}}"#,
            KeyLimit,
        ),
        (401, r#"{"error":{"message":"无效的令牌"}}"#, InvalidKey),
        (403, r#"{"code":"INSUFFICIENT_BALANCE"}"#, Balance),
        (
            429,
            r#"{"error":{"message":"API key 额度已用完","code":"insufficient_quota"}}"#,
            KeyLimit,
        ),
        (
            429,
            r#"{"error":{"code":"insufficient_quota"}}"#,
            RateLimited,
        ),
        (
            400,
            r#"{"error":{"code":"context_length_exceeded"}}"#,
            ContextLimit,
        ),
        (
            400,
            r#"{"error":{"message":"prompt is too long"}}"#,
            ContextLimit,
        ),
        (
            400,
            r#"{"error":{"message":"sensitive words detected"}}"#,
            Moderated,
        ),
        (
            400,
            r#"{"error":{"message":"unsupported parameter"}}"#,
            BadRequest,
        ),
        (
            404,
            r#"{"error":{"code":"model_not_found"}}"#,
            ModelUnavailable,
        ),
        (
            503,
            r#"{"error":{"message":"该模型无可用渠道"}}"#,
            NoChannel,
        ),
        (
            413,
            r#"{"error":{"message":"private.example.invalid"}}"#,
            Upstream,
        ),
    ] {
        assert_eq!(
            response(
                Realm::Xingmang,
                ResponseHead::new(status, "application/json"),
                body.as_bytes()
            ),
            expected
        );
    }
    let bare = br#"{"error":{"message":"insufficient balance","type":"billing_error"}}"#;
    for (realm, expected) in [(Realm::Legacy, Balance), (Realm::Xingmang, Forbidden)] {
        assert_eq!(
            response(realm, ResponseHead::new(403, "application/json"), bare),
            expected
        );
    }
}

#[test]
fn declared_and_actual_error_body_limits_both_fall_back_to_status_only() {
    let mut body = br#"{"error":{"code":"insufficient_user_quota"}}"#.to_vec();
    body.resize(ERROR_BYTES, b' ');
    let head = || ResponseHead::new(403, "application/json");
    assert_eq!(
        response(Realm::Xingmang, head(), &body),
        StreamError::Balance
    );
    let mut declared = head();
    declared.content_length = Some(ERROR_BYTES as u64 + 1);
    assert_eq!(
        response(Realm::Xingmang, declared, &body),
        StreamError::Forbidden
    );
    body.push(b' ');
    assert_eq!(
        response(Realm::Xingmang, head(), &body),
        StreamError::Forbidden
    );
}
