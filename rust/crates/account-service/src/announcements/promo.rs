use super::{DAY, WEEK};
use crate::topup::Info;
use regex::{Captures, Regex};
use std::sync::LazyLock;
use time::{Date, Month, OffsetDateTime};

const BEIJING: i64 = 8 * 3_600_000;

pub(super) fn day(at: i64) -> i64 {
    at.saturating_add(BEIJING).div_euclid(DAY)
}

pub(super) fn calendar(at: i64) -> Option<OffsetDateTime> {
    OffsetDateTime::from_unix_timestamp(at.checked_add(BEIJING)?.div_euclid(1_000)).ok()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PromoKind {
    Recharge,
    Invite,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Promo {
    pub kind: PromoKind,
    pub ends_ms: i64,
    pub explicit: bool,
    starts_ms: i64,
}

impl Promo {
    pub(super) fn from_timeline(
        title: &str,
        body: &str,
        extra: &str,
        published: i64,
    ) -> Option<Self> {
        let kind = kind(title)?;
        let source = format!("{title}\n{body}\n{extra}");
        let end = deadline(&source, published);
        Some(Self {
            kind,
            ends_ms: end.unwrap_or(published.saturating_add(WEEK)),
            explicit: end.is_some(),
            starts_ms: published,
        })
    }

    pub fn active(&self, now_ms: i64) -> bool {
        self.starts_ms <= now_ms && now_ms < self.ends_ms
    }

    pub fn deadline(&self, now_ms: i64) -> Option<String> {
        if !self.explicit || !self.active(now_ms) {
            return None;
        }
        let end = calendar(self.ends_ms)?;
        let days = day(self.ends_ms) - day(now_ms);
        let clock = format!("{:02}:{:02}（北京时间）结束", end.hour(), end.minute());
        Some(match days {
            0 => format!("今天 {clock}"),
            1 => format!("明天 {clock}"),
            _ => format!(
                "{}月{}日 {clock}，还剩 {days} 天",
                end.month() as u8,
                end.day()
            ),
        })
    }
}

fn kind(title: &str) -> Option<PromoKind> {
    let title = title.split_whitespace().collect::<String>();
    if [
        "维护",
        "暂停",
        "停止",
        "故障",
        "异常",
        "延迟",
        "关闭",
        "下线",
        "取消",
        "调整",
        "变更",
        "已结束",
        "提前结束",
    ]
    .iter()
    .any(|s| title.contains(s))
        || ![
            "活动", "送", "赠", "优惠", "折", "礼", "返", "福利", "特惠", "奖励", "红包", "限时",
            "双倍", "翻倍", "加码",
        ]
        .iter()
        .any(|s| title.contains(s))
    {
        return None;
    }
    if title.contains("充值") {
        Some(PromoKind::Recharge)
    } else if title.contains("邀请") {
        Some(PromoKind::Invite)
    } else {
        None
    }
}

// Match explicit deadlines, then ranges, then trailing words such as
// "10月7日前". Dates embedded in prices or discount labels are not deadlines.
const DATE: &str = r"(?:([0-9]{4})\s*[-/.年]\s*)?([0-9]{1,2})\s*[-/.月]\s*([0-9]{1,2})\s*[日号]?(?:\s*([0-9]{1,2})\s*[:：点]\s*([0-9]{2})?)?";
const SEP: &str = r"[^0-9\n]{0,3}?[-~～—–至到]\s*";
const SHORT: &str = r"([0-9]{1,2})\s*[日号](?:\s*([0-9]{1,2})\s*[:：点]\s*([0-9]{2})?)?";
static MARKED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?:截止|截至|结束|到期|有效期|即日起)[^0-9\n]{{0,8}}{DATE}"
    ))
    .unwrap()
});
static RANGE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!("{DATE}{SEP}{DATE}")).unwrap());
static SHORT_RANGE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!("{DATE}{SEP}{SHORT}")).unwrap());
static TAIL: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("^{SEP}{DATE}")).unwrap());
static SHORT_TAIL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!("^{SEP}{SHORT}")).unwrap());
static TRAILING: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!(r"{DATE}\s*(?:之前|以前|前|截止|截至|结束|止)")).unwrap());

struct Parts {
    year: Option<i32>,
    month: u8,
    day: u8,
    hour: Option<u8>,
    minute: Option<u8>,
}

impl Parts {
    fn extract(c: &Captures<'_>, n: usize) -> Self {
        Self {
            year: c.get(n).and_then(|v| v.as_str().parse().ok()),
            month: c[n + 1].parse().unwrap_or(0),
            day: c[n + 2].parse().unwrap_or(0),
            hour: c.get(n + 3).and_then(|v| v.as_str().parse().ok()),
            minute: c.get(n + 4).and_then(|v| v.as_str().parse().ok()),
        }
    }
    fn short(self, c: &Captures<'_>, n: usize) -> Option<Self> {
        let day = c[n].parse().ok()?;
        (day > self.day).then(|| Self {
            day,
            hour: c.get(n + 1).and_then(|v| v.as_str().parse().ok()),
            minute: c.get(n + 2).and_then(|v| v.as_str().parse().ok()),
            ..self
        })
    }
    fn time(&self, year: i32) -> Option<i64> {
        let date =
            Date::from_calendar_date(year, Month::try_from(self.month).ok()?, self.day).ok()?;
        let (hour, minute, second) = match self.hour {
            None => (23, 59, 59),
            Some(hour) => (hour, self.minute.unwrap_or(0), 0),
        };
        Some(
            date.with_hms(hour, minute, second)
                .ok()?
                .assume_utc()
                .unix_timestamp()
                * 1_000
                - BEIJING,
        )
    }
}

fn parts(source: &str) -> Option<Parts> {
    if let Some(c) = MARKED.captures(source) {
        let rest = &source[c.get(0)?.end()..];
        if let Some(tail) = TAIL.captures(rest) {
            return Some(Parts::extract(&tail, 1));
        }
        let start = Parts::extract(&c, 1);
        if let Some(tail) = SHORT_TAIL.captures(rest) {
            return start.short(&tail, 1);
        }
        return Some(start);
    }
    if let Some(c) = RANGE.captures(source) {
        return Some(Parts::extract(&c, 6));
    }
    if let Some(c) = SHORT_RANGE.captures(source) {
        return Parts::extract(&c, 1).short(&c, 6);
    }
    TRAILING.captures(source).map(|c| Parts::extract(&c, 1))
}

fn deadline(text: &str, published: i64) -> Option<i64> {
    let source = text.chars().take(4000).collect::<String>();
    let p = parts(&source)?;
    let end = match p.year {
        Some(year) => p.time(year)?,
        None => {
            let year = calendar(published)?.year();
            p.time(year)
                .filter(|t| *t >= published.saturating_sub(31 * DAY))
                .or_else(|| p.time(year + 1))?
        }
    };
    (end > published && end <= published.saturating_add(120 * DAY)).then_some(end)
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Tier {
    pub amount: u64,
    pub pay: f64,
    pub percent: u64,
    pub best: bool,
}

pub(super) fn tiers(info: &Info) -> Vec<Tier> {
    // Legacy multipliers and the current site's discounted USD tiers are
    // different units. Only the latter appear on a timeline promotion.
    if info.multiplier().is_some() {
        return Vec::new();
    }
    let mut presets = info.presets().to_vec();
    presets.sort_unstable();
    presets.dedup();
    let mut tiers = presets
        .into_iter()
        .filter_map(|amount| {
            let gift = info.offer(amount).gift?;
            let pay = ((amount as f64 - gift.usd) * 100.).round() / 100.;
            (pay.is_finite() && pay > 0.0).then_some(Tier {
                amount,
                pay,
                percent: gift.percent,
                best: false,
            })
        })
        .take(8)
        .collect::<Vec<_>>();
    if tiers.len() > 1
        && let Some(best) = tiers.iter().map(|t| t.percent).max()
        && let Some(tier) = tiers.iter_mut().find(|t| t.percent == best)
    {
        tier.best = true
    }
    tiers
}

#[cfg(test)]
mod tests {
    use super::*;
    fn at(s: &str) -> i64 {
        OffsetDateTime::parse(s, &time::format_description::well_known::Rfc3339)
            .unwrap()
            .unix_timestamp()
            * 1000
    }
    #[test]
    fn beijing_deadlines_include_short_ranges_midnight_year_rollover_and_invalid_dates() {
        let start = at("2026-09-28T10:00:00+08:00");
        for body in [
            "截止 10月7日",
            "即日起至10月7日，充值满 100 送 20",
            "有效期至 2026年10月7日",
            "有效期：10月1日-10月7日",
            "有效期：10月1日-7日",
            "10月7日前充值",
            "10月1日开始，10月7日结束",
            "活动时间：10月1日-7日",
            "活动时间：10月1日-10月7日；10月10日前到账",
        ] {
            assert_eq!(
                deadline(body, start),
                Some(at("2026-10-07T15:59:59Z")),
                "{body}"
            );
        }
        for (body, expected) in [
            ("活动截止：2026-10-07 23:00", "2026-10-07T15:00:00Z"),
            (
                "活动时间 2026年10月1日 至 2026年10月8日 12:00",
                "2026-10-08T04:00:00Z",
            ),
            ("10月7日 20:00 之前到账的都算", "2026-10-07T12:00:00Z"),
        ] {
            assert_eq!(deadline(body, start), Some(at(expected)), "{body}");
        }
        for bad in [
            "即日起，充值满 100 送 20",
            "10月1日-7折",
            "活动时间：10月7日-1日",
            "截止 2062-10-07",
            "截止 2026-09-01",
            "截止 13月40日",
            "截止 10月7日 25:61",
        ] {
            assert_eq!(deadline(bad, start), None, "{bad}");
        }
        assert_eq!(
            deadline("截止 1月3日", at("2026-12-28T00:00:00Z")),
            Some(at("2027-01-03T15:59:59Z"))
        );
        assert_eq!(deadline("截止 2月30日", at("2027-02-01T00:00:00Z")), None);
    }
    #[test]
    fn policy_changes_never_promote_recharging_and_only_real_deadlines_are_shown() {
        for text in [
            "充值通道维护通知",
            "充值优惠调整",
            "充值活动暂停",
            "邀请码使用说明",
            "充值到账延迟说明",
            "充值功能升级公告",
        ] {
            assert!(kind(text).is_none());
        }
        let start = at("2026-09-28T10:00:00+08:00");
        let invite = Promo::from_timeline("邀请有礼", "", "", start).unwrap();
        assert_eq!(invite.kind, PromoKind::Invite);
        assert!(invite.deadline(start).is_none());
        assert!(!invite.active(start - 1));
        assert!(invite.active(start + WEEK - 1));
        assert!(!invite.active(start + WEEK));
        let offer =
            Promo::from_timeline("国庆 充值 送 20%", "", "截止10月7日 23:59", start).unwrap();
        assert!(offer.deadline(start).unwrap().contains("北京时间"));
        assert!(offer.active(at("2026-10-07T15:58:00Z")));
        assert!(!offer.active(at("2026-10-07T15:59:00Z")));
    }
}
