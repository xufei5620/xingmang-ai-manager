use super::*;
use crate::{Client, Login};

pub(super) fn session(realm: Realm) -> Session {
    let client = Client::sample(realm);
    let user = match realm {
        Realm::Xingmang => "preview",
        Realm::Legacy => "preview@example.test",
    };
    let Login::Verified(s) = client.login(user, "example", true).unwrap() else {
        panic!("expected the synthetic account")
    };
    s
}

#[test]
fn changes_validate_utf16_lengths_and_preserve_password_whitespace() {
    for (realm, min, max) in [(Realm::Legacy, 6, 256), (Realm::Xingmang, 8, 20)] {
        for n in [min - 1, min, max, max + 1] {
            let input = format!("{}  ", "星".repeat(n - 2));
            assert_eq!(
                validate_password_change(realm, " ", &input, &input).is_ok(),
                (min..=max).contains(&n)
            );
        }
        assert!(validate_password_change(realm, "", "12345678", "12345678").is_err());
        assert!(validate_password_change(realm, &"a".repeat(257), "12345678", "12345678").is_err());
        assert!(validate_password_change(realm, "o", "12345678", "1234567 ").is_err());
        let pair = "🚀".repeat(max / 2 + 1);
        assert!(validate_password_change(realm, "o", &pair, &pair).is_err());
    }
    for input in ["  ", "  旧名  ", "好\n名字", "🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀"]
    {
        assert!(validate_display_name("旧名", input).is_err());
    }
    assert!(validate_display_name("旧名", &"新".repeat(20)).is_ok());
}

#[test]
fn practice_profile_edits_are_scoped_to_one_login_and_survive_refresh() {
    for realm in [Realm::Xingmang, Realm::Legacy] {
        let mut s = session(realm);
        let original_login = s.profile().name.clone();
        s.update_display_name("  新名 ").unwrap();
        s.refresh_profile().unwrap();
        assert_eq!(s.display_name(), Some("新名"));
        if realm == Realm::Xingmang {
            assert_eq!(s.profile().name, original_login);
        }
        assert!(s.update_display_name(" 新名").is_err());
        assert_ne!(session(realm).display_name(), Some("新名"));
    }
}

#[test]
fn legacy_has_no_device_calls_and_an_accepted_password_change_ends_the_login() {
    let mut s = session(Realm::Legacy);
    assert!(matches!(s.devices(), Err(Problem::DevicesUnsupported)));
    assert_eq!(s.revoke_other_devices(), Err(Problem::DevicesUnsupported));
    let watch = s.watch_profile().unwrap();
    assert_eq!(
        s.change_password("old", "new   ", "new   "),
        Ok(PasswordChange::SignInAgain)
    );
    assert!(s.expired() && watch.current().is_none());
}

#[test]
fn a_session_cannot_revoke_its_own_device_or_a_selection_from_another_login() {
    let mut a = session(Realm::Xingmang);
    let mut b = session(Realm::Xingmang);
    let list = a.devices().unwrap();
    let current = list.iter().find(|d| d.current).unwrap();
    assert_eq!(current.activity(), "正在使用");
    assert!(a.revoke_device(current).is_err());
    let other = list.iter().find(|d| !d.current).unwrap();
    assert!(b.revoke_device(other).is_err());
    assert_eq!(a.revoke_device(other), Ok(1));
    assert!(a.revoke_device(other).is_err());
    assert_eq!(a.devices().unwrap().len() + 1, list.len());
    assert_eq!(b.devices().unwrap().len(), list.len());
    assert_eq!(b.revoke_other_devices(), Ok(list.len() as u64 - 1));
    assert!(b.devices().unwrap().iter().all(|d| d.current));
}
