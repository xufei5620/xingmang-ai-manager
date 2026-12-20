use super::*;
use serde_json::json;

#[test]
fn only_accepted_message_fields_and_validated_parameters_go_to_the_model() {
    let account = AccountId::new(Realm::Xingmang, 71).unwrap();
    let mut req = request(Realm::Xingmang);
    req.messages = vec![
        Message {
            role: Role::System,
            content: "只答一句".to_owned(),
        },
        Message {
            role: Role::Assistant,
            content: "先前的答复".to_owned(),
        },
        Message {
            role: Role::User,
            content: "  保留空格\n".to_owned(),
        },
    ];
    req.parameters = Parameters {
        temperature: Some(2.),
        top_p: Some(0.),
        max_tokens: Some(131072),
        frequency_penalty: Some(-2.),
        presence_penalty: Some(2.),
        seed: Some(i32::MIN),
    };
    let (group, model, body) = req.encode(account).unwrap();
    assert_eq!((group, model), ("GPT", "gpt-5.6-sol"));
    let wire: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(
        wire,
        json!({
            "model":"gpt-5.6-sol","stream":true,
            "messages":[{"role":"system","content":"只答一句"},{"role":"assistant","content":"先前的答复"},{"role":"user","content":"  保留空格\n"}],
            "temperature":2.0,"top_p":0.0,"max_tokens":131072,
            "frequency_penalty":-2.0,"presence_penalty":2.0,"seed":-2147483648_i32,
        })
    );
}

#[test]
fn invalid_parameters_bad_identifiers_and_media_are_rejected_before_discovery() {
    let account = AccountId::new(Realm::Xingmang, 71).unwrap();
    let mut req = request(Realm::Xingmang);
    let base = Parameters::default();
    for parameters in [
        Parameters {
            temperature: Some(f64::NAN),
            ..base
        },
        Parameters {
            temperature: Some(2.01),
            ..base
        },
        Parameters {
            top_p: Some(-0.01),
            ..base
        },
        Parameters {
            max_tokens: Some(0),
            ..base
        },
        Parameters {
            max_tokens: Some(131073),
            ..base
        },
        Parameters {
            frequency_penalty: Some(2.1),
            ..base
        },
        Parameters {
            presence_penalty: Some(f64::INFINITY),
            ..base
        },
    ] {
        req.parameters = parameters;
        assert!(matches!(
            req.encode(account),
            Err(Problem::InvalidParameters)
        ));
    }
    req.parameters = base;
    for model in [
        "",
        "gpt\n-x",
        "https://remote.invalid",
        "gpt-image-2",
        "grok-imagine-video-1.5",
        "veo-3.1",
        "minimax-h3-base",
        "sora-2",
    ] {
        req.model = model.to_owned();
        assert!(
            matches!(req.encode(account), Err(Problem::Model)),
            "{model}"
        );
    }
    req.model = "gpt-5.6-sol".to_owned();
    req.group = "生图分组".to_owned();
    assert!(matches!(req.encode(account), Err(Problem::Model)));
    req.group = "😶".repeat(65);
    assert!(matches!(req.encode(account), Err(Problem::Group)));
}

#[test]
fn message_count_and_utf16_limits_include_all_roles_and_surrogate_pairs() {
    let account = AccountId::new(Realm::Legacy, 71).unwrap();
    let mut req = request(Realm::Legacy);
    req.messages[0].content = "😶".repeat(20_000);
    req.messages.resize(3, req.messages[0].clone());
    assert!(req.encode(account).is_ok());
    req.messages[0].content.push('字');
    assert!(matches!(req.encode(account), Err(Problem::InputLimit)));
    req.messages[0].content.pop();
    req.messages.push(Message {
        role: Role::System,
        content: "字".to_owned(),
    });
    assert!(matches!(req.encode(account), Err(Problem::InputLimit)));
    req.messages = vec![
        Message {
            role: Role::Assistant,
            content: "字".to_owned()
        };
        101
    ];
    assert!(matches!(req.encode(account), Err(Problem::InputLimit)));
    req.messages.pop();
    assert!(req.encode(account).is_ok());
    req.messages[0].content = "  \t\n".to_owned();
    assert!(matches!(req.encode(account), Err(Problem::InvalidMessages)));
    req.messages.clear();
    assert!(matches!(req.encode(account), Err(Problem::InvalidMessages)));
}

#[test]
fn the_global_turn_limit_releases_capacity_after_the_guard_drops() {
    let active = AtomicUsize::new(0);
    let mut turns: Vec<_> = (0..32)
        .map(|_| Slot::take(&active, MAX_TURNS).unwrap())
        .collect();
    assert!(matches!(Slot::take(&active, MAX_TURNS), Err(Failure::Busy)));
    turns.pop();
    assert!(Slot::take(&active, MAX_TURNS).is_ok());
    drop(turns);
    assert_eq!(active.load(Ordering::Acquire), 0);
}

#[test]
fn handles_for_one_login_share_the_four_turn_limit_and_never_survive_relogin() {
    let session = sample(Realm::Xingmang);
    let a = session.chat().unwrap();
    let b = session.chat().unwrap();
    let mut slots: Vec<_> = (0..4).map(|_| a.reserve().unwrap()).collect();
    assert!(matches!(b.reserve(), Err(Failure::Busy)));
    slots.pop();
    assert!(b.reserve().is_ok());
    assert!(session.sign_out());
    let replacement = sample(Realm::Xingmang);
    assert!(replacement.chat().unwrap().current());
    assert!(!a.current());
    assert_eq!(
        b.send(
            request(Realm::Xingmang),
            &AtomicBool::new(false),
            |_| panic!("no stale stream")
        ),
        Err(Problem::Service(Failure::Stale))
    );
}

#[test]
fn logout_drops_pending_text_and_rejects_a_late_finish() {
    let session = sample(Realm::Legacy);
    let chat = session.chat().unwrap();
    let stop = AtomicBool::new(false);
    let mut events = Vec::new();
    let mut emit = |event| events.push(event);
    let mut flow = Flow {
        attempt: Attempt::new(&chat, &stop),
        key_id: Some(41),
        stream: ChatStream::new(Realm::Legacy, Instant::now()),
        emit: &mut emit,
    };
    flow.headers(crate::chat_stream::ResponseHead::new(
        200,
        "text/event-stream",
    ));
    flow.push(b"data: {\"choices\":[{\"delta\":{\"content\":\"pending\"}}]}\n\n");
    assert!(session.sign_out());
    flow.push(b"data: [DONE]\n\n");
    assert_eq!(flow.outcome(), Outcome::Canceled);
    assert!(matches!(
        &events[..],
        [Event::End {
            outcome: Outcome::Canceled,
            ..
        }]
    ));
}

#[test]
fn a_stopped_turn_never_reaches_preparation() {
    let session = sample(Realm::Xingmang);
    let chat = session.chat().unwrap();
    let mut request = request(Realm::Xingmang);
    request.model.clear();
    let mut events = Vec::new();
    let result = chat.send(request, &AtomicBool::new(true), |event| events.push(event));
    assert_eq!(result, Ok(Outcome::Canceled));
    assert!(matches!(
        &events[..],
        [Event::End {
            outcome: Outcome::Canceled,
            ..
        }]
    ));
}
