//! The GPUI harness runs once for each realm and viewport. Copy handlers write
//! to a probe-only sink, never the host clipboard, even when exercising clicks.
use super::*;
use crate::{
    desk::checks::{Report, hit, key},
    probe::draw,
};

thread_local! {
    static COLUMNS: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
}

pub(super) fn observe_cards(layout: Div) -> Div {
    layout.on_children_prepainted(|bounds, _, _| {
        let columns = match (bounds.first(), bounds.get(1)) {
            (Some(left), Some(right)) if left.size.width > px(0.) && right.size.width > px(0.) => {
                if right.origin.x >= left.origin.x + left.size.width {
                    Some(true)
                } else if right.origin.y >= left.origin.y + left.size.height {
                    Some(false)
                } else {
                    None
                }
            }
            _ => None,
        };
        COLUMNS.with(|v| v.set(columns));
    })
}

pub(in crate::desk::account) fn exercise(
    desk: &Entity<Desk>,
    report: &mut Report<'_>,
    w: &mut Window,
    c: &mut App,
) -> gpui::Result<()> {
    let go = |action, w: &mut Window, c: &mut App| {
        desk.update(c, |s, c| s.account_do(Do::Invite(action), w, c));
        draw(w, c);
    };
    let a = &desk.read(c).account;
    let owner = a.profile().ok_or(Failure::SessionLost)?.account;
    let legacy = a.realm == Realm::Legacy;
    report.test(
        !a.online && a.page == Screen::Profile,
        "invitation probe starts on a practice profile",
    )?;
    COLUMNS.with(|v| v.set(None));
    hit("account-invite", w, c)?;
    let a = &desk.read(c).account;
    let state = &a.invite;
    let page = state.page(owner).ok_or(Failure::Stale)?.clone();
    report.test(
        a.page == Screen::Invite
            && state.practice(a.online)
            && state.copied.is_none()
            && page.whole_only() == legacy
            && page.can_transfer()
            && if legacy {
                page.count == 2
                    && page.invitees.len() == 2
                    && page.rate_percent.as_deref() == Some("7.5")
            } else {
                page.count == 4 && page.invitees.is_empty() && page.rate_percent.is_none()
            },
        "only the historical exercise lists invitees and a verified rate; opening never shares",
    )?;
    let stale_copy = Action::CopyCode(state.stamp(a.generation));
    let old_balance = a.profile().ok_or(Failure::SessionLost)?.balance;
    report.capture("account-invite", w, c)?;
    let width = f32::from(w.viewport_size().width);
    report.test(
        COLUMNS
            .with(|v| v.get())
            .is_some_and(|columns| (width > 780. || !columns) && (width < 1240. || columns)),
        "invitation cards do not overlap and stack on narrow screens",
    )?;

    hit("account-invite-code-copy", w, c)?;
    report.test(
        desk.read(c).account.invite.copied.as_deref() == page.code.as_deref()
            && page.code.as_deref().is_some_and(|s| s.contains('+')),
        "the code button copies the original code to the isolated sink",
    )?;
    hit("account-invite-link", w, c)?;
    report.test(
        desk.read(c).account.invite.copied.as_deref() == page.link.as_deref()
            && page
                .link
                .as_deref()
                .is_some_and(|s| s.contains("/register?aff=") && s.ends_with("%2B71")),
        "the link button copies the encoded registration URL to the isolated sink",
    )?;
    hit("invite-refresh", w, c)?;
    go(stale_copy, w, c);
    report.test(
        desk.read(c).account.invite.copied.is_none(),
        "a delayed copy action cannot access a replacement page",
    )?;

    hit("account-invite-transfer", w, c)?;
    let a = &desk.read(c).account;
    let stale = Action::Confirm(a.invite.stamp(a.generation));
    report.test(
        a.invite.nested()
            && a.invite.input().is_none() == legacy
            && a.invite.amount(&page, c) == page.available,
        "transfer starts with the full current balance and legacy is read-only",
    )?;
    hit("invite-review-cancel", w, c)?;
    hit("account-invite-transfer", w, c)?;
    go(stale, w, c);
    let state = &desk.read(c).account.invite;
    report.test(
        state.nested()
            && state
                .page(owner)
                .is_some_and(|p| p.available == page.available),
        "a cancelled transfer cannot approve a new one",
    )?;
    if !legacy {
        let field = state.input().ok_or(Failure::Stale)?.clone();
        field.update(c, |f, c| f.set_value("9", w, c));
        draw(w, c);
        let a = &desk.read(c).account;
        go(Action::Confirm(a.invite.stamp(a.generation)), w, c);
        let state = &desk.read(c).account.invite;
        report.test(
            state.nested()
                && state
                    .page(owner)
                    .is_some_and(|p| p.available == page.available)
                && page.preview(&state.amount(&page, c)).is_err(),
            "an overdraw stays editable without moving any rebate",
        )?;
        hit("invite-transfer-fill-max", w, c)?;
        report.test(
            desk.read(c).account.invite.amount(&page, c) == page.available,
            "fill max restores the exact amount from this visit",
        )?;
        field.update(c, |f, c| {
            f.focus(w, c);
            let end = f.value().encode_utf16().count();
            f.replace_and_mark_text_in_range(Some(0..end), "san", Some(3..3), w, c);
        });
        let a = &desk.read(c).account;
        go(Action::Confirm(a.invite.stamp(a.generation)), w, c);
        let state = &desk.read(c).account.invite;
        report.test(
            state.nested()
                && state.composing(c)
                && state
                    .page(owner)
                    .is_some_and(|p| p.available == page.available),
            "IME preedit cannot authorize a transfer",
        )?;
        field.update(c, |f, c| f.replace_text_in_range(None, "３。２５", w, c));
        draw(w, c);
    }
    let a = &desk.read(c).account;
    let amount = a.invite.amount(&page, c);
    let review = page.title_amount(&amount);
    let replay = Action::Confirm(a.invite.stamp(a.generation));
    report.test(
        review == if legacy { "3.1256789" } else { "3.25" }
            && page.preview(&amount).ok() == Some(review.clone()),
        "review title and valid transfer use the same exact amount",
    )?;
    report.capture("invite-review", w, c)?;
    hit("invite-review-confirm", w, c)?;
    go(replay, w, c);
    let state = &desk.read(c).account.invite;
    let latest = state.page(owner).ok_or(Failure::Stale)?.clone();
    report.test(!state.nested() && latest.history == page.history
        && desk.read(c).account.profile().is_some_and(|p| p.balance != old_balance)
        && latest.available == if legacy { "0" } else { "5.5" }
        && matches!(&state.message, Some((true, message)) if message.contains(&view::money(&review))),
        "one confirmation refreshes the remaining balance and preserves cumulative rewards")?;
    if !legacy {
        hit("account-invite-transfer", w, c)?;
        let state = &desk.read(c).account.invite;
        report.test(
            state.amount(&latest, c) == latest.available,
            "reopened amount defaults to the remaining rebate",
        )?;
        key("escape", w, c);
        report.test(
            !desk.read(c).account.invite.nested() && desk.read(c).account.page == Screen::Invite,
            "escape only dismisses an active confirmation",
        )?;
        hit("account-invite-transfer", w, c)?;
        hit("invite-review-confirm", w, c)?;
    }
    report.test(
        desk.read(c)
            .account
            .invite
            .page(owner)
            .is_some_and(|p| !p.can_transfer() && p.transfer_label() == "已全部转入"),
        "a fully transferred rebate has no submit action",
    )?;
    report.capture("invite-receipt", w, c)?;
    hit("invite-back", w, c)?;
    let a = &desk.read(c).account;
    report.test(
        a.page == Screen::Profile
            && a.invite.data.is_none()
            && a.invite.service.is_none()
            && a.invite.copied.is_none()
            && !a.invite.nested(),
        "returning to profile releases invitation data, editors and the isolated copy sink",
    )
}
