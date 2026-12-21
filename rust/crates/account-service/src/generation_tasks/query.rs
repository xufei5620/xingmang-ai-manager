use super::{AccountId, Calendar, Failure, Realm};

const INVALID: Failure = Failure::InvalidUsageFilter;
const MAX_TIMESTAMP: i64 = 32_503_680_000;

/// Empty fields add no constraint. Local times use YYYY-MM-DDTHH:MM.
/// A date without a time includes that entire local day at the upper end.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct Filters {
    pub start: String,
    pub end: String,
    pub platform: String,
    pub task_id: String,
    pub status: String,
    pub action: String,
}

pub(super) fn status_label(code: &str) -> Option<&'static str> {
    Some(match code {
        "NOT_START" => "尚未开始",
        "SUBMITTED" => "已提交",
        "QUEUED" => "排队中",
        "IN_PROGRESS" => "处理中",
        "SUCCESS" => "已完成",
        "FAILURE" => "失败",
        "UNKNOWN" => "待确认",
        _ => return None,
    })
}

fn text(value: &str, limit: usize) -> Result<String, Failure> {
    let value = value.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    if value.encode_utf16().take(limit + 1).count() > limit
        || value
            .chars()
            .any(|c| c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
    {
        return Err(INVALID);
    }
    Ok(value.to_owned())
}

fn timestamp(clock: &Calendar, value: &str, end: bool) -> Result<Option<i64>, Failure> {
    if value.is_empty() {
        return Ok(None);
    }
    clock
        .local_seconds(value, end)
        .filter(|s| (0..=MAX_TIMESTAMP).contains(s))
        .map(Some)
        .ok_or(INVALID)
}

impl Filters {
    pub fn applied(&self, clock: &Calendar) -> Result<Self, Failure> {
        self.validate(clock).map(|(clean, _, _)| clean)
    }
    fn validate(&self, clock: &Calendar) -> Result<(Self, Option<i64>, Option<i64>), Failure> {
        let clean = Self {
            start: text(&self.start, 16)?,
            end: text(&self.end, 16)?,
            platform: text(&self.platform, 64)?,
            task_id: text(&self.task_id, 256)?,
            status: text(&self.status, 32)?,
            action: text(&self.action, 64)?,
        };
        if !clean.status.is_empty() && status_label(&clean.status).is_none() {
            return Err(INVALID);
        }
        let start = timestamp(clock, &clean.start, false)?;
        let end = timestamp(clock, &clean.end, true)?;
        if start.zip(end).is_some_and(|(a, b)| a > b) {
            return Err(INVALID);
        }
        Ok((clean, start, end))
    }
}

// Private request values can only be built from a validated form. In
// particular the caller cannot set a user ID, channel ID or arbitrary URL.
pub(crate) struct Query {
    pub(super) owner: AccountId,
    pub(super) filters: Filters,
    pub(super) page: u64,
    pub(super) page_size: u64,
    pub(super) start: Option<i64>,
    pub(super) end: Option<i64>,
    #[cfg(any(test, feature = "sample"))]
    pub(super) demo: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl Query {
    pub(super) fn new(
        owner: AccountId,
        filters: Filters,
        page: u64,
        page_size: u64,
        clock: &Calendar,
    ) -> Result<Self, Failure> {
        if owner.realm() != Realm::Xingmang {
            return Err(Failure::WrongRealm);
        }
        if !(1..=1_000_000).contains(&page) || !(1..=100).contains(&page_size) {
            return Err(INVALID);
        }
        let (filters, start, end) = filters.validate(clock)?;
        Ok(Self {
            owner,
            filters,
            page,
            page_size,
            start,
            end,
            #[cfg(any(test, feature = "sample"))]
            demo: Default::default(),
        })
    }
    pub(crate) fn path(&self, realm: Realm, account: AccountId) -> Result<&'static str, Failure> {
        if realm != Realm::Xingmang || account != self.owner || account.realm() != realm {
            return Err(Failure::WrongRealm);
        }
        if self.start.zip(self.end).is_some_and(|(a, b)| a > b) {
            return Err(INVALID);
        }
        Ok("/api/task/self")
    }

    #[cfg(any(test, feature = "https"))]
    pub(crate) fn pairs(&self) -> Vec<(&'static str, String)> {
        let mut pairs = vec![
            ("p", self.page.to_string()),
            ("page_size", self.page_size.to_string()),
        ];
        for (name, value) in [
            ("platform", &self.filters.platform),
            ("task_id", &self.filters.task_id),
            ("status", &self.filters.status),
            ("action", &self.filters.action),
        ] {
            if !value.is_empty() {
                pairs.push((name, value.clone()));
            }
        }
        if let Some(start) = self.start {
            pairs.push(("start_timestamp", start.to_string()));
        }
        if let Some(end) = self.end {
            pairs.push(("end_timestamp", end.to_string()));
        }
        pairs
    }
}
