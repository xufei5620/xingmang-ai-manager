use super::*;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ExtraKind {
    Video,
    Canvas,
}

#[derive(Clone, Copy)]
pub struct CreationItem<'a> {
    pub kind: ExtraKind,
    pub id: &'a str,
    pub title: &'a str,
    pub detail: &'a str,
    pub updated_at: i64,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum CreationFilter {
    #[default]
    All,
    Chat,
    Video,
    Canvas,
}

impl From<ExtraKind> for CreationFilter {
    fn from(kind: ExtraKind) -> Self {
        match kind {
            ExtraKind::Video => Self::Video,
            ExtraKind::Canvas => Self::Canvas,
        }
    }
}

impl CreationFilter {
    pub fn label(self) -> &'static str {
        match self {
            Self::All => "全部",
            Self::Chat => "对话",
            Self::Video => "视频",
            Self::Canvas => "画布",
        }
    }

    pub fn options(available: &[ExtraKind]) -> Vec<Self> {
        let mut options = vec![Self::All, Self::Chat];
        for kind in [ExtraKind::Video, ExtraKind::Canvas] {
            if available.contains(&kind) {
                options.push(kind.into());
            }
        }
        options
    }

    pub fn resolve(self, available: &[ExtraKind]) -> Self {
        if matches!(self, Self::All | Self::Chat)
            || available.iter().any(|&k| Self::from(k) == self)
        {
            self
        } else {
            Self::All
        }
    }

    pub fn for_selection(self, selection: Self) -> Self {
        if selection == self { self } else { Self::All }
    }
}

/// Both instants are local midnights supplied by the host. Subtracting 24h
/// from today's midnight would misclassify dates across DST transitions.
#[derive(Clone, Copy, Debug)]
pub struct LocalDays {
    today: i64,
    yesterday: i64,
}

impl LocalDays {
    pub fn new(today_ms: i64, yesterday_ms: i64) -> Result<Self> {
        if yesterday_ms >= today_ms {
            return Err(ChatError::InvalidInput);
        }
        Ok(Self {
            today: today_ms,
            yesterday: yesterday_ms,
        })
    }

    fn index(self, updated_at: i64) -> usize {
        if updated_at >= self.today {
            0
        } else if updated_at >= self.yesterday {
            1
        } else {
            2
        }
    }
}

pub enum CreationRow<'a> {
    Chat(&'a Conversation),
    Extra(CreationItem<'a>),
}

pub struct CreationSection<'a> {
    pub label: &'static str,
    pub rows: Vec<CreationRow<'a>>,
}

impl Conversation {
    fn matches(&self, query: &str) -> bool {
        if query.is_empty() {
            return true;
        }
        self.searchable
            .get_or_init(|| {
                let mut text = self.title.to_lowercase();
                for message in &self.messages {
                    text.push(' ');
                    text.push_str(&message.text.to_lowercase());
                    for file in &message.files {
                        text.push(' ');
                        text.push_str(&file.name.to_lowercase());
                    }
                }
                text
            })
            .contains(query)
    }
}

impl Workspace {
    /// Keep saved order. Unsent text, attachment content and model settings
    /// aren't part of the title/body/filename search index.
    pub fn search(&self, query: &str) -> Vec<&Conversation> {
        let needle = query.trim().to_lowercase();
        self.conversations()
            .iter()
            .filter(|c| c.matches(&needle))
            .collect()
    }

    pub fn creation_list<'a>(
        &'a self,
        extras: &[CreationItem<'a>],
        available: &[ExtraKind],
        filter: CreationFilter,
        query: &str,
        days: LocalDays,
    ) -> Vec<CreationSection<'a>> {
        let filter = filter.resolve(available);
        let needle = query.trim().to_lowercase();
        let mut groups = Vec::new();
        let mut pinned = Vec::new();
        let mut chats = [Vec::new(), Vec::new(), Vec::new()];
        let mut others = [Vec::new(), Vec::new(), Vec::new()];
        if matches!(filter, CreationFilter::All | CreationFilter::Chat) {
            for chat in self.conversations().iter().filter(|c| c.matches(&needle)) {
                if chat.pinned {
                    pinned.push(CreationRow::Chat(chat));
                } else {
                    chats[days.index(chat.updated_at)].push(chat);
                }
            }
        }
        if !pinned.is_empty() {
            groups.push(CreationSection {
                label: "置顶",
                rows: pinned,
            });
        }
        for &item in extras {
            if available.contains(&item.kind)
                && (filter == CreationFilter::All || filter == item.kind.into())
                && (needle.is_empty() || item.title.to_lowercase().contains(&needle))
            {
                others[days.index(item.updated_at)].push(item);
            }
        }
        for ((label, chats), mut extras) in
            ["今天", "昨天", "更早"].into_iter().zip(chats).zip(others)
        {
            extras.sort_by_key(|item| (std::cmp::Reverse(item.updated_at), item.id));
            let mut extras = extras.into_iter().peekable();
            let mut rows = Vec::new();
            // Do not sort the chat rows. Insert newer non-chat items before
            // each chat in its existing position, with the chat winning ties.
            for chat in chats {
                while let Some(item) = extras.next_if(|item| item.updated_at > chat.updated_at) {
                    rows.push(CreationRow::Extra(item));
                }
                rows.push(CreationRow::Chat(chat));
            }
            rows.extend(extras.map(CreationRow::Extra));
            if !rows.is_empty() {
                groups.push(CreationSection { label, rows });
            }
        }
        groups
    }
}
