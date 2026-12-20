//! Use only the memory transport and fabricated inputs. Capture neither the
//! selected password nor the contents of the platform clipboard.
use super::*;
use crate::desk::account::recovery::{Action, Stage};

pub(super) fn exercise(
    desk: &Entity<Desk>,
    report: &mut Report<'_>,
    w: &mut Window,
    c: &mut App,
) -> gpui::Result<()> {
    let a = &desk.read(c).account;
    report.test(
        !a.online && !a.editable() && a.session.is_none() && a.page == Screen::Login,
        "recovery probe starts on an isolated login form",
    )?;
    let dispatch = |cmd, w: &mut Window, c: &mut App| {
        desk.update(c, |s, c| s.account_do(cmd, w, c));
        draw(w, c);
    };
    let at = |stage, c: &App| {
        let a = &desk.read(c).account;
        a.page == Screen::Recovery && a.recovery.stage == stage && a.session.is_none() && !a.busy
    };
    if a.realm == Realm::Legacy {
        report.test(
            crate::desk::account::recovery::legacy_website(a.realm, a.online).is_none(),
            "offline website guidance cannot launch the system browser",
        )?;
        hit("account-open-recovery", w, c)?;
        report.test(
            at(Stage::Website, c),
            "historical recovery offers website guidance only",
        )?;
        report.capture("recovery-website", w, c)?;
        dispatch(Do::Recovery(Action::Send), w, c);
        dispatch(Do::Recovery(Action::Reset), w, c);
        report.test(
            at(Stage::Website, c) && desk.read(c).account.recovery_countdown() == 0,
            "historical account cannot start a primary recovery",
        )?;
        hit("recovery-back", w, c)?;
        return report.test(
            desk.read(c).account.page == Screen::Login,
            "return from historical guidance",
        );
    }

    // Use real native controls, isolated to this simulated window.
    desk.update(c, |s, c| {
        s.account.probe_inputs = true;
        s.account
            .fields
            .login
            .update(c, |f, c| f.set_value(SAMPLE_EMAIL, w, c));
        c.notify();
    });
    draw(w, c);
    hit("account-open-recovery", w, c)?;
    let a = &desk.read(c).account;
    report.test(
        at(Stage::Email, c)
            && a.recovery.email.read(c).value().as_ref() == SAMPLE_EMAIL
            && a.recovery_countdown() == 0,
        "login email is carried across without sending mail",
    )?;
    report.capture("recovery-email", w, c)?;
    hit("recovery-send", w, c)?;
    let wait = desk.read(c).account.recovery_countdown();
    report.test(
        at(Stage::Code, c) && (1..=60).contains(&wait),
        "mail receipt starts one recovery cooldown",
    )?;
    report.capture("recovery-code", w, c)?;
    dispatch(Do::Recovery(Action::Send), w, c);
    let a = &desk.read(c).account;
    report.test(
        at(Stage::Code, c)
            && a.recovery_countdown() <= wait
            && a.notice.is_some_and(|n| n.contains("倒计时")),
        "recovery resend respects the outstanding deadline",
    )?;
    let fill = |field: &Entity<InputState>, value: &'static str, w: &mut Window, c: &mut App| {
        field.update(c, |f, c| f.set_value(value, w, c));
        draw(w, c);
    };
    let token = desk.read(c).account.recovery.token.clone();
    fill(
        &token,
        "https://example.invalid/reset?token=sample-reset",
        w,
        c,
    );
    hit("recovery-reset", w, c)?;
    report.test(
        at(Stage::Code, c) && desk.read(c).account.notice.is_some(),
        "an unrelated reset link cannot advance to password entry",
    )?;
    fill(&token, "https://xm.solov.cc/reset?token=sample-reset", w, c);
    hit("recovery-reset", w, c)?;
    report.test(
        at(Stage::Password, c) && token != desk.read(c).account.recovery.token,
        "accepted local fixture replaces the token editor and undo history",
    )?;
    report.capture("recovery-password", w, c)?;
    key("escape", w, c);
    report.test(
        at(Stage::Password, c),
        "escape cannot lose the only available password",
    )?;
    hit("recovery-exit", w, c)?;
    report.test(
        at(Stage::ConfirmExit, c),
        "leaving the password step requires confirmation",
    )?;
    report.capture("recovery-exit", w, c)?;
    let blocked = desk.update(c, |s, c| s.account.guard_recovery_exit(c));
    report.test(
        blocked && at(Stage::ConfirmExit, c),
        "repeating a close request cannot discard a password",
    )?;
    hit("recovery-keep", w, c)?;
    dispatch(Do::Recovery(Action::Discard), w, c);
    report.test(
        at(Stage::Password, c),
        "discard is impossible after cancelling the confirmation",
    )?;
    let password = desk.read(c).account.recovery.password.clone();
    let confirm = desk.read(c).account.recovery.confirm.clone();
    fill(&password, "preview-new", w, c);
    fill(&confirm, "preview-mismatch", w, c);
    hit("recovery-choose", w, c)?;
    report.test(
        at(Stage::Password, c) && desk.read(c).account.notice.is_some(),
        "mismatched new password does not start sign-in",
    )?;
    fill(&confirm, "preview-new", w, c);
    hit("recovery-choose", w, c)?;
    report.test(
        at(Stage::Password, c)
            && desk
                .read(c)
                .account
                .notice
                .is_some_and(|msg| msg.contains("协议")),
        "recovery login requires consent",
    )?;
    dispatch(Do::Legal(Legal::Privacy), w, c);
    report.test(
        desk.read(c).account.page == Screen::Legal(Legal::Privacy),
        "recovery presents the privacy policy",
    )?;
    dispatch(Do::Return, w, c);
    report.test(
        at(Stage::Password, c) && desk.read(c).account.recovery.password == password,
        "return from policy preserves the current draft",
    )?;
    hit("account-agree", w, c)?;
    hit("recovery-choose", w, c)?;
    report.test(
        at(Stage::Factor, c) && desk.read(c).account.recovery.password != password,
        "password choice requests a separate second factor and drops the draft",
    )?;
    report.capture("recovery-factor", w, c)?;
    hit("recovery-back", w, c)?;
    report.test(
        at(Stage::Password, c),
        "cancelled factor returns to password choice",
    )?;

    hit("recovery-use-temporary", w, c)?;
    report.test(
        at(Stage::Temporary, c) && desk.read(c).account.recovery.display.is_none(),
        "temporary password starts masked",
    )?;
    report.capture("recovery-temporary", w, c)?;
    hit("recovery-reveal", w, c)?;
    report.test(
        desk.read(c).account.recovery.display.is_some(),
        "explicit reveal enables the read-only field",
    )?;
    hit("recovery-reveal", w, c)?;
    report.test(
        desk.read(c).account.recovery.display.is_none(),
        "hide drops the read-only field",
    )?;
    hit("recovery-copy", w, c)?;
    let a = &desk.read(c).account;
    report.test(
        a.recovery
            .display
            .as_ref()
            .is_some_and(|f| !f.read(c).selected_range().is_empty())
            && a.notice.is_some_and(|msg| msg.contains("手动复制")),
        "manual copy selects the sample text without touching the system clipboard",
    )?;
    hit("recovery-login-temporary", w, c)?;
    report.test(
        at(Stage::Factor, c) && desk.read(c).account.recovery.display.is_none(),
        "temporary login drops the read-only field before the challenge",
    )?;
    hit("recovery-backup", w, c)?;
    report.test(
        desk.read(c).account.recovery.backup,
        "recovery can switch to a backup code",
    )?;
    let factor = desk.read(c).account.recovery.factor.clone();
    fill(&factor, "sample-backup", w, c);
    hit("recovery-verify", w, c)?;
    let a = &desk.read(c).account;
    report.test(
        a.page == Screen::Profile
            && a.profile()
                .is_some_and(|p| p.account.realm() == Realm::Xingmang)
            && a.notice.is_some_and(|n| n.contains("临时密码")),
        "verified sample login reaches the matching profile with a password reminder",
    )?;
    dispatch(Do::Logout, w, c);
    let a = &desk.read(c).account;
    report.test(
        a.page == Screen::Login && !a.agreed && a.session.is_none() && a.recovery.display.is_none(),
        "logout clears the recovery state",
    )?;
    desk.update(c, |s, c| {
        s.account.probe_inputs = false;
        s.account.notice = None;
        c.notify();
    });
    draw(w, c);
    Ok(())
}
