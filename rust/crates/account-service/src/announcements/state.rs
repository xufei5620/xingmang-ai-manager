//! Only bounded, account-scoped indexes are persisted. A damaged record
//! remains untouched while the current login can still use in-memory marks.
use super::{AccountId, Entry, Feed, MAX_ID, PromoKind, Realm, Source, WEEK, promo::day};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

const LIMIT: usize = 64 * 1024;
const MARKS: usize = 200;
const PROMOS: usize = 50;
const MAX_DAY: i64 = 3_000_000;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ReminderKind {
    Arrival,
    Daily,
    News,
}

#[derive(Clone)]
pub struct Reminder {
    pub id: String,
    pub event_key: String,
    pub kind: ReminderKind,
    pub notify: bool,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Index {
    version: u8,
    owner: String,
    migrated: bool,
    read: Vec<String>,
    seen: Vec<String>,
    notified: Vec<String>,
    acknowledged: Vec<String>,
    snoozed: Vec<(String, i64)>,
    reminded: Vec<(String, i64)>,
    bar: Option<i64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Earlier {
    version: u8,
    scope: String,
    ids: Vec<String>,
}

#[derive(Clone)]
pub struct ReadState {
    account: AccountId,
    index: Index,
    writable: bool,
}

fn scope(account: AccountId) -> String {
    let prefix = match account.realm() {
        Realm::Xingmang => "xm-account",
        Realm::Legacy => "api-account",
    };
    format!("{prefix}:{}", account.user_id())
}

fn key(account: AccountId) -> String {
    super::decode::digest(&scope(account))
}

fn valid(realm: Realm, id: &str) -> bool {
    match realm {
        Realm::Legacy => id
            .parse::<u64>()
            .is_ok_and(|v| (1..=MAX_ID).contains(&v) && v.to_string() == id),
        Realm::Xingmang => id
            .strip_prefix("newapi-")
            .or_else(|| id.strip_prefix("legacy-"))
            .is_some_and(|s| {
                s.len() == 64
                    && s.bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            }),
    }
}

fn valid_marks(ids: &[String], realm: Realm, limit: usize) -> bool {
    ids.len() <= limit
        && ids.iter().all(|id| valid(realm, id))
        && ids.iter().collect::<HashSet<_>>().len() == ids.len()
}

fn valid_day(day: i64) -> bool {
    (0..=MAX_DAY).contains(&day)
}

fn parse(saved: &str, account: AccountId) -> Option<Index> {
    if saved.len() > LIMIT {
        return None;
    }
    let realm = account.realm();
    if realm == Realm::Xingmang
        && let Ok(old) = serde_json::from_str::<Earlier>(saved)
    {
        return (old.version == 1
            && old.scope == scope(account)
            && valid_marks(&old.ids, realm, MARKS))
        .then(|| Index {
            version: 2,
            owner: key(account),
            read: old.ids,
            ..Default::default()
        });
    }
    let data = serde_json::from_str::<Index>(saved).ok()?;
    if data.version != 2
        || data.owner != key(account)
        || ![&data.read, &data.seen, &data.notified]
            .into_iter()
            .all(|ids| valid_marks(ids, realm, MARKS))
        || !valid_marks(&data.acknowledged, realm, PROMOS)
        || !data.bar.is_none_or(valid_day)
    {
        return None;
    }
    for dates in [&data.snoozed, &data.reminded] {
        let mut used = HashSet::new();
        if dates.len() > PROMOS
            || !dates
                .iter()
                .all(|(id, d)| valid(realm, id) && valid_day(*d) && used.insert(id))
        {
            return None;
        }
    }
    Some(data)
}

fn remember(list: &mut Vec<String>, id: &str, max: usize) {
    list.retain(|v| v != id);
    if list.len() >= max {
        list.remove(0);
    }
    list.push(id.into());
}

fn stamp(list: &mut Vec<(String, i64)>, id: &str, day: i64) {
    if !valid_day(day) {
        return;
    }
    list.retain(|(v, _)| v != id);
    if list.len() >= PROMOS {
        list.remove(0);
    }
    list.push((id.into(), day));
}

fn marked(list: &[(String, i64)], id: &str) -> Option<i64> {
    list.iter()
        .find_map(|(key, day)| (key == id).then_some(*day))
}

fn normalize(s: &str) -> String {
    s.split_whitespace().collect()
}

// Use the renderer's deterministic bridge key. No text, site or user id
// is exposed to the host notification service.
fn event(mut ids: Vec<String>) -> String {
    ids.sort_unstable();
    let hash = ids.join("\n").chars().fold(0x811c9dc5u32, |hash, c| {
        (hash ^ c as u32).wrapping_mul(0x01000193)
    });
    format!("notice-{hash:08x}")
}

impl ReadState {
    pub fn restore(account: AccountId, saved: Option<&str>) -> Self {
        let index = saved.and_then(|s| parse(s, account));
        Self {
            account,
            writable: saved.is_none() || index.is_some(),
            index: index.unwrap_or_else(|| Index {
                version: 2,
                owner: key(account),
                ..Default::default()
            }),
        }
    }

    pub fn writable(&self) -> bool {
        self.writable
    }
    pub fn storage_key(account: AccountId) -> String {
        format!("notices-{}.json", key(account))
    }
    pub fn encode(&self) -> String {
        serde_json::to_string(&self.index)
            .expect("bounded index contains only strings, booleans and integers")
    }

    fn owns(&self, entry: &Entry) -> bool {
        entry.stamp.account == self.account
            && entry.stamp.active.strong_count() != 0
            && entry.id == entry.original
    }

    /// Migrate once when a real timeline is present, not on an empty or
    /// failed /status response. Old collection items keep their individual IDs.
    pub fn apply(&mut self, feed: &mut Feed, now_ms: i64) {
        if feed.stamp.account != self.account || feed.stamp.active.strong_count() == 0 {
            return;
        }
        let migrate = !self.index.migrated
            && feed
                .entries
                .iter()
                .any(|e| self.owns(e) && e.source == Source::Timeline);
        let read_titles = feed
            .entries
            .iter()
            .filter(|e| {
                migrate
                    && self.owns(e)
                    && e.source == Source::Collection
                    && self.index.read.contains(&e.id)
            })
            .map(|e| normalize(&e.title))
            .collect::<HashSet<_>>();
        for entry in &mut feed.entries {
            if !self.owns(entry) {
                continue;
            }
            if migrate
                && entry.source == Source::Timeline
                && (read_titles.contains(&normalize(&entry.title))
                    || entry
                        .published_ms
                        .is_some_and(|t| now_ms.saturating_sub(t) > WEEK))
            {
                remember(&mut self.index.read, &entry.id, MARKS);
            }
            entry.read |= self.index.read.contains(&entry.id);
        }
        self.index.migrated |= migrate;
    }

    pub fn unseen(&self, feed: &Feed) -> bool {
        feed.entries
            .iter()
            .any(|e| self.owns(e) && !e.read && !self.index.seen.contains(&e.id))
    }
    pub fn see_entry(&mut self, entry: &Entry) {
        if self.owns(entry) {
            remember(&mut self.index.seen, &entry.id, MARKS)
        }
    }
    pub fn see(&mut self, feed: &Feed) {
        for entry in &feed.entries {
            if !entry.read {
                self.see_entry(entry)
            }
        }
    }
    pub fn read(&mut self, entry: &mut Entry) {
        if self.owns(entry) {
            entry.read = true;
            remember(&mut self.index.read, &entry.id, MARKS);
        }
    }
    pub fn acknowledge(&mut self, entry: &Entry) {
        if self.owns(entry) && entry.promo.is_some() {
            remember(&mut self.index.acknowledged, &entry.id, PROMOS);
            self.see_entry(entry);
        }
    }
    pub fn snooze(&mut self, entry: &Entry, now_ms: i64) {
        if self.owns(entry) && entry.promo.is_some() {
            stamp(&mut self.index.snoozed, &entry.id, day(now_ms));
            self.see_entry(entry);
        }
    }
    pub fn hide_bar(&mut self, now_ms: i64) {
        let today = day(now_ms);
        if valid_day(today) {
            self.index.bar = Some(today)
        }
    }
    pub fn bar_visible(&self, now_ms: i64) -> bool {
        self.index.bar != Some(day(now_ms))
    }

    pub fn active_promos<'a>(&self, feed: &'a Feed, now_ms: i64) -> Vec<&'a Entry> {
        feed.entries
            .iter()
            .filter(|entry| {
                self.owns(entry)
                    && entry.promo.is_some_and(|p| p.active(now_ms))
                    && !self.index.acknowledged.contains(&entry.id)
                    && marked(&self.index.snoozed, &entry.id) != Some(day(now_ms))
            })
            .collect()
    }
    pub fn visible<'a>(&self, feed: &'a Feed, now_ms: i64) -> Option<&'a Entry> {
        self.active_promos(feed, now_ms)
            .into_iter()
            .find(|entry| entry.promo.is_some_and(|p| p.kind == PromoKind::Recharge))
    }

    pub fn remind(&mut self, feed: &Feed, now_ms: i64, foreground: bool) -> Option<Reminder> {
        let today = day(now_ms);
        if !valid_day(today) {
            return None;
        }
        for entry in self.active_promos(feed, now_ms) {
            if !entry.promo.is_some_and(|p| p.kind == PromoKind::Recharge) {
                continue;
            }
            let previous = marked(&self.index.reminded, &entry.id);
            if previous.is_some_and(|d| d >= today) {
                continue;
            }
            let arrival = previous.is_none() && !entry.read;
            stamp(&mut self.index.reminded, &entry.id, today);
            let key = event(vec![entry.id.clone()]);
            let event_key = if arrival {
                format!("promo:{key}")
            } else {
                let date = super::promo::calendar(now_ms)?;
                format!(
                    "promo-daily:{key}:{:04}{:02}{:02}",
                    date.year(),
                    date.month() as u8,
                    date.day()
                )
            };
            return Some(Reminder {
                id: entry.id.clone(),
                event_key,
                kind: if arrival {
                    ReminderKind::Arrival
                } else {
                    ReminderKind::Daily
                },
                notify: arrival || !foreground,
            });
        }
        if foreground {
            return None;
        }
        let fresh = feed
            .entries
            .iter()
            .filter(|e| {
                self.owns(e)
                    && !e.read
                    && !self.index.seen.contains(&e.id)
                    && !self.index.notified.contains(&e.id)
                    && e.promo
                        .is_none_or(|p| p.kind == PromoKind::Invite && p.active(now_ms))
            })
            .map(|e| e.id.as_str())
            .collect::<Vec<_>>();
        let id = (*fresh.first()?).to_owned();
        for key in &fresh {
            remember(&mut self.index.notified, key, MARKS)
        }
        Some(Reminder {
            id,
            event_key: event(fresh.iter().map(|id| format!("entry:{id}")).collect()),
            kind: ReminderKind::News,
            notify: true,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_indexes_fit_the_workspace_slot_and_do_not_accept_text_or_duplicate_markers() {
        let owner = AccountId::new(Realm::Xingmang, 71).unwrap();
        let mut state = ReadState::restore(owner, None);
        for n in 0..300 {
            let id = format!("newapi-{n:064x}");
            remember(&mut state.index.read, &id, MARKS);
            remember(&mut state.index.seen, &id, MARKS);
            remember(&mut state.index.notified, &id, MARKS);
            remember(&mut state.index.acknowledged, &id, PROMOS);
            stamp(&mut state.index.snoozed, &id, MAX_DAY);
            stamp(&mut state.index.reminded, &id, MAX_DAY);
        }
        let saved = state.encode();
        assert!(saved.len() <= LIMIT);
        let restored = ReadState::restore(owner, Some(&saved));
        assert!(restored.writable());
        assert_eq!(restored.index.read.len(), MARKS);
        assert_eq!(restored.index.acknowledged.len(), PROMOS);
        assert_eq!(restored.index.reminded.len(), PROMOS);
        for corrupt in [
            "{".into(),
            " ".repeat(LIMIT + 1),
            saved.replace(&restored.index.read[0], "https://never.example.test"),
            saved.replace(&restored.index.read[0], &restored.index.read[1]),
        ] {
            assert!(!ReadState::restore(owner, Some(&corrupt)).writable());
        }
    }
}
