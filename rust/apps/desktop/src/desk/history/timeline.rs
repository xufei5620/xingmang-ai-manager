//! Group only the current page, in the order returned by the records store.
use super::Record;
use jiff::{Timestamp, Zoned, tz::TimeZone};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Section {
    Today,
    Yesterday,
    Week,
    Older,
}

impl Section {
    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Today => "今天",
            Self::Yesterday => "昨天",
            Self::Week => "近 7 天",
            Self::Older => "更早",
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Activity {
    pub section: Section,
    pub compact: String,
    pub full: String,
}

pub(super) struct Group {
    pub section: Section,
    pub entries: Vec<(usize, Activity)>,
}

pub(super) fn local_now() -> Option<Zoned> {
    Some(Timestamp::now().to_zoned(TimeZone::try_system().ok()?))
}

fn parse_record_time(raw: &str) -> Option<Timestamp> {
    // xingmang_records formats UTC for display, including the literal suffix.
    let stamp = raw.strip_suffix(" UTC")?.replace(' ', "T") + "Z";
    stamp.parse().ok()
}

pub(super) fn activity(raw: Option<&str>, now: Option<&Zoned>) -> Activity {
    let stamp = raw.and_then(parse_record_time);
    let (Some(stamp), Some(now)) = (stamp, now) else {
        // If the OS cannot supply a timezone, retain the explicit UTC time but
        // never describe it as the user's local day.
        let compact = stamp.map(|value| {
            let date = value.to_zoned(TimeZone::UTC).date();
            format!("{}/{}/{} UTC", date.year(), date.month(), date.day())
        });
        return Activity {
            section: Section::Older,
            compact: compact.unwrap_or_else(|| "时间未知".into()),
            full: raw.filter(|_| stamp.is_some()).unwrap_or("时间未知").into(),
        };
    };
    let local = stamp.to_zoned(now.time_zone().clone());
    let date = local.date();
    let days = (now.date() - date).get_days();
    let section = match days {
        ..=0 => Section::Today,
        1 => Section::Yesterday,
        2..=7 => Section::Week,
        _ => Section::Older,
    };
    let elapsed = now.timestamp().as_millisecond() - stamp.as_millisecond();
    let clock = format!("{:02}:{:02}", local.hour(), local.minute());
    let compact = if (0..60_000).contains(&elapsed) {
        "刚刚".into()
    } else if days <= 1 {
        format!("{} {clock}", section.label())
    } else if date.year() == now.year() {
        format!("{}月{}日", date.month(), date.day())
    } else {
        format!("{}年{}月{}日", date.year(), date.month(), date.day())
    };
    let full = format!(
        "{:04}/{}/{} {clock}:{:02}",
        date.year(),
        date.month(),
        date.day(),
        local.second()
    );
    Activity {
        section,
        compact,
        full,
    }
}

pub(super) fn groups(records: &[Record], positions: &[usize], now: Option<&Zoned>) -> Vec<Group> {
    let mut groups: Vec<Group> = Vec::new();
    for &index in positions {
        let Some(record) = records.get(index) else {
            continue;
        };
        let when = activity(record.updated_at.as_deref(), now);
        if let Some(last) = groups.last_mut().filter(|g| g.section == when.section) {
            last.entries.push((index, when));
        } else {
            groups.push(Group {
                section: when.section,
                entries: vec![(index, when)],
            });
        }
    }
    groups
}

#[cfg(test)]
mod tests {
    use super::*;
    use Section::*;

    fn zoned(stamp: &str, zone: &str) -> Zoned {
        stamp
            .parse::<Timestamp>()
            .unwrap()
            .to_zoned(TimeZone::get(zone).unwrap())
    }

    #[test]
    fn midnight_is_a_local_day_boundary_and_the_seventh_day_is_included() {
        let now = zoned("2026-12-09T16:03:00Z", "Asia/Shanghai");
        let describe = |raw| activity(Some(raw), Some(&now));
        assert_eq!(describe("2026-12-09 16:00:00 UTC").compact, "今天 00:00");
        assert_eq!(describe("2026-12-09 15:59:59 UTC").compact, "昨天 23:59");
        assert_eq!(describe("2026-12-09 16:02:01 UTC").compact, "刚刚");
        assert_eq!(describe("2026-12-10 16:02:00 UTC").section, Today);
        assert_eq!(describe("2026-12-08 15:59:59 UTC").section, Week);
        assert_eq!(describe("2026-12-02 16:00:00 UTC").section, Week);
        assert_eq!(describe("2026-12-02 15:59:59 UTC").section, Older);
        assert_eq!(describe("2025-12-02 15:59:59 UTC").compact, "2025年12月2日");
        assert_eq!(
            [Today, Yesterday, Week, Older].map(Section::label),
            ["今天", "昨天", "近 7 天", "更早"]
        );
    }

    #[test]
    fn twenty_three_and_twenty_five_hour_days_still_follow_calendar_dates() {
        let spring = zoned("2026-03-09T04:15:00Z", "America/New_York");
        let fall = zoned("2026-11-02T05:15:00Z", "America/New_York");
        assert_eq!(
            activity(Some("2026-03-08 05:15:00 UTC"), Some(&spring)).section,
            Yesterday
        );
        assert_eq!(
            activity(Some("2026-11-01 04:15:00 UTC"), Some(&fall)).section,
            Yesterday
        );
    }

    #[test]
    fn missing_or_invalid_dates_never_become_today() {
        let now = zoned("2026-06-01T10:00:00Z", "Asia/Shanghai");
        for raw in [None, Some("broken"), Some("2026-06-01 10:00:00")] {
            let stamp = activity(raw, Some(&now));
            assert_eq!(stamp.section, Older);
            assert_eq!(stamp.compact, "时间未知");
        }
        let stamp = activity(Some("2026-06-01 10:00:00 UTC"), None);
        assert_eq!(stamp.section, Older);
        assert_eq!(stamp.compact, "2026/6/1 UTC");
        assert_eq!(stamp.full, "2026-06-01 10:00:00 UTC");
    }

    #[test]
    fn only_adjacent_rows_merge_and_filtered_indices_are_never_renumbered() {
        let now = zoned("2026-06-01T10:00:00Z", "Asia/Shanghai");
        let mut records = xingmang_records::demo();
        records[0].updated_at = None;
        records[1].updated_at = Some("2026-06-01 09:00:00 UTC".into());
        records[2].updated_at = Some("2026-06-01 08:00:00 UTC".into());
        let summary = |positions: &[usize]| {
            groups(&records, positions, Some(&now))
                .into_iter()
                .map(|g| {
                    (
                        g.section,
                        g.entries.into_iter().map(|(i, _)| i).collect::<Vec<_>>(),
                    )
                })
                .collect::<Vec<_>>()
        };
        assert!(summary(&[]).is_empty());
        assert_eq!(summary(&[2, 1, 0]), [(Today, vec![2, 1]), (Older, vec![0])]);
        assert_eq!(
            summary(&[2, 0, 1]),
            [(Today, vec![2]), (Older, vec![0]), (Today, vec![1])]
        );
        assert_eq!(summary(&[2, usize::MAX]), [(Today, vec![2])]);
    }

    #[test]
    fn a_later_page_never_uses_its_row_numbers_as_record_indices() {
        let now = zoned("2026-06-01T10:00:00Z", "Asia/Shanghai");
        let sample = xingmang_records::demo().remove(0);
        let page_size = xingmang_records::PAGE_SIZE;
        let mut items = vec![sample; page_size + 3];
        items[page_size].updated_at = Some("2026-06-01 09:00:00 UTC".into());
        items[page_size + 2].updated_at = None;
        let positions = [page_size, page_size + 2];
        let page = groups(&items, &positions, Some(&now));
        assert_eq!(page.len(), 2);
        assert_eq!(page[0].section, Today);
        assert_eq!(page[0].entries[0].0, page_size);
        assert_eq!(page[1].section, Older);
        assert_eq!(page[1].entries[0].0, page_size + 2);
    }
}
