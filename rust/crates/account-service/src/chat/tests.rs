use super::*;
use crate::{Client, Login};

mod input;
mod relay;

pub(super) fn sample(realm: Realm) -> Session {
    let client = Client::sample(realm);
    let username = if realm == Realm::Xingmang {
        "preview"
    } else {
        "preview@example.test"
    };
    let Login::Verified(session) = client.login(username, "example", true).unwrap() else {
        panic!("missing synthetic session");
    };
    session
}

fn request(realm: Realm) -> Request {
    Request {
        group: if realm == Realm::Legacy {
            "Codex_pro"
        } else {
            "GPT"
        }
        .to_owned(),
        model: "gpt-5.6-sol".to_owned(),
        messages: vec![Message {
            role: Role::User,
            content: "本地测试".to_owned(),
        }],
        parameters: Parameters::default(),
    }
}

#[test]
fn image_access_stays_with_the_authenticated_exchange_and_cannot_submit_text() {
    for realm in [Realm::Xingmang, Realm::Legacy] {
        let session = sample(realm);
        let chat = session.chat().unwrap();
        let stop = AtomicBool::new(false);
        let image = "图片模型";
        let deadline = Instant::now() + std::time::Duration::from_secs(320);
        assert!(
            chat.groups()
                .unwrap()
                .iter()
                .any(|g| g.name == image && g.image)
        );
        let models = chat.models(image).unwrap();
        let video_models = [
            "grok-imagine-video-1.5",
            "grok-imagine-video",
            "minimax-h3-base",
            "minimax-h3-fast",
            "minimax-h3-mini",
        ];
        let mut expected = vec![
            "gpt-image-2.6-flare",
            "gpt-image-2",
            "gemini-3-pro-image-preview",
            "grok-imagine-image",
        ];
        if realm == Realm::Xingmang {
            expected.extend(video_models);
        } else {
            for model in video_models {
                assert!(matches!(
                    chat.for_video(image, model, &stop, deadline),
                    Err(Problem::Model)
                ));
            }
        }
        assert_eq!(models, expected);
        for model in models {
            let access = if video_models.contains(&model.as_str()) {
                assert!(matches!(
                    chat.for_image(image, &model, &stop, deadline),
                    Err(Problem::Model)
                ));
                chat.for_video(image, &model, &stop, deadline).unwrap()
            } else {
                assert!(matches!(
                    chat.for_video(image, &model, &stop, deadline),
                    Err(Problem::Model)
                ));
                chat.for_image(image, &model, &stop, deadline).unwrap()
            };
            assert!(access.permit.current());
            assert!(access.key.is_empty());
            assert!(access.key_id.is_none());
            let mut text = request(realm);
            text.group = image.into();
            text.model = model;
            assert_eq!(
                chat.send(text, &stop, |_| unreachable!()),
                Err(Problem::Model)
            );
        }
        let mut text = request(realm);
        assert!(matches!(
            chat.for_image(&text.group, &text.model, &stop, deadline),
            Err(Problem::Model)
        ));
        assert!(matches!(
            chat.for_image(&text.group, "gpt-image-2", &stop, deadline),
            Err(Problem::Model)
        ));
        text.group = image.into();
        assert_eq!(
            chat.send(text, &stop, |_| unreachable!()),
            Err(Problem::Model)
        );
        stop.store(true, Ordering::Release);
        assert!(matches!(
            chat.for_image(image, "gpt-image-2", &stop, deadline),
            Err(Problem::Stopped)
        ));
        stop.store(false, Ordering::Release);
        assert!(session.sign_out());
        assert!(
            chat.for_image(image, "gpt-image-2", &stop, deadline)
                .is_err()
        );
    }
}

#[test]
fn sample_login_never_sends_the_message_and_stopping_releases_the_attempt() {
    for realm in [Realm::Xingmang, Realm::Legacy] {
        let session = sample(realm);
        let chat = session.chat().unwrap();
        let request = request(realm);
        assert!(
            chat.groups()
                .unwrap()
                .iter()
                .any(|g| g.name == request.group)
        );
        assert!(
            chat.models(&request.group)
                .unwrap()
                .contains(&request.model)
        );
        let stop = AtomicBool::new(false);
        let mut count = 0;
        let result = chat
            .send(request, &stop, |event| {
                if let Event::Delta { reasoning, .. } = event {
                    assert!(reasoning.contains("演示"));
                    stop.store(true, Ordering::Release);
                }
                count += 1;
            })
            .unwrap();
        assert_eq!(result, Outcome::Canceled);
        assert_eq!(count, 2);
        assert_eq!(chat.shared.active.load(Ordering::Acquire), 0);
        assert!(session.sign_out());
        assert!(!chat.current());
        assert!(chat.groups().is_err());
    }
}
