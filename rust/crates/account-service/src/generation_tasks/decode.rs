use super::{Failure, Query, Task};
use serde::Deserialize;
use serde_json::{Value, value::RawValue};
use std::collections::HashSet;

const MAX_ID: u64 = (1 << 53) - 1;
fn safe(value: &str, credential: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    !value.contains(credential)
        && !value
            .chars()
            .any(|c| c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
        && ![
            "bearer ",
            "authorization",
            "access_token",
            "refresh_token",
            "api_key",
            "api key",
            "apikey=",
            "api_token",
            "accesstoken",
            "refreshtoken",
            "api-key",
            "cookie:",
            "password=",
            "password:",
            "session_token",
            "?token=",
            "&token=",
        ]
        .iter()
        .any(|v| lower.contains(v))
        && !lower
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '-')
            .any(|s| s.starts_with("sk-"))
}

fn text(value: &Value, max: usize, credential: &str) -> String {
    let raw = value.as_str().unwrap_or_default().trim();
    if !safe(raw, credential) || raw.contains("://") {
        return String::new();
    }
    let mut units = 0;
    raw.chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= max
        })
        .collect()
}

fn link(value: &Value, credential: &str) -> String {
    let url = value.as_str().unwrap_or_default().trim();
    let Some(rest) = url.strip_prefix("https://") else {
        return String::new();
    };
    let host = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if host.len() > 253
        || host.split('.').any(|label| {
            label.is_empty()
                || label.len() > 63
                || label.starts_with('-')
                || label.ends_with('-')
                || !label
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
        || url.contains('\\')
        || url.chars().any(char::is_whitespace)
        || url.encode_utf16().take(2049).count() > 2048
        || !safe(url, credential)
    {
        return String::new();
    }
    url.to_owned()
}

fn number(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_str()?.trim().parse().ok())
        .filter(|v| *v <= MAX_ID)
}

fn timestamp(value: &Value) -> Option<i64> {
    number(value)
        .filter(|n| (1..=253_402_300_799).contains(n))
        .map(|n| n as i64)
}

// Read the model aliases alone. The rest of properties and the server's data,
// channel, prompt and account metadata never become owned fields of a Task.
#[derive(Default, Deserialize)]
#[serde(default)]
struct Models {
    origin_model_name: Value,
    upstream_model_name: Value,
}

fn models(raw: Option<&RawValue>) -> Models {
    let Some(raw) = raw else {
        return Models::default();
    };
    if raw.get().starts_with('{') {
        return serde_json::from_str(raw.get()).unwrap_or_default();
    }
    if let Ok(s) = serde_json::from_str::<String>(raw.get())
        && s.trim_start().starts_with('{')
        && s.encode_utf16().take(256 * 1024 + 1).count() <= 256 * 1024
    {
        return serde_json::from_str(&s).unwrap_or_default();
    }
    Models::default()
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Row<'a> {
    id: u64,
    #[serde(default, deserialize_with = "crate::provision::decode::present")]
    user_id: Option<u64>,
    task_id: Value,
    platform: Value,
    group: Value,
    quota: Value,
    action: Value,
    status: Value,
    progress: Value,
    fail_reason: Value,
    result_url: Value,
    submit_time: Value,
    start_time: Value,
    finish_time: Value,
    #[serde(borrow)]
    properties: Option<&'a RawValue>,
}

fn record(raw: &RawValue, query: &Query, credential: &str) -> Result<Option<Task>, Failure> {
    if !raw.get().starts_with('{') {
        return Ok(None);
    }
    let Ok(row) = serde_json::from_str::<Row<'_>>(raw.get()) else {
        return Ok(None);
    };
    if row.user_id.is_some_and(|id| id != query.owner.user_id()) {
        return Err(Failure::Stale);
    }
    if !(1..=MAX_ID).contains(&row.id) {
        return Ok(None);
    }
    let properties = models(row.properties);
    Ok(Some(Task {
        id: row.id,
        task_id: text(&row.task_id, 256, credential),
        platform: text(&row.platform, 64, credential),
        group: text(&row.group, 128, credential),
        quota: number(&row.quota).unwrap_or_default(),
        cost: None,
        action: text(&row.action, 64, credential),
        status: text(&row.status, 32, credential),
        progress: text(&row.progress, 32, credential),
        fail_reason: text(&row.fail_reason, 2000, credential),
        result_url: link(&row.result_url, credential),
        submit_at: timestamp(&row.submit_time),
        start_at: timestamp(&row.start_time),
        finish_at: timestamp(&row.finish_time),
        origin_model_name: text(&properties.origin_model_name, 128, credential),
        upstream_model_name: text(&properties.upstream_model_name, 128, credential),
    }))
}

pub(super) fn page(
    body: &[u8],
    query: &Query,
    credential: &str,
) -> Result<(u64, Vec<Task>), Failure> {
    #[derive(Deserialize)]
    struct Data<'a> {
        #[serde(default, deserialize_with = "crate::provision::decode::present")]
        user_id: Option<u64>,
        page: u64,
        page_size: u64,
        total: u64,
        #[serde(borrow)]
        items: Vec<&'a RawValue>,
    }
    let raw = crate::provision::decode::payload(query.owner, body)?;
    if !raw.get().starts_with('{') {
        return Err(Failure::Network);
    }
    let data: Data<'_> = serde_json::from_str(raw.get()).map_err(|_| Failure::Network)?;
    if data.user_id.is_some_and(|id| id != query.owner.user_id())
        || data.page != query.page
        || data.page_size != query.page_size
    {
        return Err(Failure::Stale);
    }
    if data.total > MAX_ID || data.items.len() as u64 > query.page_size {
        return Err(Failure::Network);
    }
    let mut seen = HashSet::new();
    let mut tasks = Vec::new();
    for raw in data.items {
        if let Some(task) = record(raw, query, credential)? {
            if !seen.insert(task.id) {
                return Err(Failure::Network);
            }
            tasks.push(task);
        }
    }
    Ok((data.total, tasks))
}
