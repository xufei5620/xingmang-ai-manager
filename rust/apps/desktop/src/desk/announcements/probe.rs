//! Hidden GPUI window only. Use the same pointer, keyboard and service paths as
//! the application. No web view, operating-system notification or external URL.
use super::controller::Loaded;
use super::*;
use crate::{
    desk::checks::{Report, hit, key},
    probe::draw,
};
use xingmang_account_core::Realm;

pub(in crate::desk) fn exercise(
    desk: &Entity<Desk>,
    report: &mut Report<'_>,
    w: &mut Window,
    c: &mut App,
) -> gpui::Result<()> {
    let s = desk.read(c);
    let owner = s.account.profile().ok_or(Failure::SessionLost)?.account;
    report.test(
        !w.is_visible()
            && !s.account.connected()
            && s.account.page == account::Screen::Profile
            && s.announcement_current()
            && s.announcements.unseen()
            && !s.announcements.saving(),
        "a signed-in sample has an unseen announcement without a disk write",
    )?;
    let previous_light = s.light;
    if owner.realm() == Realm::Xingmang {
        let first = s
            .announcements
            .feed
            .as_ref()
            .and_then(|f| f.tiers.first())
            .ok_or(Failure::Stale)?
            .amount;
        hit(("desk-tab", Page::Home as usize), w, c)?;
        report.capture("announcements-home", w, c)?;
        hit(("announcement-home-tier", 0usize), w, c)?;
        report.test(
            desk.read(c).announcement_prefill_matches(first, c)
                && desk.read(c).announcements.unseen(),
            "the home offer pre-fills its own tier without acknowledging unrelated news",
        )?;
        hit("wallet-back", w, c)?;
        report.test(
            desk.read(c).nav.page() == Page::Account
                && desk.read(c).account.page == account::Screen::Profile,
            "returning from the home promotion restores the account profile",
        )?;
    }
    hit("desk-announcements", w, c)?;
    let s = desk.read(c);
    report.test(
        s.announcements.open()
            && !s.announcements.unseen()
            && s.announcements
                .feed
                .as_ref()
                .is_some_and(|f| f.entries.iter().any(|e| !e.read)),
        "opening the bell clears attention but preserves unread rows",
    )?;
    report.capture("announcements", w, c)?;
    key(
        if cfg!(target_os = "macos") {
            "cmd-k"
        } else {
            "ctrl-k"
        },
        w,
        c,
    );
    report.test(
        desk.read(c).command.active.is_none() && desk.read(c).announcements.open(),
        "the underlying command palette stays closed while reading announcements",
    )?;

    // Exercise the ordinary failure completion and pointer retry without
    // sending an invalid request or depending on a network failure.
    desk.update(c, |s, c| {
        if let Some(revision) = s.announcements.begin() {
            s.receive_announcements(
                Loaded {
                    revision,
                    feed: Err(Failure::Network),
                    saved: Ok(None),
                },
                w,
                c,
            );
        }
    });
    draw(w, c);
    report.test(
        desk.read(c).announcements.failed,
        "a safe retry replaces a failed feed",
    )?;
    report.capture("announcements-error", w, c)?;
    hit("announcement-retry", w, c)?;
    report.test(
        !desk.read(c).announcements.failed && desk.read(c).announcements.feed.is_some(),
        "retry reloads the same sample login",
    )?;
    hit("announcement-filter-unread", w, c)?;
    let index = *desk
        .read(c)
        .announcements
        .visible()
        .first()
        .ok_or(Failure::Stale)?;
    hit(("announcement-item", index), w, c)?;
    let panel = &desk.read(c).announcements;
    report.test(
        panel.selected() == Some(index)
            && panel.feed.as_ref().is_some_and(|f| f.entries[index].read),
        "only an opened row becomes read",
    )?;
    key("escape", w, c);
    let panel = &desk.read(c).announcements;
    report.test(
        panel.open() && panel.selected().is_none() && !panel.visible().contains(&index),
        "Escape returns to the filtered list without the just-read row",
    )?;
    hit("announcement-filter-all", w, c)?;
    if owner.realm() == Realm::Xingmang {
        let feed = desk
            .read(c)
            .announcements
            .feed
            .as_ref()
            .ok_or(Failure::Stale)?;
        let index = feed
            .entries
            .iter()
            .position(|e| e.promo.is_some_and(|p| p.kind == PromoKind::Recharge))
            .ok_or(Failure::Stale)?;
        let (pos, tier) = feed
            .tiers
            .iter()
            .enumerate()
            .find(|(_, t)| t.best)
            .ok_or(Failure::Stale)?;
        let amount = tier.amount;
        hit(("announcement-item", index), w, c)?;
        report.capture("announcements-offer", w, c)?;
        desk.update(c, |s, c| {
            s.light = !previous_light;
            c.notify();
        });
        report.capture("announcements-offer-alt", w, c)?;
        desk.update(c, |s, c| {
            s.light = previous_light;
            if let Some(feed) = &mut s.announcements.feed {
                feed.can_topup = false;
            }
            s.announcement_action(
                s.announcements.revision,
                Action::Prefill(index, amount),
                w,
                c,
            );
            c.notify();
        });
        report.capture("announcements-offer-readonly", w, c)?;
        report.test(
            desk.read(c).announcements.selected() == Some(index)
                && desk.read(c).account.page == account::Screen::Profile,
            "an account without top-up permission can read an offer but cannot act on it",
        )?;
        desk.update(c, |s, c| {
            if let Some(feed) = &mut s.announcements.feed {
                feed.can_topup = true;
            }
            s.announcement_action(
                s.announcements.revision,
                Action::Prefill(index, u64::MAX),
                w,
                c,
            );
            c.notify();
        });
        report.test(
            desk.read(c).announcements.selected() == Some(index),
            "a fabricated tier cannot reach the wallet",
        )?;
        hit("announcement-today", w, c)?;
        let (feed, state) = desk.read(c).announcements.data().ok_or(Failure::Stale)?;
        report.test(
            state.visible(feed, now_ms()).is_none()
                && desk.read(c).announcements.selected() == Some(index),
            "snooze hides today's reminder while keeping the offer readable",
        )?;
        hit(("announcement-tier", pos), w, c)?;
        report.test(
            !desk.read(c).announcements.open()
                && desk.read(c).announcement_prefill_matches(amount, c),
            "a click on the best tier only pre-fills its amount without review, order or checkout",
        )?;
        report.capture("announcements-wallet", w, c)?;
        hit("wallet-back", w, c)?;
        report.test(
            desk.read(c).nav.page() == Page::Account
                && desk.read(c).account.page == account::Screen::Profile,
            "returning from the reader promotion restores the account profile",
        )?;
        hit("desk-announcements", w, c)?;
        hit("announcement-all", w, c)?;
        report.test(
            desk.read(c)
                .announcements
                .feed
                .as_ref()
                .is_some_and(|f| f.entries.iter().all(|e| e.read)),
            "mark-all completes through the same login's read service",
        )?;
        report.test(
            desk.read(c)
                .announcements
                .overlay
                .as_ref()
                .is_some_and(|panel| panel.trap.is_focused(w)),
            "the reader retains keyboard focus after the mark-all button disappears",
        )?;
    }
    key("escape", w, c);
    report.test(
        !desk.read(c).announcements.open(),
        "a single Escape closes the announcement list",
    )?;
    report.test(
        desk.read(c).nav.page() == Page::Account
            && desk.read(c).account.page == account::Screen::Profile
            && desk.read(c).light == previous_light,
        "closing the announcement reader restores the profile and appearance",
    )?;
    Ok(())
}
