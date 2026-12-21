use super::*;
use crate::{
    AccountId, Bearer, Body, Client, Exchange, Line, Login, Realm, Response, Route, Session,
    orders::{Operation, State},
};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};

fn session(realm: Realm, line: Line) -> Session {
    let name = match realm {
        Realm::Xingmang => "preview",
        Realm::Legacy => "preview@example.test",
    };
    let Login::Verified(login) = Client::sample_on_line(realm, line)
        .login(name, "sample-only", true)
        .unwrap()
    else {
        panic!("expected a synthetic account");
    };
    login
}

fn list(auth: &Bearer) -> Call<'_> {
    list_with(auth, None)
}

fn list_with<'a>(auth: &'a Bearer, practice: Option<&'a State>) -> Call<'a> {
    Call::Orders(
        auth,
        Operation::List {
            account: auth.account,
            page: 1,
            page_size: 10,
            keyword: "",
            practice,
        },
    )
}

#[test]
fn both_synthetic_logins_reject_each_others_commerce_requests() {
    for realm in [Realm::Xingmang, Realm::Legacy] {
        let first = session(realm, Line::Primary);
        let Login::Verified(other) = Client::sample_alternate(realm)
            .login("preview2@example.test", "sample-only", true)
            .unwrap()
        else {
            panic!("expected another synthetic account");
        };
        for (one, two) in [(&first, &other), (&other, &first)] {
            let own = one.auth.as_deref().unwrap();
            let foreign = two.auth.as_deref().unwrap();
            let state = Some(one.provisioning.orders());
            let other_state = Some(two.provisioning.orders());
            assert!(one.owner.request(list_with(own, state)).is_ok());
            assert!(one.owner.request(list_with(foreign, other_state)).is_err());
            let fake = Bearer {
                account: one.profile.account,
                token: foreign.token.clone(),
                expires_at_ms: None,
            };
            assert!(one.owner.request(list_with(&fake, state)).is_err());
        }
    }
}

struct Probe {
    route: Route,
    count: AtomicUsize,
    invalidate: Mutex<Option<Arc<()>>>,
    answer: Mutex<Option<Result<Response, Failure>>>,
}

impl Probe {
    fn attach(permit: &mut Installation, answer: Result<Response, Failure>) -> Arc<Self> {
        let probe = Arc::new(Self {
            route: permit.owner.route,
            count: 0.into(),
            invalidate: Mutex::new(None),
            answer: Mutex::new(Some(answer)),
        });
        permit.owner.wire = probe.clone();
        probe
    }
}

impl Exchange for Probe {
    fn send(&self, route: Route, call: Call<'_>) -> Result<Response, Failure> {
        assert_eq!(route.realm, self.route.realm);
        assert_eq!(route.line, self.route.line);
        assert_eq!(call.limit(), 512 * 1024);
        assert!(matches!(call, Call::Orders(..) | Call::Topup(..)));
        self.count.fetch_add(1, Ordering::SeqCst);
        self.invalidate.lock().unwrap().take();
        self.answer
            .lock()
            .unwrap()
            .take()
            .expect("unexpected retry")
    }
}

fn response(status: u16, body: Vec<u8>) -> Response {
    Response {
        status,
        body: Body::new(body),
    }
}

#[test]
fn a_write_timeout_never_retries_or_switches_routes() {
    for realm in [Realm::Xingmang, Realm::Legacy] {
        for line in [Line::Primary, Line::Direct] {
            let login = session(realm, line);
            let mut permit = login.installation().unwrap();
            let auth = permit.authorized().unwrap();
            let probe = Probe::attach(&mut permit, Err(Failure::Timeout));
            let call = Call::Topup(&auth, crate::topup::test_redeem(auth.account));
            assert_eq!(request(&permit, call), Err(Failure::Timeout));
            assert_eq!(probe.count.load(Ordering::SeqCst), 1);
        }
    }
}

#[test]
fn a_response_is_discarded_if_the_session_ends_during_send() {
    let mut login = session(Realm::Legacy, Line::Direct);
    let mut permit = login.installation().unwrap();
    let auth = permit.authorized().unwrap();
    let probe = Probe::attach(&mut permit, Ok(response(200, br#"{"code":0}"#.to_vec())));
    *probe.invalidate.lock().unwrap() = login.active.take();
    assert_eq!(request(&permit, list(&auth)), Err(Failure::Stale));
    assert_eq!(request(&permit, list(&auth)), Err(Failure::Stale));
    assert_eq!(probe.count.load(Ordering::SeqCst), 1);
}

#[test]
fn an_equivalent_login_cannot_submit_through_another_permit() {
    let login = session(Realm::Xingmang, Line::Primary);
    let other = session(Realm::Xingmang, Line::Primary);
    let mut permit = login.installation().unwrap();
    let auth = other.auth.as_deref().unwrap();
    assert_eq!(auth.account, permit.account());
    let probe = Probe::attach(&mut permit, Err(Failure::Offline));
    assert_eq!(request(&permit, list(auth)), Err(Failure::Stale));
    assert_eq!(request(&permit, Call::Status), Err(Failure::WrongRealm));
    assert_eq!(probe.count.load(Ordering::SeqCst), 0);
}

#[test]
fn a_foreign_site_expired_login_or_invalid_header_is_rejected_before_send() {
    for realm in [Realm::Xingmang, Realm::Legacy] {
        let route = Route {
            realm,
            line: Line::Direct,
        };
        let mut auth = Bearer {
            account: AccountId::new(realm, 71).unwrap(),
            token: zeroize::Zeroizing::new("example".into()),
            expires_at_ms: None,
        };
        let other = Route {
            realm: match realm {
                Realm::Xingmang => Realm::Legacy,
                Realm::Legacy => Realm::Xingmang,
            },
            ..route
        };
        assert_eq!(list(&auth).validate(other), Err(Failure::WrongRealm));
        auth.expires_at_ms = Some(0);
        assert_eq!(list(&auth).validate(route), Err(Failure::SessionLost));
        auth.expires_at_ms = None;
        auth.token.push('\n');
        assert_eq!(list(&auth).validate(route), Err(Failure::SessionLost));
    }
}

#[test]
fn transport_failures_never_surface_raw_error_messages_or_redirects() {
    let login = session(Realm::Xingmang, Line::Direct);
    let mut permit = login.installation().unwrap();
    let auth = permit.authorized().unwrap();
    for (status, expected) in [
        (302, Failure::Network),
        (401, Failure::SessionLost),
        (403, Failure::Restricted),
        (408, Failure::Timeout),
        (429, Failure::RateLimited),
        (503, Failure::Network),
        (504, Failure::Timeout),
    ] {
        let body = br#"{"message":"private-server-content"}"#.to_vec();
        Probe::attach(&mut permit, Ok(response(status, body)));
        assert_eq!(request(&permit, list(&auth)), Err(expected));
    }
    for invalid in [vec![b' '; 512 * 1024 + 1], vec![0xff]] {
        Probe::attach(&mut permit, Ok(response(200, invalid)));
        assert_eq!(request(&permit, list(&auth)), Err(Failure::Network));
    }
    let raw = r#"{"success":false,"message":"business rejection"}"#;
    Probe::attach(&mut permit, Ok(response(200, raw.as_bytes().to_vec())));
    assert_eq!(request(&permit, list(&auth)).unwrap(), raw);
}
