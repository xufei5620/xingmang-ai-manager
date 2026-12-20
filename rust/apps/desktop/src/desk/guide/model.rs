//! The catalog, searches, chapter order and saved progress share a single topic id.
//! Only the completed step counts leave the window. Queries and notes stay local.
use std::{collections::BTreeMap, ops::Range};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Category {
    All,
    Start,
    Tools,
    Account,
    Trouble,
}

impl Category {
    pub(super) const ALL: [Self; 5] = [
        Self::All,
        Self::Start,
        Self::Tools,
        Self::Account,
        Self::Trouble,
    ];

    pub(super) fn label(self) -> &'static str {
        match self {
            Self::All => "全部",
            Self::Start => "入门",
            Self::Tools => "工具",
            Self::Account => "账号与费用",
            Self::Trouble => "出问题时",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Destination {
    Home,
    Account,
    Keys,
    Usage,
    Inspect,
    Create,
    Chat,
    Canvas,
    Records,
    Extensions,
    Remote,
    Support,
    Backups,
    Version,
    Privacy,
}

pub(super) struct Step {
    pub title: &'static str,
    pub detail: &'static str,
    pub destination: Destination,
    pub example: Option<&'static str>,
    pub extra: &'static [(&'static str, &'static str)],
}

impl Step {
    pub(super) fn new(title: &'static str, detail: &'static str, destination: Destination) -> Self {
        Self {
            title,
            detail,
            destination,
            example: None,
            extra: &[],
        }
    }

    pub(super) fn example(mut self, text: &'static str) -> Self {
        self.example = Some(text);
        self
    }

    pub(super) fn extra(mut self, notes: &'static [(&'static str, &'static str)]) -> Self {
        self.extra = notes;
        self
    }

    pub(super) fn text(&self) -> impl Iterator<Item = &'static str> + '_ {
        [self.title, self.detail]
            .into_iter()
            .chain(self.example)
            .chain(
                self.extra
                    .iter()
                    .flat_map(|&(title, detail)| [title, detail]),
            )
    }
}

pub(super) struct Topic {
    pub id: &'static str,
    pub title: &'static str,
    pub lead: &'static str,
    pub category: Category,
    pub minutes: usize,
    pub keywords: &'static str,
    pub steps: Vec<Step>,
    pub reminders: &'static [&'static str],
}

impl Topic {
    pub(super) fn search_text(&self) -> String {
        [self.title, self.lead, self.keywords]
            .into_iter()
            .chain(self.reminders.iter().copied())
            .chain(self.steps.iter().flat_map(Step::text))
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase()
    }

    pub(super) fn first_hit(&self, words: &[String]) -> Option<usize> {
        if words.is_empty() || contains_word(self.title, words) || contains_word(self.lead, words) {
            return None;
        }
        self.steps
            .iter()
            .position(|s| s.text().any(|t| contains_word(t, words)))
    }
}

pub(super) fn search_words(query: &str) -> Vec<String> {
    query
        .chars()
        .take(200)
        .collect::<String>()
        .to_lowercase()
        .split_whitespace()
        .map(str::to_owned)
        .collect()
}

pub(super) fn contains_word(text: &str, words: &[String]) -> bool {
    !words.is_empty() && {
        let lower = text.to_lowercase();
        words.iter().any(|w| lower.contains(w))
    }
}

// GPUI styles byte ranges. Translate the case-folded positions back to original
// UTF-8 boundaries, even when lowering one character produces multiple scalars.
pub(super) fn hits(text: &str, words: &[String]) -> Vec<Range<usize>> {
    if words.is_empty() {
        return vec![];
    }
    let mut lower = String::new();
    let mut offsets = Vec::new();
    for (start, original) in text.char_indices() {
        lower.extend(original.to_lowercase());
        offsets.resize(lower.len(), start..start + original.len_utf8());
    }
    let mut found = words
        .iter()
        .filter(|word| !word.is_empty())
        .flat_map(|word| {
            lower
                .match_indices(word)
                .map(|(i, matched)| offsets[i].start..offsets[i + matched.len() - 1].end)
        })
        .collect::<Vec<_>>();
    found.sort_unstable_by_key(|r| r.start);
    let mut merged: Vec<Range<usize>> = Vec::new();
    for range in found {
        if let Some(last) = merged.last_mut()
            && last.end >= range.start
        {
            last.end = last.end.max(range.end);
        } else {
            merged.push(range);
        }
    }
    merged
}

pub(super) struct Directory {
    pub topics: Vec<Topic>,
    index: Vec<String>,
    pub category: Category,
    pub words: Vec<String>,
    pub visible: Vec<usize>,
    pub counts: [usize; Category::ALL.len()],
}

impl Directory {
    pub(super) fn new(topics: Vec<Topic>) -> Self {
        let index = topics.iter().map(Topic::search_text).collect();
        let mut list = Self {
            topics,
            index,
            category: Category::All,
            words: Vec::new(),
            visible: Vec::new(),
            counts: [0; Category::ALL.len()],
        };
        list.filter(Category::All, "");
        list
    }

    pub(super) fn filter(&mut self, category: Category, query: &str) {
        self.category = category;
        self.words = search_words(query);
        self.visible.clear();
        self.counts.fill(0);
        for (i, text) in self.index.iter().enumerate() {
            if self.words.iter().all(|word| text.contains(word)) {
                let group = self.topics[i].category;
                self.counts[Category::All as usize] += 1;
                self.counts[group as usize] += 1;
                if category == Category::All || group == category {
                    self.visible.push(i);
                }
            }
        }
    }

    pub(super) fn neighbors(&self, index: usize) -> (Option<usize>, Option<usize>) {
        let Some(i) = self.visible.iter().position(|&n| n == index) else {
            return (None, None);
        };
        (
            i.checked_sub(1).map(|j| self.visible[j]),
            self.visible.get(i + 1).copied(),
        )
    }
}

#[derive(Default)]
pub(super) struct Progress(BTreeMap<&'static str, usize>);

impl Progress {
    pub(super) fn restore(&mut self, bytes: &[u8], topics: &[Topic]) -> bool {
        if bytes.len() > 4000 {
            return false;
        }
        let Ok(serde_json::Value::Object(stored)) = serde_json::from_slice(bytes) else {
            return false;
        };
        for topic in topics {
            if let Some(done) = stored.get(topic.id).and_then(serde_json::Value::as_u64) {
                self.advance(topic, done.min(topic.steps.len() as u64) as usize);
            }
        }
        true
    }

    pub(super) fn encode(&self) -> Vec<u8> {
        serde_json::to_vec(&self.0)
            .expect("tutorial progress contains only string ids and integers")
    }

    pub(super) fn advance(&mut self, topic: &Topic, done: usize) -> bool {
        let done = done.min(topic.steps.len());
        if done <= self.completed(topic) {
            return false;
        }
        self.0.insert(topic.id, done);
        true
    }

    pub(super) fn completed(&self, topic: &Topic) -> usize {
        self.0.get(topic.id).copied().unwrap_or_default()
    }

    pub(super) fn card(&self, topic: &Topic) -> Card {
        let done = self.completed(topic);
        let total = topic.steps.len();
        if done >= total {
            Card {
                text: "已全部完成".to_owned(),
                action: "再看一遍",
                resume: 0,
            }
        } else if done > 0 {
            Card {
                text: format!("已完成 {done} / {total} 步"),
                action: "继续",
                resume: done,
            }
        } else {
            Card {
                text: format!("{total} 步，约 {} 分钟", topic.minutes),
                action: "开始",
                resume: 0,
            }
        }
    }
}

pub(super) struct Card {
    pub text: String,
    pub action: &'static str,
    pub resume: usize,
}

#[derive(Clone, Copy)]
pub(super) struct Position {
    pub top: f32,
    pub extent: f32,
    pub height: f32,
}

#[derive(Debug, PartialEq)]
pub(super) enum Movement {
    Seek(f32),
    Read {
        step: usize,
        completed: Option<usize>,
    },
}

// A search result or a restored bookmark can jump all the way to the last
// screen. That must never mark the article complete. Only count forward
// scrolling when the viewport and content have stayed the same size.
impl Position {
    pub(super) fn movement(
        self,
        previous: Option<Self>,
        requested: Option<usize>,
        tops: &[f32],
    ) -> Option<Movement> {
        if self.height <= 0. || tops.is_empty() {
            return None;
        }
        if let Some(step) = requested {
            let top = (self.top + tops.get(step)? - 56.).clamp(0., self.extent);
            return Some(Movement::Seek(top));
        }
        let previous = previous?;
        if self.extent != previous.extent
            || self.height != previous.height
            || self.top == previous.top
        {
            return None;
        }
        let end = self.top + 2. >= self.extent;
        let limit = if end { self.height - 1. } else { 60. };
        let step = tops.iter().rposition(|&y| y <= limit).unwrap_or_default();
        let completed = (self.top > previous.top).then_some(if end { tops.len() } else { step });
        Some(Movement::Read { step, completed })
    }
}
