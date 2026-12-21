//! Hidden-window exercise. The desktop UI harness never enables HTTPS.
use super::*;
use crate::{
    desk::checks::{Report as Checks, hit, key},
    probe::draw,
};

pub(in crate::desk::account) fn exercise(
    desk: &Entity<Desk>,
    checks: &mut Checks<'_>,
    w: &mut Window,
    c: &mut App,
) -> gpui::Result<()> {
    let account = &desk.read(c).account;
    let primary = account.switch_scope()?;
    let old_stamp = account.profile_stamp();
    let old_install = account
        .session
        .as_ref()
        .ok_or(Failure::SessionLost)?
        .installation()?;
    let alternate = AccountId::new(primary.account.realm(), 72).unwrap();
    let prior = account
        .session
        .as_ref()
        .and_then(Session::watch_profile)
        .ok_or(Failure::SessionLost)?;
    let go = |action, w: &mut Window, c: &mut App| {
        desk.update(c, |s, c| s.account_do(Do::Switch(action), w, c));
        draw(w, c);
    };

    hit("account-switcher", w, c)?;
    let a = &desk.read(c).account;
    checks.test(
        a.page == Screen::Switcher
            && a.checked_switch()? == primary
            && a.switcher.selection.as_ref().is_some_and(|selection| {
                selection
                    .candidates()
                    .iter()
                    .filter(|row| row.selected)
                    .map(|row| row.tool)
                    .eq([Tool::Claude])
            }),
        "switcher selects only the account-owned practice tool",
    )?;
    checks.capture("saved-accounts", w, c)?;
    hit(("switch-tool", Tool::Codex as usize), w, c)?;
    hit("switch-add", w, c)?;
    let stale = Action::Confirm(desk.read(c).account.switcher.revision);
    hit("switch-cancel", w, c)?;
    hit("switch-add", w, c)?;
    go(stale, w, c);
    checks.test(
        desk.read(c).account.checked_switch()? == primary
            && matches!(desk.read(c).account.switcher.stage, Stage::Review(..)),
        "a cancelled confirmation cannot start a later login",
    )?;
    hit("switch-confirm", w, c)?;
    let a = &desk.read(c).account;
    checks.test(
        a.checked_switch()?.account == alternate
            && a.generation > primary.generation
            && prior.current().is_none()
            && !old_install.current()
            && old_stamp.upgrade().is_none()
            && a.home_overview().is_none()
            && a.keys.page.is_none()
            && a.switcher.report.as_ref().is_some_and(|(scope, report)| {
                scope.account == alternate
                    && report.items.len() == 2
                    && report
                        .items
                        .iter()
                        .any(|i| i.tool == Tool::Claude && i.configured())
                    && report
                        .items
                        .iter()
                        .any(|i| i.tool == Tool::Codex && !i.configured())
            }),
        "verified promotion invalidates old work and keeps successful and failed tool results",
    )?;
    checks.capture("saved-accounts-result", w, c)?;

    hit(("switch-tool", Tool::Claude as usize), w, c)?;
    hit(("switch-use", 71usize), w, c)?;
    hit("switch-confirm", w, c)?;
    let a = &desk.read(c).account;
    checks.test(
        a.checked_switch()?.account == primary.account
            && a.switcher
                .report
                .as_ref()
                .is_some_and(|(_, result)| result.items.is_empty()),
        "switching back with an empty selection leaves all tools alone",
    )?;
    hit(("switch-expire", 72usize), w, c)?;
    hit("switch-confirm", w, c)?;
    let a = &desk.read(c).account;
    checks.test(
        a.checked_switch()?.account == primary.account
            && a.switcher
                .saved
                .iter()
                .any(|row| row.id == alternate && row.session.is_none()),
        "expired target never replaces the current account",
    )?;
    hit(("switch-relogin", 72usize), w, c)?;
    hit("switch-confirm", w, c)?;
    checks.test(
        desk.read(c).account.checked_switch()?.account == alternate,
        "only a verified login reactivates the expired row",
    )?;
    hit(("switch-use", 71usize), w, c)?;
    hit("switch-confirm", w, c)?;
    hit(("switch-remove", 72usize), w, c)?;
    key("escape", w, c);
    checks.test(
        desk.read(c).account.switcher.saved.len() == 1,
        "escape cancels removal before touching the inactive session",
    )?;
    hit(("switch-remove", 72usize), w, c)?;
    hit("switch-confirm", w, c)?;
    hit("switch-back", w, c)?;
    let a = &desk.read(c).account;
    checks.test(
        a.page == Screen::Profile
            && a.switch_scope()?.account == primary.account
            && a.switcher.saved.is_empty()
            && !a.flow.visible_accounts().any(|id| id == alternate),
        "removal affects only the chosen inactive account",
    )
}
