//! Test only synthetic sessions. Never capture a frame with an expanded value.
use super::super::keys::{Action, Cap, Mode, Term};
use super::*;
use xingmang_account_service::keys::{Key, KeyStatus};

fn first(desk: &Entity<Desk>, c: &App) -> gpui::Result<Key> {
    desk.read(c)
        .account
        .keys
        .page
        .as_ref()
        .and_then(|p| p.keys.first())
        .cloned()
        .ok_or_else(|| std::io::Error::other("expected a sample key").into())
}

pub(super) fn exercise(
    desk: &Entity<Desk>,
    report: &mut Report<'_>,
    w: &mut Window,
    c: &mut App,
) -> gpui::Result<()> {
    let go = |action, w: &mut Window, c: &mut App| {
        desk.update(c, |s, c| s.account_do(Do::Keys(action), w, c));
        draw(w, c);
    };
    let fill = |input: &Entity<InputState>, value: &'static str, w: &mut Window, c: &mut App| {
        input.update(c, |f, c| f.set_value(value, w, c));
        draw(w, c);
    };
    let realm = desk.read(c).account.realm;
    let generation = desk.read(c).account.generation;
    hit("account-keys", w, c)?;
    let a = &desk.read(c).account;
    report.test(
        !a.online
            && a.page == Screen::Keys
            && a.keys.shown.is_none()
            && a.keys.page.as_ref().is_some_and(|p| {
                p.total >= 5 && p.keys.iter().all(|row| row.masked.starts_with("••••"))
            }),
        "account opens a masked sample key list",
    )?;
    let initial_count = a.keys.page.as_ref().unwrap().total;
    report.capture("keys", w, c)?;
    hit("keys-new", w, c)?;
    let Mode::Editor(form) = &desk.read(c).account.keys.mode else {
        return Err(std::io::Error::other("missing create form").into());
    };
    report.test(
        form.cap == Cap::Amount
            && form.amount.read(c).value().as_ref() == "10"
            && form.term == Term::Never
            && form.available(),
        "new keys default to ten dollars in a valid group",
    )?;
    let name = form.name.clone();
    let amount = form.amount.clone();
    fill(&name, "原生练习", w, c);
    hit(("keys-term", 2usize), w, c)?;
    report.capture("keys-editor", w, c)?;
    fill(&amount, "1.", w, c);
    go(Action::Save, w, c);
    let a = &desk.read(c).account;
    report.test(
        a.notice.is_some() && matches!(a.keys.mode, Mode::Editor(_)),
        "partial amount does not remove the limit",
    )?;
    fill(&amount, "12.345", w, c);
    hit("keys-save", w, c)?;
    let created = first(desk, c)?;
    report.test(
        created.name == "原生练习"
            && created.expires_at.is_some()
            && created.remaining.and_then(|m| m.checked_exact_microusd()) == Some(12_345_000),
        "create refreshes the exact sample balance and deadline",
    )?;
    hit(("keys-edit", created.id() as usize), w, c)?;
    let Mode::Editor(form) = &desk.read(c).account.keys.mode else {
        return Err(std::io::Error::other("missing edit form").into());
    };
    let name = form.name.clone();
    fill(&name, "更名练习", w, c);
    go(Action::Save, w, c);
    let edited = first(desk, c)?;
    report.test(
        edited.name == "更名练习"
            && edited.group == created.group
            && edited.expires_at == created.expires_at
            && edited.remaining == created.remaining,
        "rename preserves group, exact allowance and expiry",
    )?;
    go(Action::Size(5), w, c);
    hit("keys-next", w, c)?;
    let a = &desk.read(c).account;
    report.test(
        a.keys.page.as_ref().is_some_and(|p| p.page == 2),
        "key page controls navigate",
    )?;
    let search = a.keys.search.clone().unwrap();
    fill(&search, "更名练习", w, c);
    hit("keys-search", w, c)?;
    report.test(
        desk.read(c)
            .account
            .keys
            .page
            .as_ref()
            .is_some_and(|p| p.total == 1 && p.page == 1 && p.keys[0].id() == created.id()),
        "search starts from the first matching page",
    )?;
    go(Action::Show(created.id()), w, c);
    report.test(
        desk.read(c)
            .account
            .keys
            .shown
            .as_ref()
            .is_some_and(|s| s.value.id() == created.id() && s.value.expose().is_some()),
        "explicit show is limited to the selected sample key",
    )?;
    go(Action::Refresh, w, c);
    report.test(
        desk.read(c).account.keys.shown.is_none(),
        "refresh clears an explicit display",
    )?;
    fill(&search, "演示项目", w, c);
    go(Action::Search, w, c);
    let spare = first(desk, c)?;
    go(Action::Enable(spare.id()), w, c);
    let enabled = realm == Realm::Xingmang;
    report.test(
        matches!(desk.read(c).account.keys.mode, Mode::Enable(_)) == enabled,
        "enable requires a matching realm and a confirmation",
    )?;
    go(Action::Confirm, w, c);
    report.test(
        (first(desk, c)?.status == KeyStatus::Enabled) == enabled,
        "only the supported sample realm enables a stopped key",
    )?;
    hit("keys-clear", w, c)?;
    go(Action::Size(20), w, c);
    hit("keys-limits", w, c)?;
    report.capture("keys-tools", w, c)?;
    let Mode::Tools(rows) = &desk.read(c).account.keys.mode else {
        return Err(std::io::Error::other("missing tool limits").into());
    };
    let (index, key) = rows
        .iter()
        .enumerate()
        .find_map(|(i, t)| Some((i, t.key()?.id())))
        .ok_or_else(|| std::io::Error::other("no sample tool keys"))?;
    hit(("keys-tool", index), w, c)?;
    let Mode::Editor(form) = &desk.read(c).account.keys.mode else {
        return Err(std::io::Error::other("missing cap editor").into());
    };
    let amount = form.amount.clone();
    fill(&amount, "7.50", w, c);
    go(Action::Save, w, c);
    let a = &desk.read(c).account;
    report.test(
        a.keys
            .page
            .as_ref()
            .and_then(|p| p.keys.iter().find(|k| k.id() == key))
            .and_then(|k| k.remaining)
            .and_then(|m| m.checked_exact_microusd())
            == Some(7_500_000),
        "tool limit updates the same key in the list",
    )?;
    hit(("keys-revoke", created.id() as usize), w, c)?;
    report.test(
        matches!(desk.read(c).account.keys.mode, Mode::Revoke(Some(_))),
        "revoke needs an explicit review",
    )?;
    report.capture("keys-revoke", w, c)?;
    go(Action::Save, w, c);
    crate::desk::checks::key("escape", w, c);
    go(Action::ConfirmRevoke, w, c);
    report.test(
        first(desk, c)?.id() == created.id(),
        "cancelling a review leaves the selected key intact",
    )?;
    go(Action::Revoke(created.id()), w, c);
    hit("keys-revoke-confirm", w, c)?;
    go(Action::ConfirmRevoke, w, c);
    let a = &desk.read(c).account;
    report.test(
        a.keys.page.as_ref().is_some_and(|p| {
            p.keys.iter().all(|k| k.id() != created.id()) && p.total == initial_count
        }),
        "confirmation removes only the reviewed synthetic key once",
    )?;
    hit("keys-back", w, c)?;
    let a = &desk.read(c).account;
    report.test(
        a.page == Screen::Profile
            && a.keys.search.is_none()
            && a.keys.page.is_none()
            && a.generation == generation,
        "leaving keys clears the screen without changing tool bindings",
    )?;
    Ok(())
}
