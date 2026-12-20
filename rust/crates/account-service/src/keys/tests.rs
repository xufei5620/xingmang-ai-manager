use super::*;
mod scenarios;
use crate::{Client, Login};
use xingmang_account_core::Realm::{Legacy, Xingmang};

fn login(realm: Realm) -> Session {
    let name = if realm == Legacy {
        "preview@example.test"
    } else {
        "preview"
    };
    let Login::Verified(session) = Client::sample(realm)
        .login(name, "preview-test", true)
        .unwrap()
    else {
        panic!("expected a practice login")
    };
    session
}

#[test]
fn selecting_a_second_key_refreshing_or_signing_out_hides_the_previous_one() {
    for site in [Xingmang, Legacy] {
        let session = login(site);
        let manager = session.keys().unwrap();
        let page = manager.list(&Query::default()).unwrap();
        let first = manager.reveal(&page.keys[0]).unwrap();
        assert!(first.expose().is_some());
        let second = manager.reveal(&page.keys[1]).unwrap();
        assert!(first.expose().is_none());
        assert!(second.expose().is_some());
        manager.list(&Query::default()).unwrap();
        assert!(second.expose().is_none());
        let page = manager.list(&Query::default()).unwrap();
        let last = manager.reveal(&page.keys[0]).unwrap();
        assert!(session.sign_out());
        assert!(last.expose().is_none());
        let next = login(site);
        assert!(next.keys().unwrap().reveal(&page.keys[0]).is_err());
    }
}
