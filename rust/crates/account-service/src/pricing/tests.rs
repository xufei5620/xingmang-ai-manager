use super::*;
mod catalog;
mod lifecycle;
use crate::{
    Client, Login,
    sample::Offline,
    transport::{Body, Exchange, Response, Route},
};
use serde_json::{Value, json};
use std::sync::{
    Barrier,
    atomic::{AtomicUsize, Ordering},
};
use xingmang_account_core::Realm::{Legacy, Xingmang};

type Reply = Result<Response, Failure>;
struct Script<F>(F);

impl<F: Fn(Route, Call<'_>) -> Reply + Sync + Send> Exchange for Script<F> {
    fn send(&self, route: Route, call: Call<'_>) -> Reply {
        (self.0)(route, call)
    }
}

fn login(realm: Realm) -> Session {
    let name = if realm == Legacy {
        "preview@example.test"
    } else {
        "preview"
    };
    let Login::Verified(session) = Client::sample_on_line(realm, Line::Direct)
        .login(name, "sample-only", true)
        .unwrap()
    else {
        panic!("expected a preview login")
    };
    session
}

fn scripted(realm: Realm, f: impl Fn(Route, Call<'_>) -> Reply + Sync + Send + 'static) -> Session {
    let mut session = login(realm);
    session.owner.wire = Arc::new(Script(f));
    session
}

fn response(value: Value) -> Reply {
    Ok(Response {
        status: 200,
        body: Body::new(value.to_string().into_bytes()),
    })
}

fn list(session: &Session) -> PriceList {
    session.pricing().unwrap().read().unwrap().unwrap()
}

#[test]
fn sample_prices_have_already_applied_each_group_ratio() {
    let session = login(Xingmang);
    let prices = list(&session);
    assert_eq!(prices.groups(), ["图片模型", "Claude-MAX", "GPT"]);
    assert_eq!(prices.per_call_usd("gpt-image-2", "图片模型"), Some(0.06));
    assert_eq!(
        prices.estimate_usd("grok-imagine-video-1.5", "图片模型", 3),
        Some(2.4)
    );
    assert_eq!(
        prices.estimate_usd("minimax-h3-mini", "图片模型", 1),
        Some(0.003)
    );
    assert_eq!(prices.estimate_usd("minimax-h3-mini", "图片模型", 0), None);
    for (model, group) in [
        ("minimax-h3-base", "图片模型"),
        ("minimax-h3-fast", "图片模型"),
        ("gpt-5.6-sol", "GPT"),
        ("gpt-image-2", "GPT"),
        ("gpt-image-2", "auto"),
        ("gpt-image-2", ""),
        ("GPT-IMAGE-2", "图片模型"),
        ("", "图片模型"),
    ] {
        assert_eq!(prices.estimate_usd(model, group, 1), None);
    }
    assert!(prices.rows().iter().any(|row| row.model == "gpt-5.6-sol"
        && row.kind
            == PriceKind::Token {
                input: 1.25,
                output: 10.0
            }));
    assert!(
        prices
            .video_prices()
            .iter()
            .any(|row| row.model == "minimax-h3-base" && row.per_call_usd.is_none())
    );
    assert!(
        prices
            .video_prices()
            .iter()
            .any(|row| row.model == "grok-imagine-video-1.5" && row.per_call_usd == Some(0.80))
    );
    assert!(session.sign_out());
    assert!(!prices.current());
    assert!(prices.rows().is_empty());
    assert!(prices.groups().is_empty());
    assert!(prices.video_prices().is_empty());
    assert_eq!(prices.per_call_usd("gpt-image-2", "图片模型"), None);
}

#[test]
fn only_explicit_reads_dispatch_and_all_handles_share_the_login_and_route() {
    let total = Arc::new(AtomicUsize::new(0));
    let calls = total.clone();
    let session = scripted(Xingmang, move |route, call| {
        if let Call::Pricing(auth) = &call {
            assert_eq!(auth.account.user_id(), 71);
            assert_eq!(route.realm, Xingmang);
            assert_eq!(route.line, Line::Primary);
            assert_eq!(route.host(), "xm.solov.cc");
            assert_eq!(call.path(route.realm).unwrap(), "/api/pricing");
            assert_eq!(call.limit(), 4 * 1024 * 1024);
            calls.fetch_add(1, Ordering::SeqCst);
        }
        Offline.send(route, call)
    });
    let pricing = session.pricing().unwrap();
    let chat = session.chat().unwrap().pricing();
    assert_eq!(total.load(Ordering::SeqCst), 0);
    let barrier = Arc::new(Barrier::new(2));
    let start = barrier.clone();
    let worker = std::thread::spawn(move || {
        start.wait();
        chat.read().unwrap().unwrap()
    });
    barrier.wait();
    let first = pricing.read().unwrap().unwrap();
    let second = worker.join().unwrap();
    assert!(Arc::ptr_eq(&first.directory, &second.directory));
    assert!(pricing.accepts(&second));
    assert!(pricing.retry().unwrap().is_some());
    assert_eq!(total.load(Ordering::SeqCst), 1);
    assert_eq!(session.owner.route.line, Line::Direct);
    assert!(session.sign_out());
    assert!(matches!(pricing.read(), Err(Failure::Stale)));
}
