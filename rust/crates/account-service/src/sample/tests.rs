use super::*;
use crate::{
    Client, Login, Session,
    filters::Filters,
    keys::{NewKey, Query},
    reports::Spend,
};
use std::sync::Arc;
use xingmang_billing_core::usage::UsageRange;

fn login(realm: Realm, second: bool) -> Session {
    let (client, name, password) = if second {
        (
            Client::sample_alternate(realm),
            "preview2@example.test",
            "sample-only",
        )
    } else if realm == Realm::Xingmang {
        (Client::sample(realm), "preview", "example")
    } else {
        (Client::sample(realm), "preview@example.test", "example")
    };
    let Login::Verified(session) = client.login(name, password, true).unwrap() else {
        panic!("the two bundled logins must not need a second factor");
    };
    session
}

#[test]
fn both_sites_keep_identity_after_refresh_and_reject_the_other_login() {
    for realm in [Realm::Xingmang, Realm::Legacy] {
        let second = Client::sample_alternate(realm);
        assert!(!second.wire.online());
        assert!(matches!(
            second.login("preview@example.test", "sample-only", true),
            Err(Failure::Credentials)
        ));
        assert!(matches!(
            second.login("preview2@example.test", "wrong", true),
            Err(Failure::Credentials)
        ));
        let mut first = login(realm, false);
        let mut other = login(realm, true);
        assert!(
            first
                .owner
                .request(Call::User(other.auth.as_ref().unwrap()))
                .is_err()
        );
        assert!(
            other
                .owner
                .request(Call::User(first.auth.as_ref().unwrap()))
                .is_err()
        );
        first.refresh_profile().unwrap();
        other.refresh_profile().unwrap();
        assert_eq!(first.profile().account.user_id(), 71);
        assert_eq!(
            first.profile().email.as_deref(),
            Some("preview@example.test")
        );
        assert_eq!(other.profile().account.user_id(), 72);
        assert_eq!(other.profile().account.realm(), realm);
        assert_eq!(
            other.profile().email.as_deref(),
            Some("preview2@example.test")
        );
        assert_eq!(other.profile().name, "山谷工作室");
        assert_eq!(other.display_name(), Some("山谷工作室"));
        other.update_display_name("山谷设计部").unwrap();
        other.renew_sample_watch().unwrap();
        other.refresh_profile().unwrap();
        assert_eq!(other.display_name(), Some("山谷设计部"));
        assert_ne!(first.display_name(), other.display_name());
        let fresh = login(realm, true);
        assert_eq!(fresh.display_name(), Some("山谷工作室"));
        assert!(fresh.sign_out());
        assert!(first.sign_out());
        assert!(other.sign_out());
    }
}

#[test]
fn the_second_wallet_has_no_history_from_the_first_user() {
    for realm in [Realm::Xingmang, Realm::Legacy] {
        let sample = login(realm, true);
        let (_screen, read) = sample.reports().unwrap();
        let summary = read.overview(UsageRange::Days7).unwrap();
        assert_eq!(summary.owner, sample.profile().account);
        assert_eq!(
            summary.wallet_micro_usd,
            Some(if realm == Realm::Xingmang {
                7_250_000
            } else {
                18_750_000
            })
        );
        assert!(summary.subscription_known && summary.plan.is_none());
        match summary.spend {
            Spend::Trend(usage) => {
                assert_eq!(usage.totals.tokens, 0);
                assert!(usage.top_models.is_empty());
            }
            Spend::AllTime {
                requests,
                tokens,
                cost_usd,
            } => {
                assert_eq!((requests, tokens, cost_usd), (0, 0, 0.0));
            }
        }
        let (_screen, reader) = sample.reports().unwrap();
        let logs = reader
            .entries(Filters::default(), UsageRange::Days7, 1, 20)
            .unwrap();
        assert_eq!(logs.owner, sample.profile().account);
        assert_eq!(logs.page.total, 0);
        assert!(logs.page.records.is_empty());
        assert!(sample.sign_out());
    }
}

#[test]
fn key_rows_mutations_and_model_grants_are_owned_by_the_original_session() {
    for realm in [Realm::Xingmang, Realm::Legacy] {
        let first = login(realm, false);
        let mut other = login(realm, true);
        let a = first.keys().unwrap();
        let b = other.keys().unwrap();
        let primary = a.list(&Query::default()).unwrap();
        let secondary = b.list(&Query::default()).unwrap();
        assert!(primary.keys.iter().all(|k| (100..105).contains(&k.id())));
        assert!(
            secondary
                .keys
                .iter()
                .all(|k| (7200..7205).contains(&k.id()))
        );
        assert_eq!((primary.total, secondary.total), (5, 5));
        assert!(a.reveal(&secondary.keys[0]).is_err());
        assert!(b.reveal(&primary.keys[0]).is_err());

        b.create(&NewKey {
            name: "山谷项目用量".into(),
            group: b.groups().unwrap()[0].clone(),
            ..Default::default()
        })
        .unwrap();
        let page = b.list(&Query::default()).unwrap();
        let new = page.keys.iter().find(|key| key.id() == 7205).unwrap();
        let revealed = b.reveal(new).unwrap();
        let value = revealed.expose().unwrap();
        assert!(other.owner.request(Call::Models(realm, value)).is_ok());
        assert!(first.owner.request(Call::Models(realm, value)).is_err());
        assert_eq!(a.list(&Query::default()).unwrap().total, 5);
        other.renew_sample_watch().unwrap();
        assert!(revealed.expose().is_none());
        assert!(b.list(&Query::default()).is_err());
        assert_eq!(
            other.keys().unwrap().list(&Query::default()).unwrap().total,
            6
        );
        let fresh = login(realm, true);
        assert_eq!(
            fresh.keys().unwrap().list(&Query::default()).unwrap().total,
            5
        );
        assert!(fresh.sign_out());
        assert!(first.sign_out());
        assert!(other.sign_out());
    }
}

#[test]
fn pending_watchers_stop_on_switch_without_affecting_the_other_login() {
    for realm in [Realm::Xingmang, Realm::Legacy] {
        let mut first = login(realm, false);
        let mut second = login(realm, true);
        let watch = first.watch_profile().unwrap();
        let permit = first.installation().unwrap();
        let old_chat = first.chat().unwrap();
        let next_chat = second.chat().unwrap();
        let (_screen, reader) = first.reports().unwrap();
        assert_eq!(old_chat.account().user_id(), 71);
        assert_eq!(next_chat.account().user_id(), 72);
        first.renew_sample_watch().unwrap();
        assert!(watch.current().is_none() && !permit.current() && !old_chat.current());
        assert!(matches!(
            reader.overview(UsageRange::Days7),
            Err(Failure::Stale)
        ));
        assert!(old_chat.groups().is_err());
        assert!(!next_chat.groups().unwrap().is_empty());
        let renewed = first.chat().unwrap();
        second.renew_sample_watch().unwrap();
        assert!(renewed.current() && !next_chat.current());
        assert!(first.sign_out());
        assert!(second.sign_out());
    }
}

#[test]
fn the_device_selection_is_retired_and_the_other_accounts_devices_are_untouched() {
    let first = login(Realm::Xingmang, false);
    let mut second = login(Realm::Xingmang, true);
    let old = first.devices().unwrap();
    let list = second.devices().unwrap();
    assert_eq!((old.len(), list.len()), (3, 2));
    let phone = list.iter().find(|row| !row.current).unwrap();
    second.renew_sample_watch().unwrap();
    assert!(second.revoke_device(phone).is_err());
    let list = second.devices().unwrap();
    assert_eq!(
        second
            .revoke_device(list.iter().find(|row| !row.current).unwrap())
            .unwrap(),
        1
    );
    assert_eq!(second.devices().unwrap().len(), 1);
    assert_eq!(first.devices().unwrap().len(), 3);
    assert!(first.sign_out());
    assert!(second.sign_out());
}

#[test]
fn a_watch_cannot_be_renewed_for_an_expired_or_non_sample_login() {
    struct Other;
    impl Exchange for Other {
        fn send(&self, _: Route, _: Call<'_>) -> Result<Response, Failure> {
            Err(Failure::Offline)
        }
    }
    let mut session = login(Realm::Legacy, true);
    Arc::get_mut(session.auth.as_mut().unwrap())
        .unwrap()
        .expires_at_ms = Some(0);
    assert_eq!(session.renew_sample_watch(), Err(Failure::SessionLost));
    assert!(session.sign_out());

    let mut session = login(Realm::Legacy, true);
    let watch = session.watch_profile().unwrap();
    session.owner.wire = Arc::new(Other);
    assert_eq!(session.renew_sample_watch(), Err(Failure::Restricted));
    assert!(watch.current().is_some());
    assert!(session.sign_out());
}
