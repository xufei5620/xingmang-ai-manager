use super::*;
use crate::{Body, Exchange, Response, Route};
use std::collections::VecDeque;

type Reply = std::result::Result<&'static str, Failure>;
const STATUS: &str = r#"{"success":true,"data":{"quota_per_unit":100}}"#;
const PRIMARY: &str =
    r#"{"success":true,"data":{"id":71,"aff_quota":100,"aff_history_quota":400}}"#;
const LEGACY: &str =
    r#"{"code":0,"data":{"user_id":71,"aff_quota":3.456789012345678912,"aff_history_quota":4}}"#;
const POST: &str = r#"{"success":true}"#;

#[test]
fn an_in_flight_response_cannot_replace_a_switched_session_or_queue_a_second_click() {
    use std::sync::mpsc::{Receiver, Sender, channel};
    use std::time::Duration;

    struct Paused {
        started: Sender<()>,
        resume: Mutex<Receiver<()>>,
    }
    impl Exchange for Paused {
        fn practice_keys(&self) -> bool {
            true
        }
        fn chat_example(&self) -> bool {
            true
        }

        fn send(&self, _: Route, call: Call<'_>) -> std::result::Result<Response, Failure> {
            let Call::Invite(_, op) = call else {
                panic!("unexpected operation")
            };
            assert!(op.transfer.is_none());
            self.started.send(()).unwrap();
            self.resume
                .lock()
                .unwrap()
                .recv_timeout(Duration::from_secs(10))
                .unwrap();
            Ok(Response {
                status: 200,
                body: Body::new(LEGACY.as_bytes().to_vec()),
            })
        }
    }

    let mut session = login(Realm::Legacy);
    let (started, wait) = channel();
    let (resume, rx) = channel();
    session.owner.wire = Arc::new(Paused {
        started,
        resume: Mutex::new(rx),
    });
    let worker = session.invites().unwrap();
    let other = session.invites().unwrap();
    let handle = std::thread::spawn(move || worker.load());
    wait.recv_timeout(Duration::from_secs(10)).unwrap();
    assert!(matches!(other.load(), Err(Problem::Service(Failure::Busy))));
    session.renew_sample_watch().unwrap();
    resume.send(()).unwrap();
    assert!(matches!(
        handle.join().unwrap(),
        Err(Problem::Service(Failure::Stale))
    ));
    assert!(!other.current());
}

#[test]
fn an_unexpected_primary_remainder_does_not_offer_another_transfer() {
    for read in [
        r#"{"success":true,"data":{"id":71,"aff_quota":66}}"#,
        r#"{"success":true,"data":{"id":71,"aff_quota":99}}"#,
        r#"{"success":true,"data":{"id":71,"aff_quota":120}}"#,
    ] {
        let (session, script) = Script::start(
            Realm::Xingmang,
            &[
                Ok(STATUS),
                Ok(PRIMARY),
                Ok(STATUS),
                Ok(PRIMARY),
                Ok(POST),
                Ok(STATUS),
                Ok(read),
            ],
            false,
        );
        let service = session.invites().unwrap();
        let page = service.load().unwrap();
        let review = service.review(&page, "0.35").unwrap();
        assert!(matches!(
            service.confirm(review),
            Ok(Outcome::Transferred(None))
        ));
        assert!(service.review(&page, "0.35").is_err());
        assert_eq!(script.writes(), 1);
    }
}

struct Script {
    replies: Mutex<VecDeque<Reply>>,
    calls: Mutex<Vec<(String, Option<String>)>>,
    online: bool,
}

impl Script {
    fn start(realm: Realm, replies: &[Reply], online: bool) -> (Session, Arc<Self>) {
        let mut session = login(realm);
        let script = Arc::new(Self {
            replies: Mutex::new(replies.iter().copied().collect()),
            calls: Mutex::default(),
            online,
        });
        session.owner.wire = script.clone();
        (session, script)
    }

    fn writes(&self) -> usize {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, body)| body.is_some())
            .count()
    }
}

impl Exchange for Script {
    fn online(&self) -> bool {
        self.online
    }

    fn send(&self, route: Route, call: Call<'_>) -> std::result::Result<Response, Failure> {
        assert_eq!(route.line, Line::Direct);
        let (path, body) = match call {
            Call::Logout(_) => return Err(Failure::Offline),
            Call::Status => ("/api/status".into(), None),
            Call::Invite(auth, op) => {
                let path = op.path(route.realm, auth.account)?.into_owned();
                #[cfg(feature = "https")]
                assert_eq!(
                    op.method(),
                    if op.transfer.is_some() {
                        reqwest::Method::POST
                    } else {
                        reqwest::Method::GET
                    }
                );
                let body = op.body().map(|b| String::from_utf8(b.to_vec()).unwrap());
                (path, body)
            }
            _ => panic!("unexpected operation"),
        };
        self.calls.lock().unwrap().push((path, body));
        let raw = self
            .replies
            .lock()
            .unwrap()
            .pop_front()
            .expect("unexpected retry")?;
        Ok(Response {
            status: 200,
            body: Body::new(raw.as_bytes().to_vec()),
        })
    }
}

#[test]
fn fixed_routes_and_bodies_only_follow_explicit_confirmation() {
    let next = r#"{"success":true,"data":{"id":71,"aff_quota":65,"aff_history_quota":400}}"#;
    let (session, script) = Script::start(
        Realm::Xingmang,
        &[
            Ok(STATUS),
            Ok(PRIMARY),
            Ok(STATUS),
            Ok(PRIMARY),
            Ok(POST),
            Ok(STATUS),
            Ok(next),
        ],
        false,
    );
    let service = session.invites().unwrap();
    let page = service.load().unwrap();
    assert_eq!(page.preview("0.345").unwrap(), "0.35");
    drop(service.review(&page, "1").unwrap());
    assert_eq!(script.calls.lock().unwrap().len(), 2);
    let updated = transfer(&service, &page, "0.345");
    assert_eq!(updated.available, "0.65");
    assert_eq!(script.writes(), 1);
    let calls = script.calls.lock().unwrap();
    assert_eq!(calls[1], ("/api/user/self".into(), None));
    assert_eq!(
        calls[4],
        (
            "/api/user/aff_transfer".into(),
            Some(r#"{"quota":35}"#.into())
        )
    );

    let end = r#"{"code":0,"data":{"aff_quota":0,"aff_history_quota":4}}"#;
    let (legacy, wire) = Script::start(
        Realm::Legacy,
        &[
            Ok(LEGACY),
            Ok(LEGACY),
            Ok(r#"{"code":0,"data":null}"#),
            Ok(end),
        ],
        false,
    );
    let service = legacy.invites().unwrap();
    let page = service.load().unwrap();
    assert_eq!(page.available, "3.456789012345678912");
    assert_eq!(transfer(&service, &page, "1").available, "0");
    let calls = wire.calls.lock().unwrap();
    assert_eq!(calls.len(), 4);
    assert_eq!(calls[0], ("/api/v1/user/aff".into(), None));
    assert_eq!(calls[1], calls[0]);
    assert_eq!(
        calls[2],
        ("/api/v1/user/aff/transfer".into(), Some("{}".into()))
    );
    assert_eq!(calls[3], calls[0]);
}

#[test]
fn even_a_sub_micro_change_or_a_new_conversion_factor_requires_fresh_review() {
    let changed = r#"{"code":0,"data":{"aff_quota":3.456789012345678913}}"#;
    let (session, wire) = Script::start(Realm::Legacy, &[Ok(LEGACY), Ok(changed)], false);
    let service = session.invites().unwrap();
    let page = service.load().unwrap();
    let review = service.review(&page, &page.available).unwrap();
    let Outcome::Changed(new) = service.confirm(review).unwrap() else {
        panic!()
    };
    assert_eq!(new.available, "3.456789012345678913");
    assert_eq!(wire.writes(), 0);
    assert!(service.review(&page, "1").is_err());
    assert_eq!(service.review(&new, "").unwrap().amount(), new.available);

    let changed = r#"{"success":true,"data":{"quota_per_unit":200}}"#;
    let (session, wire) = Script::start(
        Realm::Xingmang,
        &[Ok(STATUS), Ok(PRIMARY), Ok(changed), Ok(PRIMARY)],
        false,
    );
    let service = session.invites().unwrap();
    let page = service.load().unwrap();
    let review = service.review(&page, ".25").unwrap();
    let Outcome::Changed(new) = service.confirm(review).unwrap() else {
        panic!()
    };
    assert_eq!(new.available, "0.5");
    assert_eq!(wire.writes(), 0);
}

#[test]
fn malformed_or_lost_receipts_retire_the_page_and_never_retry_a_post() {
    for answer in [
        Err(Failure::Timeout),
        Err(Failure::Network),
        Ok("<html>denied</html>"),
        Ok(r#"{"success":true}"#),
        Ok(r#"{"code":0}"#),
        Ok(r#"{"code":0,"data":{"user_id":92}}"#),
        Ok(r#"{"code":0,"data":null,"success":true}"#),
        Ok(r#"{"code":0,"code":0,"data":null}"#),
    ] {
        let (session, script) =
            Script::start(Realm::Legacy, &[Ok(LEGACY), Ok(LEGACY), answer], false);
        let service = session.invites().unwrap();
        let page = service.load().unwrap();
        let review = service.review(&page, "1").unwrap();
        assert!(matches!(service.confirm(review), Err(Problem::Unconfirmed)));
        assert!(service.review(&page, "1").is_err());
        assert_eq!(script.writes(), 1);
        assert_eq!(script.calls.lock().unwrap().len(), 3);
    }
}

#[test]
fn an_acknowledged_transfer_with_a_failed_or_lagging_reread_is_never_reposted() {
    for reread in [
        Err(Failure::Timeout),
        Ok(LEGACY),
        Ok(r#"{"code":0,"data":{"aff_quota":0.000000000000000001}}"#),
    ] {
        let (session, script) = Script::start(
            Realm::Legacy,
            &[
                Ok(LEGACY),
                Ok(LEGACY),
                Ok(r#"{"code":0,"data":{}}"#),
                reread,
            ],
            false,
        );
        let service = session.invites().unwrap();
        let page = service.load().unwrap();
        let review = service.review(&page, "1").unwrap();
        assert!(matches!(
            service.confirm(review),
            Ok(Outcome::Transferred(None))
        ));
        assert!(service.review(&page, "1").is_err());
        assert_eq!(script.writes(), 1);
        assert_eq!(script.calls.lock().unwrap().len(), 4);
    }
}

#[test]
fn wrong_realm_invalid_quotas_and_online_preview_cannot_create_transfer_requests() {
    for realm in [Realm::Xingmang, Realm::Legacy] {
        let (reads, transfer, wrong) = if realm == Realm::Xingmang {
            (
                vec![Ok(STATUS), Ok(PRIMARY)],
                Transfer::Quota(1),
                Transfer::Legacy,
            )
        } else {
            (vec![Ok(LEGACY)], Transfer::Legacy, Transfer::Quota(1))
        };
        let (session, wire) = Script::start(realm, &reads, true);
        let connected = session.invites().unwrap();
        let page = connected.load().unwrap();
        assert!(!connected.practice());
        assert!(matches!(
            connected.review(&page, "1"),
            Err(Problem::Service(Failure::Restricted))
        ));
        assert!(Operation::new(&connected, Some(transfer)).is_err());
        assert_eq!(wire.writes(), 0);
        let session = login(realm);
        let service = session.invites().unwrap();
        assert!(Operation::new(&service, Some(wrong)).is_err());
        let op = Operation::new(&service, Some(transfer)).unwrap();
        assert!(op.path(realm, AccountId::new(realm, 72).unwrap()).is_err());
        for n in [0, amount::SAFE_MAX + 1, u64::MAX] {
            assert!(Operation::new(&service, Some(Transfer::Quota(n))).is_err());
        }
    }
}
