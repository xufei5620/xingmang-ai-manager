//! Only the hidden desktop with a memory-only account and no storage root.
use super::*;
use checks::{Report, hit, key};
use xingmang_distribution::Order;
use xingmang_route_policy::{Line, Preference};

pub(in crate::desk) fn exercise_network(
    desk: &Entity<Desk>,
    report: &mut Report<'_>,
    w: &mut Window,
    cx: &mut App,
) -> gpui::Result<()> {
    let s = desk.read(cx);
    report.test(
        s.nav.page() == Page::Settings
            && !s.account.connected()
            && s.account.profile().is_none()
            && !s.account.busy
            && s.manager.state_directory().is_none(),
        "network controls use the offline demo without a persistent workspace",
    )?;
    let previous = s.settings.group;
    let light = s.light;
    let edits = s.settings.network_edits;
    let first = s.settings.active_route;
    let first_host = s.account.tool_client().host();
    let line = first.line.other();
    let choice = match line {
        Line::Primary => 1_usize,
        Line::Direct => 2,
    };

    hit(("settings-group", Group::Network as usize), w, cx)?;
    key("home", w, cx);
    report.test(
        desk.read(cx).settings.group == Group::Appearance,
        "settings keyboard navigation still reaches the first group",
    )?;
    hit(("settings-group", Group::Network as usize), w, cx)?;
    report.capture("settings-network", w, cx)?;
    desk.update(cx, |s, c| {
        s.light = !light;
        c.notify();
    });
    let capture = report.capture("settings-network-alt", w, cx);
    desk.update(cx, |s, c| {
        s.light = light;
        c.notify();
    });
    capture?;
    for (index, expected) in [
        (1_usize, Order::MirrorFirst),
        (2, Order::OfficialFirst),
        (0, Order::Auto),
    ] {
        hit(("settings-download", index), w, cx)?;
        let s = desk.read(cx);
        report.test(
            s.manager.order == expected
                && s.settings.network.order == expected
                && !s.manager.busy()
                && !s.manager.confirming(),
            "download choice reaches the installer without starting it",
        )?;
    }

    // Simulate an in-flight account operation, without starting transport.
    desk.update(cx, |s, _| s.account.busy = true);
    let result = hit(("settings-route", choice), w, cx);
    desk.update(cx, |s, _| s.account.busy = false);
    result?;
    let s = desk.read(cx);
    report.test(
        s.settings.network.relay == Preference::Fixed(line)
            && s.settings.active_route == first
            && s.account.tool_client().host() == first_host
            && s.manager.line == first.line,
        "an account operation leaves the new route pending",
    )?;
    report.capture("settings-network-pending", w, cx)?;
    hit(("settings-route", choice), w, cx)?;
    let s = desk.read(cx);
    report.test(
        s.settings.active_route.preference == Preference::Fixed(line)
            && s.manager.line == line
            && s.account.tool_client().host() != first_host
            && !s.manager.busy()
            && !s.manager.confirming(),
        "reselecting a pending line when idle changes only the defaults",
    )?;
    hit(("settings-route", 0_usize), w, cx)?;
    let s = desk.read(cx);
    report.test(
        s.settings.network == Network::default()
            && s.settings.active_route == first
            && s.account.tool_client().host() == first_host
            && s.manager.line == first.line
            && s.manager.order == Order::Auto,
        "automatic settings restore the package-specific defaults",
    )?;
    desk.update(cx, |s, c| {
        s.settings.network_edits = edits;
        s.show_settings_group(previous, w, c);
    });
    Ok(())
}
