//! Operate only the signed-in synthetic account. No real passwords, device
//! identifiers, network client, or credential store enter this probe.
use super::*;
use crate::desk::account::personal::{Action, Choice, Devices, Dialog, Form};

pub(super) fn exercise(
    desk: &Entity<Desk>,
    report: &mut Report<'_>,
    w: &mut Window,
    c: &mut App,
) -> gpui::Result<()> {
    let a = &desk.read(c).account;
    report.test(
        !a.online && !a.editable() && a.page == Screen::Profile && a.profile().is_some(),
        "personal checks require a verified sample session",
    )?;
    let realm = a.realm;
    let owner = a.profile().map(|p| p.account);
    let login = a.profile().map(|p| p.name.clone());
    let email = a.profile().and_then(|p| p.email.clone());
    let dispatch = |action, w: &mut Window, c: &mut App| {
        desk.update(c, |s, c| s.account_do(Do::Personal(action), w, c));
        draw(w, c);
    };
    let set = |input: &Entity<InputState>, value: &'static str, w: &mut Window, c: &mut App| {
        input.update(c, |field, c| field.set_value(value, w, c));
        draw(w, c);
    };
    desk.update(c, |s, c| {
        s.account.probe_inputs = true;
        c.notify();
    });
    draw(w, c);
    hit("account-personal", w, c)?;
    let a = &desk.read(c).account;
    report.test(
        a.page == Screen::Personal && matches!(a.personal.form, Form::Display { .. }),
        "open the profile editor from account overview",
    )?;
    let Form::Display { input, .. } = &a.personal.form else {
        return report.test(false, "profile editor is missing");
    };
    let name = input.clone();
    let generation = a.generation;
    report.capture("personal-profile", w, c)?;
    dispatch(Action::SaveName, w, c);
    set(&name, "    ", w, c);
    dispatch(Action::SaveName, w, c);
    report.test(
        desk.read(c).account.generation == generation
            && desk.read(c).account.page == Screen::Personal,
        "empty and unchanged display names cannot start a request",
    )?;
    set(&name, "  远山练习室  ", w, c);
    hit("personal-back", w, c)?;
    report.test(
        desk.read(c).account.personal.dialog == Some(Dialog::Discard),
        "changed display name requires discard confirmation",
    )?;
    report.capture("personal-discard", w, c)?;
    dispatch(Action::SaveName, w, c);
    report.test(
        desk.read(c).account.generation == generation,
        "the covered form cannot submit behind a confirmation",
    )?;
    hit("personal-keep", w, c)?;
    hit("personal-save", w, c)?;
    let a = &desk.read(c).account;
    report.test(
        a.page == Screen::Profile
            && a.profile().is_some_and(|profile| {
                Some(profile.account) == owner
                    && a.session.as_ref().and_then(Session::display_name) == Some("远山练习室")
                    && profile.email == email
                    && (realm == Realm::Legacy || Some(&profile.name) == login.as_ref())
            }),
        "saved display name is trimmed and leaves the account login unchanged",
    )?;

    hit("account-security", w, c)?;
    report.test(
        desk.read(c).account.page == Screen::Personal
            && matches!(desk.read(c).account.personal.form, Form::Security),
        "open security for the active account",
    )?;
    report.capture("personal-security", w, c)?;
    hit("personal-password", w, c)?;
    let Form::Password(fields) = &desk.read(c).account.personal.form else {
        return report.test(false, "password dialog must mount before input");
    };
    let [old, new, confirm] = fields.clone();
    let generation = desk.read(c).account.generation;
    set(&old, "sample-old", w, c);
    set(&new, "sample-password", w, c);
    set(&confirm, "not-matching", w, c);
    dispatch(Action::ChangePassword, w, c);
    let a = &desk.read(c).account;
    report.test(
        a.generation == generation && a.notice.is_some() && a.profile().is_some(),
        "mismatch stops a password change before it reaches the service",
    )?;
    report.capture("personal-password", w, c)?;
    hit("personal-back", w, c)?;
    report.test(
        desk.read(c).account.personal.dialog == Some(Dialog::Discard),
        "all credential fields are guarded before leaving",
    )?;
    let blocked = desk.update(c, |s, c| s.account.guard_personal_exit(c));
    report.test(
        blocked,
        "a second close request cannot auto-discard the password draft",
    )?;
    hit("personal-discard", w, c)?;
    report.test(
        matches!(desk.read(c).account.personal.form, Form::Security),
        "explicit discard returns to security",
    )?;
    hit("personal-password", w, c)?;
    report.test(
        matches!(&desk.read(c).account.personal.form,Form::Password(next) if next[0]!=old
        && next.iter().all(|f|f.read(c).value().is_empty())),
        "reopening uses fresh native password editors without undo history",
    )?;
    hit("personal-back", w, c)?;

    if realm == Realm::Legacy {
        let generation = desk.read(c).account.generation;
        dispatch(Action::RefreshDevices, w, c);
        let a = &desk.read(c).account;
        report.test(
            a.generation == generation && matches!(a.personal.devices, Devices::Idle),
            "the historical site never requests a device list",
        )?;
    } else {
        let a = &desk.read(c).account;
        let Devices::Ready(rows) = &a.personal.devices else {
            return report.test(false, "expected sample devices");
        };
        let len = rows.len();
        let Some(current) = rows.iter().position(|row| row.current) else {
            return report.test(false, "the sample must include the current device");
        };
        let Some(other) = rows.iter().position(|row| !row.current) else {
            return report.test(false, "the sample must include a second device");
        };
        let generation = a.generation;
        let own = Choice {
            generation,
            index: Some(current),
        };
        dispatch(Action::Remove(own), w, c);
        report.test(
            desk.read(c).account.personal.dialog.is_none(),
            "the current device cannot be selected for removal",
        )?;
        hit(("personal-revoke", other), w, c)?;
        report.test(
            matches!(
                desk.read(c).account.personal.dialog,
                Some(Dialog::Remove(_))
            ),
            "single device removal has a confirmation",
        )?;
        report.capture("personal-device-confirm", w, c)?;
        hit("personal-keep", w, c)?;
        report.test(
            desk.read(c).account.generation == generation,
            "cancel leaves the device list untouched",
        )?;
        hit("personal-refresh", w, c)?;
        dispatch(
            Action::Remove(Choice {
                generation,
                index: Some(other),
            }),
            w,
            c,
        );
        report.test(
            desk.read(c).account.personal.dialog.is_none(),
            "a stale row cannot be reused after a refresh",
        )?;
        hit(("personal-revoke", other), w, c)?;
        hit("personal-confirm", w, c)?;
        report.test(matches!(&desk.read(c).account.personal.devices,Devices::Ready(rows) if rows.len()+1==len),
            "removing one device re-reads the latest list")?;
        hit("personal-others", w, c)?;
        hit("personal-confirm", w, c)?;
        report.test(
            matches!(&desk.read(c).account.personal.devices,Devices::Ready(rows)
            if !rows.is_empty() && rows.iter().all(|d|d.current)),
            "removing all other devices preserves this login",
        )?;
    }
    hit("personal-back", w, c)?;
    desk.update(c, |s, c| {
        s.account.probe_inputs = false;
        c.notify();
    });
    draw(w, c);
    let a = &desk.read(c).account;
    report.test(
        a.page == Screen::Profile && a.profile().map(|p| p.account) == owner,
        "personal checks return to the same signed-in sample",
    )
}
