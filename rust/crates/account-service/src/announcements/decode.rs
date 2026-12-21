use super::{Entry, Failure, MAX_ID, Promo, Source, Stamp, text};
use serde::Deserialize;
use serde_json::value::RawValue;
use sha2::{Digest, Sha256};
use std::{collections::HashSet, sync::Arc};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

const BAD: Failure = Failure::Network;
const ORIGIN: &str = "https://xm.solov.cc";

pub(super) fn digest(s: &str) -> String {
    use std::fmt::Write;
    let mut hex = String::with_capacity(64);
    for byte in Sha256::digest(s.as_bytes()) {
        write!(hex, "{byte:02x}").expect("writing to a string cannot fail");
    }
    hex
}

fn time(value: &str) -> Result<i64, Failure> {
    if value.len() > 64 {
        return Err(BAD);
    }
    let date = OffsetDateTime::parse(value, &Rfc3339).map_err(|_| BAD)?;
    (date.unix_timestamp_nanos() / 1_000_000)
        .try_into()
        .map_err(|_| BAD)
}

fn row(stamp: &Arc<Stamp>, id: String, title: String, body: String, source: Source) -> Entry {
    Entry {
        original: id.clone(),
        id,
        title,
        body,
        extra: String::new(),
        label: "通知".into(),
        published_ms: None,
        read: false,
        promo: None,
        source,
        stamp: stamp.clone(),
    }
}

#[derive(Deserialize)]
struct Public<'a> {
    #[serde(
        default,
        borrow,
        deserialize_with = "crate::provision::decode::present"
    )]
    success: Option<&'a RawValue>,
    message: Option<String>,
    #[serde(borrow)]
    data: &'a RawValue,
}

fn system(bytes: &[u8]) -> Result<String, Failure> {
    let value: Public<'_> = serde_json::from_slice(bytes).map_err(|_| BAD)?;
    let success = match value.success {
        Some(flag) => flag.get() == "true",
        None => value
            .message
            .is_none_or(|s| s.is_empty() || s.eq_ignore_ascii_case("success")),
    };
    if !success {
        return Err(BAD);
    }
    let body: Option<String> = serde_json::from_str(value.data.get()).map_err(|_| BAD)?;
    Ok(body.unwrap_or_default().trim().to_owned())
}

pub(super) fn combined(
    bytes: &[u8],
    mut entries: Vec<Entry>,
    stamp: &Arc<Stamp>,
) -> Result<Vec<Entry>, Failure> {
    let source = system(bytes)?;
    if source.is_empty() {
        return Ok(entries);
    }
    match text::collection(&source) {
        Ok(Some(items)) => {
            entries.extend(
                items
                    .into_iter()
                    .map(|item| row(stamp, item.id, item.title, item.text, Source::Collection)),
            );
        }
        Ok(None) => {
            let body = text::plain(&source);
            let legacy = digest(&format!("{ORIGIN}\n{source}"));
            let id = format!("legacy-{}", digest(&legacy));
            if !body.is_empty() {
                entries.push(row(stamp, id, "系统公告".into(), body, Source::System));
            }
        }
        Err(e) if entries.is_empty() => return Err(e),
        Err(_) => (),
    }
    Ok(entries)
}

#[derive(Deserialize)]
struct Timeline<'a> {
    #[serde(borrow)]
    announcements: Vec<&'a RawValue>,
}

#[derive(Deserialize)]
struct Bulletin {
    content: String,
    #[serde(rename = "publishDate")]
    published: String,
    extra: Option<String>,
    #[serde(rename = "type")]
    kind: Option<serde_json::Value>,
}

pub(super) fn timeline(bytes: &[u8], stamp: &Arc<Stamp>) -> Vec<Entry> {
    let Ok(data) = serde_json::from_slice::<Public<'_>>(bytes) else {
        return vec![];
    };
    if data.success.is_none_or(|v| v.get() != "true") {
        return vec![];
    }
    let Ok(timeline) = serde_json::from_str::<Timeline<'_>>(data.data.get()) else {
        return vec![];
    };
    let mut dates = HashSet::new();
    let mut ids = HashSet::new();
    let mut entries = Vec::new();
    for raw in timeline.announcements.iter().take(100) {
        let Ok(item) = serde_json::from_str::<Bulletin>(raw.get()) else {
            continue;
        };
        let published = item.published.trim();
        let Ok(ms) = time(published) else { continue };
        let raw = item.content.trim();
        let extra = item.extra.as_deref().unwrap_or("").trim();
        if raw.is_empty()
            || raw.encode_utf16().count() > 2_000
            || extra.encode_utf16().count() > 500
        {
            continue;
        }
        let content = text::plain(raw);
        let Some(first) = content.lines().next() else {
            continue;
        };
        let title = text::truncate(first, 60);
        let body = content
            .split_once('\n')
            .map_or(content.as_str(), |(_, b)| b)
            .trim()
            .to_owned();
        let key = if dates.insert(published.to_owned()) {
            published.to_owned()
        } else {
            format!("{published}\n{raw}")
        };
        let id = format!(
            "newapi-{}",
            digest(&format!("{ORIGIN}\nannouncement\n{key}"))
        );
        if !ids.insert(id.clone()) {
            continue;
        }
        let mut entry = row(stamp, id, title, body, Source::Timeline);
        entry.published_ms = Some(ms);
        entry.extra = text::plain(extra);
        entry.promo = Promo::from_timeline(&entry.title, &entry.body, &entry.extra, ms);
        entry.label = match item.kind.as_ref().and_then(|v| v.as_str()) {
            Some("ongoing") => "进行中",
            Some("success") => "上新",
            Some("warning") => "注意",
            Some("error") => "重要",
            _ => "通知",
        }
        .into();
        entries.push(entry);
    }
    entries.sort_by_key(|e| std::cmp::Reverse(e.published_ms));
    entries.truncate(20);
    entries
}

#[derive(Deserialize)]
struct Historical<'a> {
    code: i64,
    #[serde(borrow)]
    data: &'a RawValue,
}

#[derive(Deserialize)]
struct Notice {
    id: u64,
    title: String,
    content: String,
    read_at: Option<String>,
    updated_at: Option<String>,
    starts_at: Option<String>,
    created_at: Option<String>,
}

fn historical(bytes: &[u8]) -> Result<&RawValue, Failure> {
    let envelope: Historical<'_> = serde_json::from_slice(bytes).map_err(|_| BAD)?;
    if envelope.code != 0 {
        return Err(BAD);
    }
    Ok(envelope.data)
}

pub(super) fn receipt(bytes: &[u8]) -> Result<(), Failure> {
    historical(bytes).map(|_| ())
}

pub(super) fn history(bytes: &[u8], stamp: &Arc<Stamp>) -> Result<Vec<Entry>, Failure> {
    let rows: Vec<&RawValue> = serde_json::from_str(historical(bytes)?.get()).map_err(|_| BAD)?;
    if rows.len() > 100 {
        return Err(BAD);
    }
    let mut seen = HashSet::new();
    let mut entries = Vec::new();
    let mut total = 0usize;
    for raw in rows {
        let item: Notice = serde_json::from_str(raw.get()).map_err(|_| BAD)?;
        total += item.title.len() + item.content.len();
        if !(1..=MAX_ID).contains(&item.id)
            || !seen.insert(item.id)
            || total > 4 * 1024 * 1024
            || item.title.encode_utf16().count() > 256
            || item.title.trim().is_empty()
            || item.content.trim().is_empty()
            || item
                .title
                .chars()
                .chain(item.content.chars())
                .any(|c| c.is_control() && !matches!(c, '\r' | '\n' | '\t'))
        {
            return Err(BAD);
        }
        let title = text::plain(&item.title);
        let body = text::plain(&item.content);
        if title.is_empty() || body.is_empty() {
            return Err(BAD);
        }
        let mut entry = row(
            stamp,
            item.id.to_string(),
            title,
            body,
            Source::Legacy(item.id),
        );
        entry.read = item.read_at.as_deref().map(time).transpose()?.is_some();
        item.updated_at.as_deref().map(time).transpose()?;
        let created = item.created_at.as_deref().map(time).transpose()?;
        let starts = item.starts_at.as_deref().map(time).transpose()?;
        entry.published_ms = created.max(starts);
        entries.push(entry);
    }
    entries.sort_by_key(|entry| {
        std::cmp::Reverse((
            entry.published_ms,
            entry.id.parse::<u64>().unwrap_or_default(),
        ))
    });
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{AccountId, Realm};
    use serde_json::json;
    fn stamp(realm: Realm) -> Arc<Stamp> {
        Arc::new(Stamp {
            account: AccountId::new(realm, 71).unwrap(),
            active: Default::default(),
        })
    }
    #[test]
    fn incomplete_system_collections_keep_a_valid_timeline_without_echoing_an_error() {
        let login = stamp(Realm::Xingmang);
        let invalid = br#"{"success":true,"data":"<div data-newapi-collection='v2'>bad</div>"}"#;
        assert!(combined(invalid, vec![], &login).is_err());
        let data=br#"{"success":true,"data":{"announcements":[{"content":"**First**\nBody","publishDate":"2026-10-07T00:00:00Z"},{"content":"missing date"},{"content":"Bad","publishDate":"invalid"}]}}"#;
        let valid = combined(invalid, timeline(data, &login), &login).unwrap();
        assert_eq!(valid.len(), 1);
        assert_eq!((&*valid[0].title, &*valid[0].body), ("First", "Body"));
        assert!(system(br#"{"message":"error","data":"must not be shown"}"#).is_err());
        assert!(system(br#"{"success":false,"data":"private"}"#).is_err());
        assert!(system(br#"{"success":null,"data":"private"}"#).is_err());
        assert!(system(br#"{"success":true}"#).is_err());
        assert_eq!(
            system(br#"{"message":"success","data":"ok"}"#).unwrap(),
            "ok"
        );
        assert_eq!(system(br#"{"success":true,"data":null}"#).unwrap(), "");
    }
    #[test]
    fn publication_time_identity_survives_typo_corrections_and_collisions_are_separate() {
        let login = stamp(Realm::Xingmang);
        let data = |title: &str| {
            serde_json::to_vec(&json!({"success":true,"data":{"announcements":[
                {"content":title,"publishDate":"2026-10-07T00:00:00Z","type":"warning"},
                {"content":"第二条","publishDate":"2026-10-07T00:00:00Z"},
                {"content":"第三条","publishDate":"2026-10-08T00:00:00Z"}
            ]}}))
            .unwrap()
        };
        let a = timeline(&data("错字"), &login);
        let b = timeline(&data("改正"), &login);
        assert_eq!(a.len(), 3);
        assert_eq!(a[0].title, "第三条");
        assert_eq!(a[1].label, "注意");
        assert_eq!(a[1].id, b[1].id);
        assert_ne!(a[1].id, a[2].id);
    }
    #[test]
    fn legacy_is_sorted_by_start_or_creation_and_refuses_malformed_rows() {
        let login = stamp(Realm::Legacy);
        let mut items = json!({"code":0,"data":[{"title":"普通公告","content":"正文","id":50,"created_at":"2026-10-01T03:00:00Z"},
            {"title":"充值限时特惠","content":"已读","id":42,"created_at":"2026-09-01T03:00:00Z","starts_at":"2026-10-02T03:00:00Z","read_at":"2026-11-01T00:00:00Z"}]});
        let entries = history(&serde_json::to_vec(&items).unwrap(), &login).unwrap();
        assert_eq!(entries[0].id, "42");
        assert!(entries[0].read && entries[0].promo.is_none());
        for id in [
            json!(50),
            json!(0),
            json!(-1),
            json!("abc"),
            json!(1u64 << 53),
        ] {
            items["data"][1]["id"] = id;
            assert!(history(&serde_json::to_vec(&items).unwrap(), &login).is_err());
        }
        assert!(receipt(br#"{"code":1,"data":null}"#).is_err());
        assert!(receipt(br#"{"code":0}"#).is_err());
    }
}
