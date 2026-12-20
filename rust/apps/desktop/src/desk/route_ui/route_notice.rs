use std::collections::VecDeque;

pub const HINT_TTL_MS: u64 = 30 * 60_000;
pub const HINT_INTERVAL_MS: u64 = 24 * 60 * 60_000;
pub const HIJACK_GAP_MS: u64 = 7 * 24 * 60 * 60_000;
pub const MAX_SEEN_KEYS: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Site {
    Solov,
    SolovApi,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RoutePref {
    Auto,
    Primary,
    Direct,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Provider {
    Claude,
    Codex,
    Gemini,
    Grok,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SwitchReason {
    Startup,
    Failed,
    HealthFailed,
    LineDown,
    Hijack,
    Incident,
    Recovered,
    PayloadTooLarge,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ToolRun {
    Closed,
    Running,
    Unknown,
    Launched,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RestartDecision {
    Silent,
    Popup,
    CardBadge,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RouteEvent {
    AppRoute { site: Site, changed: bool },
    ToolRoute { line_changed: bool },
    ToolStatusBoard,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostNotifyOutcome {
    SuppressedFocused,
    Disabled,
    Unsupported,
    Duplicate,
    Requested,
}
#[derive(Clone, Copy, Debug)]
pub struct HostNotifyCtx {
    pub window_focused: bool,
    pub desktop_on: bool,
    pub cli_trouble_on: bool,
    pub supported: bool,
}

pub fn app_relaunch_needed(saved: [Option<RoutePref>; 2], active: [Option<RoutePref>; 2]) -> bool {
    (0..2).any(|i| saved[i].unwrap_or(RoutePref::Auto) != active[i].unwrap_or(RoutePref::Auto))
}
pub fn cooldown_due(last_at: Option<u64>, now: u64, gap_ms: u64) -> bool {
    last_at.is_none_or(|at| at > now || now - at >= gap_ms)
}
pub fn within_ttl(at: u64, now: u64, ttl_ms: u64) -> bool {
    now >= at && now - at < ttl_ms
}
pub fn next_notice_id(prev_id: Option<u64>, now: u64) -> u64 {
    now.max(prev_id.unwrap_or(0).saturating_add(1))
}
pub fn os_notify_event(reason: SwitchReason) -> Option<&'static str> {
    (reason == SwitchReason::PayloadTooLarge).then_some("codexPayloadSwitched")
}

pub fn legacy_follow_reason(
    site: Site,
    line_matches: bool,
    reason: SwitchReason,
    change_at: u64,
    now: u64,
) -> Option<SwitchReason> {
    let ok = matches!(
        reason,
        SwitchReason::HealthFailed | SwitchReason::LineDown | SwitchReason::PayloadTooLarge
    );
    (site == Site::SolovApi && line_matches && ok && within_ttl(change_at, now, HINT_TTL_MS))
        .then_some(reason)
}

pub fn decide_tool_restart(
    provider: Provider,
    reason: SwitchReason,
    run: ToolRun,
    hints_on: bool,
    last_hint_at: Option<u64>,
    now: u64,
) -> RestartDecision {
    let payload = reason == SwitchReason::PayloadTooLarge;
    let fault = matches!(
        reason,
        SwitchReason::Failed
            | SwitchReason::HealthFailed
            | SwitchReason::LineDown
            | SwitchReason::Hijack
            | SwitchReason::Incident
    );
    if !(payload || fault) || (payload && provider != Provider::Codex) {
        return RestartDecision::Silent;
    }
    let needs = match provider {
        Provider::Claude => false,
        Provider::Codex => true,
        Provider::Gemini => !matches!(run, ToolRun::Closed),
        Provider::Grok => matches!(run, ToolRun::Running | ToolRun::Unknown),
    };
    if !needs {
        return RestartDecision::Silent;
    }
    if payload || (hints_on && cooldown_due(last_hint_at, now, HINT_INTERVAL_MS)) {
        RestartDecision::Popup
    } else {
        RestartDecision::CardBadge
    }
}

pub fn should_emit_route_ipc(event: RouteEvent, account_site: Site, automatic: bool) -> bool {
    if !automatic {
        return false;
    }
    match event {
        RouteEvent::AppRoute { site, changed } => changed && site == account_site,
        RouteEvent::ToolRoute { line_changed } => line_changed || account_site == Site::Solov,
        RouteEvent::ToolStatusBoard => account_site == Site::Solov,
    }
}

#[derive(Default)]
pub struct RendererNoticeDedup {
    shown_id: Option<u64>,
}
impl RendererNoticeDedup {
    pub fn accept(&mut self, id: u64) -> bool {
        if id == 0 || self.shown_id == Some(id) {
            return false;
        }
        self.shown_id = Some(id);
        true
    }
}

#[derive(Default)]
pub struct HostNotifier {
    seen: VecDeque<String>,
}
impl HostNotifier {
    pub fn notify(
        &mut self,
        event: &str,
        key: &str,
        is_test: bool,
        ctx: HostNotifyCtx,
    ) -> HostNotifyOutcome {
        if !is_test && ctx.window_focused {
            return HostNotifyOutcome::SuppressedFocused;
        }
        if !ctx.desktop_on || (!is_test && !ctx.cli_trouble_on) {
            return HostNotifyOutcome::Disabled;
        }
        if !ctx.supported {
            return HostNotifyOutcome::Unsupported;
        }
        let full = format!("{event}:{key}");
        if !is_test && self.seen.iter().any(|k| k == &full) {
            return HostNotifyOutcome::Duplicate;
        }
        if !is_test {
            self.seen.push_back(full);
            while self.seen.len() > MAX_SEEN_KEYS {
                self.seen.pop_front();
            }
        }
        HostNotifyOutcome::Requested
    }
    pub fn rollback(&mut self, event: &str, key: &str) {
        let full = format!("{event}:{key}");
        if let Some(pos) = self.seen.iter().position(|k| k == &full) {
            self.seen.remove(pos);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn relaunch_ipc_and_restart_rules() {
        use {
            Provider::*, RestartDecision::*, RouteEvent::*, RoutePref::*, Site::*, SwitchReason::*,
            ToolRun::*,
        };
        assert!(
            !app_relaunch_needed([None, None], [Some(Auto), None])
                && app_relaunch_needed([Some(Direct), None], [None, None])
        );
        assert!(
            !app_relaunch_needed([Some(Direct), None], [Some(Direct), None])
                && app_relaunch_needed([Some(Primary), Some(Auto)], [Some(Primary), Some(Primary)])
        );
        assert!(
            !should_emit_route_ipc(
                AppRoute {
                    site: Solov,
                    changed: true
                },
                Solov,
                false
            ) && !should_emit_route_ipc(
                AppRoute {
                    site: SolovApi,
                    changed: true
                },
                Solov,
                true
            )
        );
        assert!(
            should_emit_route_ipc(
                AppRoute {
                    site: SolovApi,
                    changed: true
                },
                SolovApi,
                true
            ) && !should_emit_route_ipc(
                ToolRoute {
                    line_changed: false
                },
                SolovApi,
                true
            )
        );
        assert!(
            should_emit_route_ipc(ToolRoute { line_changed: true }, SolovApi, true)
                && should_emit_route_ipc(ToolStatusBoard, Solov, true)
                && !should_emit_route_ipc(ToolStatusBoard, SolovApi, true)
        );
        let now = 10 * HINT_INTERVAL_MS;
        let dec = |p, r, run, on, at| decide_tool_restart(p, r, run, on, at, now);
        assert_eq!(
            (
                dec(Claude, Failed, Running, true, None),
                dec(Codex, Recovered, Running, true, None),
                dec(Codex, Startup, Running, true, None)
            ),
            (Silent, Silent, Silent)
        );
        assert_eq!(
            (
                dec(Codex, Failed, Closed, true, None),
                dec(Codex, Failed, Running, false, None),
                dec(Codex, Hijack, Running, true, Some(now - 1000))
            ),
            (Popup, CardBadge, CardBadge)
        );
        assert_eq!(
            (
                dec(Codex, Incident, Running, true, Some(now + 1000)),
                dec(Codex, PayloadTooLarge, Closed, false, Some(now - 1000)),
                dec(Grok, PayloadTooLarge, Running, true, None)
            ),
            (Popup, Popup, Silent)
        );
        assert_eq!(
            (
                dec(Grok, LineDown, Closed, true, None),
                dec(Grok, LineDown, Launched, true, None),
                dec(Gemini, HealthFailed, Launched, true, None)
            ),
            (Silent, Silent, Popup)
        );
        assert_eq!(
            (
                legacy_follow_reason(SolovApi, true, HealthFailed, now - 60_000, now),
                legacy_follow_reason(SolovApi, true, LineDown, now - HINT_TTL_MS, now),
                legacy_follow_reason(Solov, true, HealthFailed, now - 1000, now)
            ),
            (Some(HealthFailed), None, None)
        );
    }
    #[test]
    fn dedup_ttl_and_host_notifications() {
        use {HostNotifyOutcome::*, SwitchReason::*};
        let now = 20 * HIJACK_GAP_MS;
        assert!(
            cooldown_due(Some(now - HIJACK_GAP_MS), now, HIJACK_GAP_MS)
                && !cooldown_due(Some(now - 1000), now, HIJACK_GAP_MS)
                && cooldown_due(Some(now + 500), now, HIJACK_GAP_MS)
        );
        assert!(
            within_ttl(now - HINT_TTL_MS + 1, now, HINT_TTL_MS)
                && !within_ttl(now - HINT_TTL_MS, now, HINT_TTL_MS)
                && next_notice_id(Some(1000), 1000) == 1001
        );
        let mut r = RendererNoticeDedup::default();
        assert!(!r.accept(0) && r.accept(1000) && !r.accept(1000) && r.accept(1001));
        assert_eq!(
            (os_notify_event(Failed), os_notify_event(PayloadTooLarge)),
            (None, Some("codexPayloadSwitched"))
        );
        let (mut h, ok) = (
            HostNotifier::default(),
            HostNotifyCtx {
                window_focused: false,
                desktop_on: true,
                cli_trouble_on: true,
                supported: true,
            },
        );
        assert_eq!(
            (
                h.notify(
                    "codexPayloadSwitched",
                    "1",
                    false,
                    HostNotifyCtx {
                        window_focused: true,
                        ..ok
                    }
                ),
                h.notify(
                    "codexPayloadSwitched",
                    "1",
                    false,
                    HostNotifyCtx {
                        cli_trouble_on: false,
                        ..ok
                    }
                ),
                h.notify(
                    "codexPayloadSwitched",
                    "1",
                    false,
                    HostNotifyCtx {
                        supported: false,
                        ..ok
                    }
                )
            ),
            (SuppressedFocused, Disabled, Unsupported)
        );
        assert_eq!(
            (
                h.notify("codexPayloadSwitched", "1", false, ok),
                h.notify("codexPayloadSwitched", "1", false, ok)
            ),
            (Requested, Duplicate)
        );
        h.rollback("codexPayloadSwitched", "1");
        assert_eq!(
            (
                h.notify("codexPayloadSwitched", "1", false, ok),
                h.notify(
                    "test",
                    "1",
                    true,
                    HostNotifyCtx {
                        window_focused: true,
                        cli_trouble_on: false,
                        ..ok
                    }
                ),
                h.notify(
                    "test",
                    "1",
                    true,
                    HostNotifyCtx {
                        desktop_on: false,
                        ..ok
                    }
                )
            ),
            (Requested, Requested, Disabled)
        );
        for i in 0..MAX_SEEN_KEYS - 1 {
            assert_eq!(
                h.notify("codexPayloadNearing", &format!("k{i}"), false, ok),
                Requested
            );
        }
        assert_eq!(
            (
                h.notify("codexPayloadSwitched", "1", false, ok),
                h.notify("codexPayloadNearing", "k63", false, ok),
                h.notify("codexPayloadSwitched", "1", false, ok)
            ),
            (Duplicate, Requested, Requested)
        );
    }
}
