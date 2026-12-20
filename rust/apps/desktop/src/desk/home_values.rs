//! Home only reads snapshots. A report is requested by the refresh button,
//! never by layout, navigation back to Home or a change of accounts.
use super::*;
use jiff::{Timestamp, Zoned, tz::TimeZone};
use xingmang_account_core::{Failure, Realm};
use xingmang_account_service::{
    Balance, Profile,
    reports::{Overview, Spend},
};
use xingmang_billing_core::{
    projection::RunwayHint,
    usage::{UsageBar, UsageRange, usage_cost_text},
};

#[derive(Default)]
pub(super) struct HomeDisplay {
    pub name: String,
    pub balance: Option<String>,
    pub estimate: Option<String>,
    pub weekly: Option<[f32; 7]>,
    pub weekly_total: Option<String>,
    pub weekly_costs: Option<[String; 7]>,
    pub weekday: Option<u8>,
    pub recent: Vec<(String, String)>,
}

#[derive(Debug, PartialEq)]
struct Week {
    heights: [f32; 7],
    costs: [String; 7],
    total: String,
}

fn local_now() -> Option<Zoned> {
    Some(Timestamp::now().to_zoned(TimeZone::try_system().ok()?))
}

fn greeting(hour: i8) -> &'static str {
    match hour {
        5..=10 => "早上好",
        11..=13 => "中午好",
        14..=17 => "下午好",
        _ => "晚上好",
    }
}

fn recent_time(raw: &str, now: &Zoned) -> Option<String> {
    // Record::updated_at is always "YYYY-MM-DD HH:MM:SS UTC".
    let value = raw.strip_suffix(" UTC")?.replace(' ', "T") + "Z";
    let stamp = value.parse::<Timestamp>().ok()?;
    let elapsed = now.timestamp().as_millisecond() - stamp.as_millisecond();
    if (0..60_000).contains(&elapsed) {
        return Some("刚刚".into());
    }
    let time = stamp.to_zoned(now.time_zone().clone());
    let date = time.date();
    let today = now.date();
    if date == today || Some(date) == today.yesterday().ok() {
        let label = if date == today { "今天" } else { "昨天" };
        return Some(format!("{label} {:02}:{:02}", time.hour(), time.minute()));
    }
    let month_day = format!("{}月{}日", date.month(), date.day());
    Some(if date.year() == today.year() {
        month_day
    } else {
        format!("{}年{month_day}", date.year())
    })
}

// Each bar uses the same validated conversion unit. Divide before rounding to
// cents so that even a week of sub-cent activity retains its proportions.
fn weekly(view: &Overview, now: &Zoned) -> Option<Week> {
    let Spend::Trend(report) = &view.spend else {
        return None;
    };
    if view.owner.realm() != Realm::Xingmang
        || view.skipped != 0
        || report.range != UsageRange::Days7
        || report.cost.is_none()
    {
        return None;
    }
    let bars: &[UsageBar; 7] = report.bars.as_slice().try_into().ok()?;
    let mut day = now.date();
    let mut total = 0_u64;
    let mut peak = 0_u64;
    for bar in bars.iter().rev() {
        bar.cost?;
        let interval = bar.segment.interval;
        let start = Timestamp::from_second(interval.start_secs).ok()?;
        if start.to_zoned(now.time_zone().clone()).date() != day
            || interval.end_secs < interval.start_secs
            || interval.end_secs > now.timestamp().as_second()
        {
            return None;
        }
        day = day.yesterday().ok()?;
        total = total.checked_add(bar.totals.quota)?;
        peak = peak.max(bar.totals.quota);
    }
    if total != report.totals.quota {
        return None;
    }
    Some(Week {
        heights: std::array::from_fn(|i| bars[i].totals.quota as f32 / peak.max(1) as f32),
        costs: bars.each_ref().map(|bar| usage_cost_text(bar.cost)),
        total: usage_cost_text(report.cost),
    })
}

fn estimate(view: &Overview, bars: &[f32; 7]) -> Option<String> {
    if !view.subscription_known || view.wallet_micro_usd.is_none() {
        return None;
    }
    let runway = view.estimate?;
    runway.usable_micro_usd?;
    Some(match runway.hint() {
        Some(RunwayHint::Empty) => "余额已用尽".into(),
        Some(RunwayHint::UnderOneDay) => "按近期用量预计不足 1 天".into(),
        Some(RunwayHint::Days(days)) => format!("按近期用量预计可用 {days} 天"),
        Some(RunwayHint::OverOneYear) => "按近期用量可用一年以上".into(),
        None if bars.iter().all(|&n| n == 0.) => "最近 7 天暂无用量".into(),
        None => return None,
    })
}

fn balance(profile: &Profile, view: Option<&Overview>) -> Option<String> {
    let micros = if let Some(report) = view {
        if report.owner != profile.account {
            return None;
        }
        report.wallet_micro_usd?
    } else {
        // Only the legacy profile already contains USD. The Xingmang profile
        // returns raw quota without this request's conversion rate.
        let Balance::Legacy { amount } = profile.balance else {
            return None;
        };
        let n = (amount * 1_000_000.).round();
        if profile.account.realm() != Realm::Legacy || !n.is_finite() || n.abs() >= i64::MAX as f64
        {
            return None;
        }
        n as i64
    };
    Some(account::wallet(Some(micros)))
}

impl Desk {
    pub(super) fn home_display(&self) -> HomeDisplay {
        let now = local_now();
        let mut display = HomeDisplay::default();
        if let Some(profile) = self.account.profile() {
            let report = self.account.home_overview();
            display.name = profile.name.clone();
            display.balance = balance(profile, report);
            if let (Some(report), Some(now)) = (report, &now)
                && let Some(week) = weekly(report, now)
            {
                display.estimate = estimate(report, &week.heights);
                display.weekly = Some(week.heights);
                display.weekly_total = Some(week.total);
                display.weekly_costs = Some(week.costs);
                display.weekday = Some(now.date().weekday().to_sunday_zero_offset() as u8);
            }
        }
        for record in self.history.recent() {
            let title = if self.history.examples() {
                format!("示例 · {}", record.title)
            } else {
                record.title.clone()
            };
            let time = record
                .updated_at
                .as_deref()
                .and_then(|raw| recent_time(raw, now.as_ref()?))
                .unwrap_or_else(|| "时间未记录".into());
            display.recent.push((title, time));
        }
        display
    }

    pub(super) fn home_greeting(&self) -> &'static str {
        local_now().map_or("您好", |now| greeting(now.hour()))
    }

    fn home_interactive(&self, cx: &App) -> bool {
        self.nav.page() == Page::Home
            && self.command.active.is_none()
            && !self.drawer
            && !self.composing(cx)
    }

    pub(super) fn home_recent(&mut self, index: usize, w: &mut Window, cx: &mut Context<Self>) {
        if !self.home_interactive(cx) {
            return;
        }
        if self.history.recent().get(index).is_none() {
            self.notice = Some("最近记录已更新，请重新选择。");
            cx.notify();
            return;
        }
        self.run(Target::Page(Page::History), w, cx);
        if self.nav.page() == Page::History {
            self.show_record(index, w, cx);
        }
    }

    pub(super) fn home_wallet(&mut self, refresh: bool, w: &mut Window, cx: &mut Context<Self>) {
        if !self.home_interactive(cx) {
            return;
        }
        if !refresh || self.account.profile().is_none() {
            self.run(Target::Page(Page::Account), w, cx);
            if self.account.profile().is_some() {
                self.account_do(account::Do::Billing(account::BillingAction::Open), w, cx);
            } else {
                self.notice = Some("请先登录后查看余额与用量。");
                cx.notify();
            }
            return;
        }
        let (generation, reader) = match self.account.begin_home_read() {
            Ok(Some(request)) => request,
            Ok(None) => return,
            Err(e) => {
                self.notice = Some(e.message());
                cx.notify();
                return;
            }
        };
        let fetch = move || reader.overview(UsageRange::Days7);
        if self.account.connected() {
            self.notice = Some("正在刷新余额与用量…");
            cx.notify();
            cx.spawn_in(w, async move |this, cx| {
                let result = cx.background_executor().spawn(async move { fetch() }).await;
                let _ =
                    this.update_in(cx, |s, w, c| s.finish_home_wallet(generation, result, w, c));
            })
            .detach();
        } else {
            self.finish_home_wallet(generation, fetch(), w, cx);
        }
    }

    fn finish_home_wallet(
        &mut self,
        generation: u64,
        result: Result<Overview, Failure>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // Consume the handle even if the user navigated away during the read.
        // An off-screen completion must not replace the snapshot or a notice.
        let on_home = self.nav.page() == Page::Home;
        let result = if on_home { result } else { Err(Failure::Stale) };
        let Some(outcome) = self.account.finish_home_read(generation, result, w, cx) else {
            return;
        };
        if on_home {
            self.notice = match outcome {
                Err(e) => Some(e.message()),
                Ok(())
                    if self
                        .account
                        .home_overview()
                        .is_none_or(|r| r.wallet_micro_usd.is_none()) =>
                {
                    Some("暂未获取美元余额，请稍后刷新。")
                }
                Ok(()) if self.account.home_overview().is_some_and(|r| r.skipped > 0) => {
                    Some("部分用量未计入，暂不显示七日趋势和可用时长。")
                }
                Ok(()) => None,
            };
        }
        cx.notify();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use xingmang_account_core::AccountId;
    use xingmang_billing_core::{
        calendar::Calendar,
        projection::BalanceRunway,
        usage::{UsagePart, UsageTotals},
    };

    fn clock(stamp: &str) -> Zoned {
        stamp.parse::<Timestamp>().unwrap().to_zoned(TimeZone::UTC)
    }

    fn overview(now: &Zoned, quotas: [u64; 7], unit: Option<u64>) -> Overview {
        let plan = Calendar::in_zone(now.timestamp().as_second(), "UTC")
            .unwrap()
            .plan(UsageRange::Days7)
            .unwrap();
        let parts: Vec<_> = plan
            .queries()
            .iter()
            .zip(quotas)
            .map(|(&query, quota)| {
                UsagePart::new(
                    query,
                    UsageTotals {
                        quota,
                        ..Default::default()
                    },
                )
            })
            .collect();
        Overview {
            owner: AccountId::new(Realm::Xingmang, 1).unwrap(),
            wallet_micro_usd: Some(-12_300),
            spend: Spend::Trend(Box::new(plan.summarize(&parts, unit).unwrap())),
            loaded_at: String::new(),
            subscription_known: true,
            plan: None,
            preference: None,
            estimate: Some(BalanceRunway {
                usable_micro_usd: Some(0),
                ..Default::default()
            }),
            skipped: 0,
        }
    }

    #[test]
    fn greeting_and_history_use_local_calendar_boundaries() {
        assert_eq!(
            [4, 5, 10, 11, 13, 14, 17, 18].map(greeting),
            [
                "晚上好",
                "早上好",
                "早上好",
                "中午好",
                "中午好",
                "下午好",
                "下午好",
                "晚上好"
            ]
        );
        let now = clock("2026-01-01T00:02:00Z");
        let at = |s| recent_time(s, &now);
        assert_eq!(at("2026-01-01 00:01:01 UTC").as_deref(), Some("刚刚"));
        assert_eq!(at("2026-01-01 00:01:00 UTC").as_deref(), Some("今天 00:01"));
        assert_eq!(at("2025-12-31 23:59:00 UTC").as_deref(), Some("昨天 23:59"));
        assert_eq!(
            at("2025-12-30 23:59:00 UTC").as_deref(),
            Some("2025年12月30日")
        );
        assert_eq!(at("unknown"), None);
    }

    #[test]
    fn raw_quota_and_other_accounts_are_never_displayed_as_dollars() {
        let view = overview(&clock("2026-01-20T12:00:00Z"), [1; 7], Some(2));
        let mut profile = Profile {
            account: view.owner,
            name: String::new(),
            email: None,
            balance: Balance::Xingmang {
                remaining: Some(1000),
                used: None,
                requests: None,
            },
        };
        assert_eq!(balance(&profile, None), None);
        assert_eq!(balance(&profile, Some(&view)).as_deref(), Some("-$0.01"));
        profile.account = AccountId::new(Realm::Legacy, 1).unwrap();
        profile.balance = Balance::Legacy { amount: 12.5 };
        assert_eq!(balance(&profile, Some(&view)), None);
        assert_eq!(balance(&profile, None).as_deref(), Some("$12.50"));
    }

    #[test]
    fn weekly_requires_all_seven_current_days_and_their_conversion_unit() {
        let now = clock("2026-01-20T12:00:00Z");
        let mut view = overview(&now, [1, 0, 2, 4, 3, 1, 0], Some(1_000_000));
        let week = weekly(&view, &now).unwrap();
        assert_eq!(week.heights, [0.25, 0., 0.5, 1., 0.75, 0.25, 0.]);
        assert_eq!(week.costs[3], "$0.000004");
        assert_eq!(week.costs[1], "$0.00");
        assert_eq!(week.total, "$0.000011");
        assert_eq!(weekly(&view, &clock("2026-01-21T00:00:00Z")), None);
        assert_eq!(weekly(&overview(&now, [1; 7], None), &now), None);
        view.skipped = 1;
        assert_eq!(weekly(&view, &now), None);
        view.skipped = 0;
        if let Spend::Trend(data) = &mut view.spend {
            data.range = UsageRange::Hours24;
        }
        assert_eq!(weekly(&view, &now), None);
        if let Spend::Trend(data) = &mut view.spend {
            data.range = UsageRange::Days7;
            data.bars.pop();
        }
        assert_eq!(weekly(&view, &now), None);
    }

    #[test]
    fn confirmed_zero_usage_is_distinct_from_unknown_subscription_or_budget() {
        let now = clock("2026-01-20T12:00:00Z");
        let mut view = overview(&now, [0; 7], Some(1));
        let bars = weekly(&view, &now).unwrap().heights;
        assert_eq!(bars, [0.; 7]);
        assert_eq!(estimate(&view, &bars).as_deref(), Some("最近 7 天暂无用量"));
        view.subscription_known = false;
        assert_eq!(estimate(&view, &bars), None);
        view.subscription_known = true;
        view.estimate = Some(BalanceRunway::default());
        assert_eq!(estimate(&view, &bars), None);
    }
}
