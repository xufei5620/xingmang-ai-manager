use super::{ConfiguredLocale, Locale, isolated::read_locale};
use crate::{
    auto_apply::{Material, Ownership, Selection, launch},
    post_install::Scope,
    prepare_restore, store,
};
use std::{cell::Cell, fs, path::Path};
use tempfile::tempdir;
use xingmang_account_core::{AccountId, Realm};
use xingmang_route_policy::Line;
use xingmang_tool_planner::Tool;
use zeroize::Zeroizing;

const KEY: &str = "synthetic-only-credential";
const ORIGINAL: &str = "model = 'prior'\n[desktop]\ntheme = 'dark'\n";
const AUTH: &str = "\u{feff}{\"marker\":\"synthetic-before\"}\r\n";

fn scope() -> Scope {
    Scope {
        account: AccountId::new(Realm::Xingmang, 9).unwrap(),
        generation: 4,
    }
}

fn linked(base: &Path) -> Ownership {
    let profile = store(base, Tool::Codex).unwrap();
    profile
        .commit(&profile.snapshot().unwrap(), ORIGINAL, Some(AUTH))
        .unwrap();
    let owner = Ownership::default();
    Selection::start(base, Tool::Codex)
        .unwrap()
        .apply(
            Some((&owner, scope())),
            Realm::Xingmang,
            Line::Direct,
            Material {
                key_id: Some(17),
                key: Zeroizing::new(KEY.into()),
                model: Some("gpt-6.3-astra".into()),
                menu: vec![],
            },
            || true,
        )
        .unwrap();
    owner
}

#[test]
fn missing_empty_and_malformed_documents_never_create_a_profile_or_displace_undo() {
    let temp = tempdir().unwrap();
    let base = temp.path();
    let owner = Ownership::default();
    let save = || owner.apply_codex_locale(base, scope(), Locale::Chinese, || true);
    assert!(read_locale(base).is_err());
    assert!(save().is_err());
    assert!(!base.join("profiles").exists());
    let profile = store(base, Tool::Codex).unwrap();
    for main in [
        "",
        "\u{feff}# only comments\r\n",
        "[desktop",
        "desktop = 42",
        "desktop.localeOverride = 23",
        "secret = 'synthetic-only-credential'\nsecret = 7",
    ] {
        profile
            .commit(&profile.snapshot().unwrap(), main, Some(AUTH))
            .unwrap();
        let before = profile.snapshot().unwrap();
        for error in [read_locale(base).unwrap_err(), save().unwrap_err()] {
            assert!(!error.contains(KEY) && !error.contains("synthetic-before"));
        }
        assert!(profile.snapshot().unwrap() == before);
    }
}

#[test]
fn desktop_and_cli_share_a_reversible_preference_without_claiming_an_unknown_key() {
    let temp = tempdir().unwrap();
    let base = temp.path();
    let owner = Ownership::default();
    let profile = store(base, Tool::Codex).unwrap();
    let original = concat!(
        "\u{feff}model = 'custom'\r\napproval_policy = 'on-request'\r\n",
        "[desktop]\r\nlocaleOverride = 'en' # keep\r\ntheme = 'dark'\r\n",
        "[custom]\r\nlocaleOverride = 'en'\r\n"
    );
    profile
        .commit(&profile.snapshot().unwrap(), original, Some(AUTH))
        .unwrap();
    let before = profile.snapshot().unwrap();
    assert_eq!(read_locale(base), Ok(ConfiguredLocale::Other));
    assert!(profile.snapshot().unwrap() == before);
    let save = || owner.apply_codex_locale(base, scope(), Locale::System, || true);
    assert_eq!(save(), Ok(true));
    let after = profile.snapshot().unwrap();
    let expected = original.replacen("'en'", "'system'", 1);
    assert_eq!(after.main(), Some(expected.as_str()));
    assert_eq!(after.auth(), Some(AUTH));
    assert!(after.saved_source().is_none());
    assert_eq!(save(), Ok(false));
    assert!(profile.snapshot().unwrap() == after);
    assert_eq!(
        Selection::start(base, Tool::Codex)
            .unwrap()
            .known_id(&owner, scope()),
        Ok(None)
    );
    prepare_restore(base, Tool::CodexDesktop)
        .unwrap()
        .apply()
        .unwrap();
    assert_eq!(profile.snapshot().unwrap().main(), Some(original));
    assert_eq!(read_locale(base), Ok(ConfiguredLocale::Other));
}

#[test]
fn standalone_toml_does_not_gain_an_auth_file_or_source_marker() {
    let temp = tempdir().unwrap();
    let base = temp.path();
    let profile = store(base, Tool::Codex).unwrap();
    profile
        .commit_source_if(
            &profile.snapshot().unwrap(),
            Some(ORIGINAL),
            None,
            false,
            || true,
        )
        .unwrap();
    assert_eq!(read_locale(base), Ok(ConfiguredLocale::Unset));
    let owner = Ownership::default();
    assert_eq!(
        owner.apply_codex_locale(base, scope(), Locale::Chinese, || true),
        Ok(true)
    );
    let after = profile.snapshot().unwrap();
    assert!(after.auth().is_none() && after.saved_source().is_none());
    assert!(!base.join("profiles/codex/auth.json").exists());
    assert_eq!(
        read_locale(base),
        Ok(ConfiguredLocale::Explicit(Locale::Chinese))
    );
    profile.restore(&after).unwrap();
    assert_eq!(profile.snapshot().unwrap().main(), Some(ORIGINAL));
}

#[test]
fn verified_login_and_line_survive_but_prior_reviews_and_other_sessions_are_rejected() {
    let temp = tempdir().unwrap();
    let base = temp.path();
    let owner = linked(base);
    let profile = store(base, Tool::Codex).unwrap();
    let capture = || launch::capture(base, Tool::Codex, scope(), &owner).unwrap();
    let old_review = capture();
    let before = profile.snapshot().unwrap();
    let other = Scope {
        generation: 5,
        ..scope()
    };
    assert!(
        owner
            .apply_codex_locale(base, other, Locale::Chinese, || true)
            .is_err()
    );
    assert!(
        owner
            .apply_codex_locale(base, scope(), Locale::Chinese, || false)
            .is_err()
    );
    assert!(profile.snapshot().unwrap() == before);
    assert_eq!(
        owner.apply_codex_locale(base, scope(), Locale::Chinese, || true),
        Ok(true)
    );
    let after = profile.snapshot().unwrap();
    assert!(after.auth() == before.auth());
    assert_eq!(after.saved_source(), Some((Some(ORIGINAL), Some(AUTH))));
    assert!(old_review.still_owned(scope(), &owner).is_err());
    let verified = capture();
    assert_eq!(verified.key_id(), Some(17));
    assert_eq!(verified.line(), Line::Direct);
    assert!(verified.matches_key(KEY).unwrap());
    assert_eq!(
        owner.apply_codex_locale(base, scope(), Locale::Chinese, || true),
        Ok(false)
    );
    verified.still_owned(scope(), &owner).unwrap();
    owner
        .follow(base, scope(), Tool::Codex, Line::Primary, || true)
        .unwrap()
        .unwrap();
    assert_eq!(capture().line(), Line::Primary);
    assert_eq!(
        read_locale(base),
        Ok(ConfiguredLocale::Explicit(Locale::Chinese))
    );
    let latest = profile.snapshot().unwrap();
    profile
        .commit(&latest, latest.main().unwrap(), Some("{}"))
        .unwrap();
    let replaced = profile.snapshot().unwrap();
    assert!(
        owner
            .apply_codex_locale(base, scope(), Locale::System, || true)
            .is_err()
    );
    assert!(profile.snapshot().unwrap() == replaced);
    assert!(launch::capture(base, Tool::Codex, scope(), &owner).is_err());
}

#[test]
fn revoked_session_during_backup_rolls_back_before_publishing_a_language_change() {
    let temp = tempdir().unwrap();
    let base = temp.path();
    let profile = store(base, Tool::Codex).unwrap();
    profile
        .commit(&profile.snapshot().unwrap(), ORIGINAL, Some(AUTH))
        .unwrap();
    let backup = base.join("profiles/codex/.previous/config.toml");
    assert!(!backup.exists());
    let owner = Ownership::default();
    let interrupted = Cell::new(false);
    let result = owner.apply_codex_locale(base, scope(), Locale::Chinese, || {
        if backup.exists() {
            interrupted.set(true);
        }
        !interrupted.get()
    });
    assert!(result.is_err() && interrupted.get());
    let restored = profile.snapshot().unwrap();
    assert_eq!(restored.main(), Some(ORIGINAL));
    assert_eq!(restored.auth(), Some(AUTH));
    assert!(!backup.exists());
    profile.restore(&restored).unwrap();
    assert!(profile.snapshot().unwrap().main().is_none());
}

#[test]
fn linked_file_is_never_treated_as_an_editable_preview() {
    let temp = tempdir().unwrap();
    let base = temp.path();
    let profile = store(base, Tool::Codex).unwrap();
    profile
        .commit(&profile.snapshot().unwrap(), ORIGINAL, Some(AUTH))
        .unwrap();
    let other = base.join("independent.toml");
    fs::hard_link(base.join("profiles/codex/config.toml"), &other).unwrap();
    assert!(read_locale(base).is_err());
    assert!(
        Ownership::default()
            .apply_codex_locale(base, scope(), Locale::System, || true)
            .is_err()
    );
    assert_eq!(fs::read_to_string(other).unwrap(), ORIGINAL);
}
