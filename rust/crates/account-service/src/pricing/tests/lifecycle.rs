use super::*;

#[test]
fn legacy_never_dispatches_and_foreign_or_expired_logins_cannot_request_pricing() {
    let legacy = scripted(Legacy, |_, _| panic!("legacy requires no pricing call"));
    assert!(legacy.pricing().unwrap().read().unwrap().is_none());
    assert!(legacy.chat().unwrap().pricing().retry().unwrap().is_none());
    let auth = legacy.auth.as_ref().unwrap();
    assert_eq!(Call::Pricing(auth).path(Xingmang), Err(Failure::WrongRealm));
    assert!(matches!(
        decode::directory(auth, br#"{"success":true,"data":[]}"#),
        Err(Failure::WrongRealm)
    ));
    let session = login(Xingmang);
    let auth = session.auth.as_ref().unwrap();
    let main = Route {
        realm: Xingmang,
        line: Line::Primary,
    };
    assert_eq!(Call::Pricing(auth).validate(main), Ok(()));
    assert_eq!(
        Call::Pricing(auth).validate(session.owner.route),
        Err(Failure::WrongRealm)
    );
    assert_eq!(Call::Pricing(auth).path(Legacy), Err(Failure::WrongRealm));
    assert_eq!(Call::User(auth).limit(), 512 * 1024);
    for (token, expires_at_ms) in [("valid", Some(0)), ("", None), ("invalid\n", None)] {
        let bad = Bearer {
            account: auth.account,
            token: zeroize::Zeroizing::new(token.to_owned()),
            expires_at_ms,
        };
        assert_eq!(
            Call::Pricing(&bad).validate(main),
            Err(Failure::SessionLost)
        );
    }
    assert!(session.sign_out());
}

#[test]
fn fresh_logins_even_for_the_same_account_never_accept_previous_prices() {
    let mut session = login(Xingmang);
    let original = session.pricing().unwrap();
    let first = original.read().unwrap().unwrap();
    let same_id = login(Xingmang);
    let another = same_id.pricing().unwrap();
    assert!(first.current());
    assert!(!another.accepts(&first));
    assert!(!Arc::ptr_eq(&first.directory, &list(&same_id).directory));
    let Login::Verified(other) = Client::sample_alternate(Xingmang)
        .login("preview2@example.test", "sample-only", true)
        .unwrap()
    else {
        panic!("sample")
    };
    let second = list(&other);
    assert_eq!(second.per_call_usd("gpt-image-2", "图片模型"), Some(0.04));
    assert_eq!(first.per_call_usd("gpt-image-2", "图片模型"), Some(0.06));
    assert!(!original.accepts(&second));
    session.renew_sample_watch().unwrap();
    assert!(!first.current());
    assert!(matches!(original.retry(), Err(Failure::Stale)));
    let renewed = list(&session);
    assert!(!Arc::ptr_eq(&first.directory, &renewed.directory));
    assert!(!original.accepts(&renewed));
    assert!(session.chat().unwrap().pricing().accepts(&renewed));
    assert!(session.sign_out());
    assert!(same_id.sign_out());
    assert!(other.sign_out());
}

#[test]
fn account_changes_while_reading_discard_the_answer_before_return_or_cache() {
    let entered = Arc::new(Barrier::new(2));
    let release = Arc::new(Barrier::new(2));
    let arrived = entered.clone();
    let proceed = release.clone();
    let session = scripted(Xingmang, move |route, call| {
        if matches!(&call, Call::Pricing(_)) {
            arrived.wait();
            proceed.wait();
        }
        Offline.send(route, call)
    });
    let pricing = session.pricing().unwrap();
    let state = session.provisioning.clone();
    let job = std::thread::spawn(move || pricing.read());
    entered.wait();
    assert!(session.sign_out());
    release.wait();
    assert!(matches!(job.join().unwrap(), Err(Failure::Stale)));
    assert!(state.4.cache.lock().unwrap().is_none());
}

#[test]
fn failed_reads_are_throttled_until_retry_or_cooldown_and_expired_lists_hide_all_quotes() {
    let count = Arc::new(AtomicUsize::new(0));
    let calls = count.clone();
    let session = scripted(Xingmang, move |route, call| {
        if matches!(&call, Call::Pricing(_))
            && matches!(calls.fetch_add(1, Ordering::SeqCst), 0 | 2)
        {
            return Err(Failure::Timeout);
        }
        Offline.send(route, call)
    });
    let service = session.pricing().unwrap();
    assert!(matches!(service.read(), Err(Failure::Timeout)));
    assert!(matches!(
        session.chat().unwrap().pricing().read(),
        Err(Failure::Timeout)
    ));
    assert_eq!(count.load(Ordering::SeqCst), 1);
    let mut prices = service.retry().unwrap().unwrap();
    assert_eq!(count.load(Ordering::SeqCst), 2);
    assert!(service.accepts(&prices));
    let state = &session.provisioning.4;
    {
        let mut cache = state.cache.lock().unwrap();
        let entry = cache.as_mut().unwrap();
        entry.result = Err(Failure::Busy);
        Arc::get_mut(&mut prices.directory).unwrap().loaded = Instant::now() - MAX_AGE;
        entry.result = Ok(prices.directory.clone());
    }
    assert!(!prices.current());
    assert!(!service.accepts(&prices));
    assert!(prices.rows().is_empty());
    assert!(prices.video_prices().is_empty());
    assert!(matches!(service.read(), Err(Failure::Timeout)));
    assert_eq!(count.load(Ordering::SeqCst), 3);
    state.cache.lock().unwrap().as_mut().unwrap().completed = Instant::now() - RETRY_DELAY;
    assert!(service.read().unwrap().unwrap().current());
    assert_eq!(count.load(Ordering::SeqCst), 4);
    assert!(session.sign_out());
}

#[test]
fn explicitly_retry_an_unreadable_empty_directory_without_pounding_the_site_on_reopen() {
    let total = Arc::new(AtomicUsize::new(0));
    let calls = total.clone();
    let session = scripted(Xingmang, move |route, call| {
        if matches!(&call, Call::Pricing(_)) && calls.fetch_add(1, Ordering::SeqCst) == 0 {
            return response(json!({"success":true,"data":[]}));
        }
        Offline.send(route, call)
    });
    let service = session.pricing().unwrap();
    assert!(service.read().unwrap().unwrap().rows().is_empty());
    assert!(
        session
            .chat()
            .unwrap()
            .pricing()
            .read()
            .unwrap()
            .unwrap()
            .rows()
            .is_empty()
    );
    assert_eq!(total.load(Ordering::SeqCst), 1);
    assert!(!service.retry().unwrap().unwrap().rows().is_empty());
    assert_eq!(total.load(Ordering::SeqCst), 2);
    assert!(session.sign_out());
}

#[test]
fn response_size_limit_is_four_mib_only_for_the_price_directory() {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let session = scripted(Xingmang, move |route, call| {
        if matches!(&call, Call::Pricing(_)) {
            let extra = usize::from(counter.fetch_add(1, Ordering::SeqCst) == 0);
            let mut body = br#"{"success":true,"data":[]}"#.to_vec();
            body.resize(MAX_BYTES + extra, b' ');
            return Ok(Response {
                status: 200,
                body: Body::new(body),
            });
        }
        Offline.send(route, call)
    });
    let pricing = session.pricing().unwrap();
    assert!(matches!(pricing.read(), Err(Failure::Network)));
    assert!(pricing.retry().unwrap().unwrap().rows().is_empty());
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert!(session.sign_out());
}

#[test]
fn server_messages_and_redirects_remain_typed_failures() {
    for (status, expected) in [
        (301, Failure::Network),
        (401, Failure::SessionLost),
        (403, Failure::Restricted),
        (429, Failure::RateLimited),
        (503, Failure::Network),
    ] {
        let session = scripted(Xingmang, move |route, call| {
            if matches!(&call, Call::Pricing(_)) {
                return Ok(Response {
                    status,
                    body: Body::new(
                        br#"{"success":true,"data":[],"message":"private-token"}"#.to_vec(),
                    ),
                });
            }
            Offline.send(route, call)
        });
        assert_eq!(session.pricing().unwrap().read().err(), Some(expected));
        assert!(session.sign_out());
    }
}
