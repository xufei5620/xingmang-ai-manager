//! Only used by the hidden, offline desk exercise.
use super::*;
use crate::{
    desk::checks::{Report, hit, key},
    probe::draw,
};

pub(in crate::desk::account) fn exercise(
    desk: &Entity<Desk>,
    report: &mut Report<'_>,
    w: &mut Window,
    c: &mut App,
) -> gpui::Result<()> {
    let a = &desk.read(c).account;
    report.test(
        !a.online && a.prices.reads == 0 && !a.prices.active(),
        "calls and overview do not open the pricing directory",
    )?;
    if a.realm == Realm::Legacy {
        desk.update(c, |s, c| s.account_do(Do::Prices(Action::Open), w, c));
        let state = &desk.read(c).account.prices;
        return report.test(
            !state.active() && state.reads == 0 && state.search.is_none(),
            "legacy ignores a hidden pricing action",
        );
    }

    hit("usage-prices", w, c)?;
    let state = &desk.read(c).account.prices;
    let list = state
        .data()
        .ok_or_else(|| std::io::Error::other("missing practice prices"))?;
    let cells = |model: &str| {
        list.rows()
            .iter()
            .find(|r| r.model == model)
            .map(|r| format::cells(r.kind))
    };
    report.test(
        state.active()
            && state.reads == 1
            && cells("gpt-5.6-sol") == Some(("$1.25".into(), "$10.00".into()))
            && cells("minimax-h3-base") == Some(("分档计价".into(), "—".into()))
            && list.rows().iter().any(|r| {
                r.model == "gpt-image-2"
                    && format::cells(r.kind)
                        == (
                            format!("{} / 次", if r.ratio == 1.5 { "$0.06" } else { "$0.04" }),
                            "—".into(),
                        )
            }),
        "the first price view shows token, tiered and adjusted per-call prices",
    )?;
    let group = list
        .groups()
        .iter()
        .position(|g| g == "图片模型")
        .ok_or_else(|| std::io::Error::other("missing image group"))?;
    let input = state
        .search
        .clone()
        .ok_or_else(|| std::io::Error::other("missing price query"))?;
    report.capture("prices", w, c)?;
    input.update(c, |s, c| {
        s.focus(w, c);
        s.replace_and_mark_text_in_range(Some(0..0), "tupian", Some(6..6), w, c);
    });
    draw(w, c);
    desk.update(c, |s, c| {
        s.account_do(Do::Billing(billing::Action::List), w, c)
    });
    let state = &desk.read(c).account.prices;
    report.test(
        state.composing(c) && state.query(c).is_empty() && state.active(),
        "IME preedit keeps the original results and blocks tab changes",
    )?;
    input.update(c, |s, c| s.replace_text_in_range(None, "图片", w, c));
    draw(w, c);
    let state = &desk.read(c).account.prices;
    report.test(
        !state.composing(c) && state.query(c).as_ref() == "图片",
        "the confirmed Unicode query replaces pinyin",
    )?;
    hit("prices-clear", w, c)?;
    hit("prices-groups", w, c)?;
    key("escape", w, c);
    let state = &desk.read(c).account.prices;
    report.test(
        state.active() && !state.groups_open && state.group.is_none(),
        "Escape dismisses only the group picker",
    )?;
    hit("prices-groups", w, c)?;
    hit(("prices-group", group), w, c)?;
    input.update(c, |s, c| s.set_value(" GPt-IMAGE ", w, c));
    draw(w, c);
    let state = &desk.read(c).account.prices;
    let data = state
        .data()
        .ok_or_else(|| std::io::Error::other("prices disappeared after filtering"))?;
    let rows = state.filtered(data, c);
    report.test(
        state.group.as_deref() == Some("图片模型")
            && !rows.is_empty()
            && rows
                .iter()
                .all(|r| r.group == "图片模型" && r.model.contains("gpt-image")),
        "text search intersects the selected group without another read",
    )?;
    report.capture("prices-filtered", w, c)?;
    hit("usage-list", w, c)?;
    report.test(
        !desk.read(c).account.prices.active(),
        "calls stay available after prices",
    )?;
    hit("usage-prices", w, c)?;
    let state = &desk.read(c).account.prices;
    report.test(
        state.reads == 1
            && state.group.as_deref() == Some("图片模型")
            && state.search.as_ref() == Some(&input),
        "reopening the price tab reuses this login's data and search",
    )?;
    input.update(c, |s, c| s.set_value("没有对应型号", w, c));
    draw(w, c);
    let state = &desk.read(c).account.prices;
    report.test(
        state
            .data()
            .is_some_and(|list| state.filtered(list, c).is_empty()),
        "an empty search is not a failed read",
    )?;
    hit("prices-clear", w, c)?;

    // Inject a late reply followed by the active read's failure at exactly
    // the same boundary used by a worker. No network transport is constructed.
    let ticket = Arc::new(());
    let generation = desk.read(c).account.generation;
    desk.update(c, |s, c| {
        s.account.prices.load = Load::Pending(ticket.clone());
        s.finish_prices(Arc::new(()), generation, Err(Failure::SessionLost), w, c);
        s.finish_prices(
            ticket.clone(),
            generation.wrapping_sub(1),
            Err(Failure::SessionLost),
            w,
            c,
        );
    });
    report.test(
        matches!(desk.read(c).account.prices.load, Load::Pending(_)),
        "an obsolete price reply cannot log out a newer request or session",
    )?;
    desk.update(c, |s, c| {
        s.finish_prices(ticket, generation, Err(Failure::Network), w, c)
    });
    report.capture("prices-unavailable", w, c)?;
    hit("prices-calls", w, c)?;
    let a = &desk.read(c).account;
    report.test(
        !a.prices.active() && a.page == Screen::Billing && a.profile().is_some(),
        "a read error leaves the calls tab available",
    )?;
    hit("usage-prices", w, c)?;
    report.test(
        desk.read(c).account.prices.reads == 1,
        "changing tabs does not implicitly retry a failed read",
    )?;
    hit("prices-retry", w, c)?;
    let state = &desk.read(c).account.prices;
    report.test(
        state.reads == 2
            && state.data().is_some()
            && state.group.is_none()
            && state
                .search
                .as_ref()
                .is_some_and(|s| s.read(c).value().is_empty()),
        "explicit price retry recovers with cleared filters",
    )?;
    hit("usage-list", w, c)?;
    Ok(())
}
