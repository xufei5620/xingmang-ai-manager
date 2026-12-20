use super::*;
use original::{Original, array, check_id, decode};
use serde_json::value::RawValue;

/// Account-qualified local inputs. None means absent, while a read failure
/// must stop the host before calling this method. No fallback may replace a
/// corrupt or inaccessible higher-priority record.
#[derive(Default, Clone, Copy)]
pub struct HistorySources<'a> {
    pub snapshot: Option<&'a [u8]>,
    pub index: Option<&'a [u8]>,
    /// Original v3 file keys, without "c-" or ".json". Never file paths.
    pub files: &'a [(&'a str, &'a [u8])],
    pub migrated: bool,
    pub workspace_v2: Option<&'a [u8]>,
    pub solov_v2: Option<&'a [u8]>,
    pub sub2api_v2: Option<&'a [u8]>,
    pub legacy_v1: Option<&'a [u8]>,
}

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum HistorySource {
    Snapshot,
    Indexed,
    WorkspaceV2,
    AliasesV2,
    LegacyV1,
    Empty,
}

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum UnreadableReason {
    Missing,
    Malformed,
    WrongOwner,
    WrongVersion,
    WrongConversation,
}

pub struct UnreadableConversation {
    pub key: String,
    pub reason: UnreadableReason,
}

pub struct LoadedHistory {
    pub workspace: Workspace,
    pub source: HistorySource,
    pub unreadable: Vec<UnreadableConversation>,
}

impl LoadedHistory {
    /// Present but damaged files must remain recoverable. Absent entries only
    /// need to leave the index. Never remove an original before a durable save.
    pub fn set_aside(&self) -> impl Iterator<Item = &str> {
        self.unreadable
            .iter()
            .filter(|issue| issue.reason != UnreadableReason::Missing)
            .map(|issue| issue.key.as_str())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", bound(deserialize = "T: Deserialize<'de>"))]
struct Envelope<T> {
    version: u8,
    owner: String,
    active_id: Option<String>,
    draft_conversation: Option<Original>,
    #[serde(deserialize_with = "array::<MAX_CONVERSATIONS, _, _>")]
    conversations: Vec<T>,
    phrases: Option<Box<RawValue>>,
}

#[derive(Deserialize)]
struct Entry {
    id: String,
    key: String,
}

#[derive(Deserialize)]
struct Segment {
    version: u8,
    owner: String,
    conversation: Original,
}

struct Parsed {
    active: Option<[u8; 32]>,
    blank: Option<Conversation>,
    rows: Vec<Conversation>,
    phrases: Vec<String>,
}

impl Parsed {
    fn newest(&self) -> i64 {
        self.blank
            .iter()
            .chain(&self.rows)
            .map(|c| c.updated_at)
            .max()
            .unwrap_or(0)
    }

    fn install(self, work: &mut Workspace) -> Result<()> {
        if let Some(blank) = self.blank {
            work.state.blank = blank;
        }
        for mut row in self.rows {
            work.require_room()?;
            merge::assign(work, &mut row)?;
            if work.state.active_id.is_none() && row.source == self.active {
                work.state.active_id = Some(row.id);
            }
            work.state.conversations.push(row);
        }
        work.state.phrases = Arc::new(self.phrases);
        Ok(())
    }
}

// Only invalid phrases are ignored. Deserialize one entry at a time, so even
// a damaged list of many empty values cannot create an unbounded Vec<Value>.
fn phrases(raw: &RawValue) -> Vec<String> {
    use serde::de::{SeqAccess, Visitor};
    struct Reader;
    impl<'de> Visitor<'de> for Reader {
        type Value = Vec<String>;
        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("phrase list")
        }
        fn visit_seq<A: SeqAccess<'de>>(
            self,
            mut seq: A,
        ) -> std::result::Result<Self::Value, A::Error> {
            let mut out = Vec::new();
            while let Some(value) = seq.next_element::<&RawValue>()? {
                if out.len() < MAX_PHRASES
                    && value.get().starts_with('"')
                    && let Ok(text) = serde_json::from_str::<String>(value.get())
                    && !text.trim().is_empty()
                    && units(&text) <= MAX_PHRASE_LENGTH
                {
                    let phrase = original::sanitized(text);
                    if !out.contains(&phrase) {
                        out.push(phrase);
                    }
                }
            }
            Ok(out)
        }
    }
    serde::Deserializer::deserialize_seq(&mut serde_json::Deserializer::from_str(raw.get()), Reader)
        .unwrap_or_default()
}

impl<T> Envelope<T> {
    fn parse(self, owner: &str, version: u8, id: impl Fn(&T) -> &str) -> Result<(Parsed, Vec<T>)> {
        if self.owner != owner {
            return Err(ChatError::WrongOwner);
        }
        if self.version != version {
            return Err(ChatError::InvalidHistory);
        }
        let mut ids = BTreeSet::new();
        for entry in &self.conversations {
            let key = id(entry);
            check_id(key)?;
            if !ids.insert(key) {
                return Err(ChatError::InvalidHistory);
            }
        }
        if self
            .draft_conversation
            .as_ref()
            .is_some_and(|c| ids.contains(c.id.as_str()))
        {
            return Err(ChatError::InvalidHistory);
        }
        let blank = self
            .draft_conversation
            .map(|c| c.convert(false))
            .transpose()?;
        if blank
            .as_ref()
            .is_some_and(|c| !c.messages.is_empty() || c.pinned || c.renamed)
        {
            return Err(ChatError::InvalidHistory);
        }
        let active = self
            .active_id
            .filter(|id| ids.contains(id.as_str()))
            .map(|id| crate::source_digest(id.as_bytes()));
        Ok((
            Parsed {
                active,
                blank,
                rows: Vec::new(),
                phrases: self.phrases.as_deref().map(phrases).unwrap_or_default(),
            },
            self.conversations,
        ))
    }
}

fn v2(owner: &str, bytes: &[u8]) -> Result<Parsed> {
    let envelope: Envelope<Original> = decode(bytes)?;
    let (mut parsed, rows) = envelope.parse(owner, 2, |c| &c.id)?;
    for row in rows {
        parsed.rows.push(row.convert(false)?);
    }
    Ok(parsed)
}

fn valid_key(key: &str) -> bool {
    (1..=64).contains(&key.len())
        && key
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

fn segment(
    owner: &str,
    id: &str,
    bytes: Option<&&[u8]>,
) -> std::result::Result<Conversation, UnreadableReason> {
    use UnreadableReason::*;
    let file: Segment = decode(bytes.ok_or(Missing)?).map_err(|_| Malformed)?;
    if file.version != 3 {
        return Err(WrongVersion);
    }
    if file.owner != owner {
        return Err(WrongOwner);
    }
    if file.conversation.id != id {
        return Err(WrongConversation);
    }
    file.conversation.convert(false).map_err(|_| Malformed)
}

fn indexed(
    owner: &str,
    index: &[u8],
    files: &[(&str, &[u8])],
    problems: &mut Vec<UnreadableConversation>,
) -> Result<Parsed> {
    let envelope: Envelope<Entry> = decode(index)?;
    let (mut parsed, entries) = envelope.parse(owner, 3, |e| &e.id)?;
    if files.len() > 1024 {
        return Err(ChatError::Capacity);
    }
    let mut table = BTreeMap::new();
    let mut total = index.len();
    for &(key, bytes) in files {
        if !valid_key(key) || table.insert(key, bytes).is_some() {
            return Err(ChatError::InvalidHistory);
        }
        if bytes.len() > MAX_TRANSFER_BYTES || bytes.len() > MAX_HISTORY_TOTAL_BYTES - total {
            return Err(ChatError::TooLarge);
        }
        total += bytes.len();
    }
    let mut keys = BTreeSet::new();
    for entry in entries {
        if !valid_key(&entry.key) || !keys.insert(entry.key.clone()) {
            return Err(ChatError::InvalidHistory);
        }
        match segment(owner, &entry.id, table.get(entry.key.as_str())) {
            Ok(conversation) => parsed.rows.push(conversation),
            Err(reason) => problems.push(UnreadableConversation {
                key: entry.key,
                reason,
            }),
        }
    }
    Ok(parsed)
}

fn canonical_user(owner: &str) -> Option<&str> {
    let user = owner.strip_prefix("xm-account:")?;
    if !user.starts_with('0')
        && user.bytes().all(|c| c.is_ascii_digit())
        && (1..ID_LIMIT).contains(&user.parse::<u64>().ok()?)
    {
        Some(user)
    } else {
        None
    }
}

fn fingerprint(item: &Conversation) -> Result<[u8; 32]> {
    let bytes = serde_json::to_vec(item).map_err(|_| ChatError::InvalidHistory)?;
    Ok(crate::source_digest(&bytes))
}

fn aliases(mut primary: Parsed, mut secondary: Parsed) -> Result<Parsed> {
    if secondary.newest() > primary.newest() {
        std::mem::swap(&mut primary, &mut secondary);
    }
    let mut seen = BTreeSet::new();
    for row in primary.rows.iter().chain(&primary.blank) {
        seen.insert(fingerprint(row)?);
    }
    let drafts = secondary
        .blank
        .into_iter()
        .filter(|c| c.has_draft() || !c.system_prompt.is_empty());
    for row in secondary.rows.into_iter().chain(drafts) {
        if seen.insert(fingerprint(&row)?) {
            primary.rows.push(row);
        }
    }
    for phrase in secondary.phrases {
        if !primary.phrases.contains(&phrase) {
            if primary.phrases.len() == MAX_PHRASES {
                return Err(ChatError::PhraseCapacity);
            }
            primary.phrases.push(phrase);
        }
    }
    Ok(primary)
}

impl Workspace {
    /// Load one authenticated account only. Existing native or indexed history,
    /// even if empty or corrupt, always prevents fallback to a stale copy.
    pub fn load_history(
        owner: &str,
        sources: HistorySources<'_>,
        now_ms: i64,
    ) -> Result<LoadedHistory> {
        use HistorySource::*;
        let mut workspace = Self::new(owner, now_ms)?;
        let mut unreadable = Vec::new();
        let source = if let Some(bytes) = sources.snapshot {
            workspace = Self::restore(owner, bytes)?;
            Snapshot
        } else if let Some(index) = sources.index {
            indexed(owner, index, sources.files, &mut unreadable)?.install(&mut workspace)?;
            Indexed
        } else if sources.migrated {
            Empty
        } else if let Some(bytes) = sources.workspace_v2 {
            v2(owner, bytes)?.install(&mut workspace)?;
            WorkspaceV2
        } else if let Some(user) = canonical_user(owner) {
            let a = sources
                .solov_v2
                .map(|b| v2(&format!("solov:{user}"), b))
                .transpose()?;
            let b = sources
                .sub2api_v2
                .map(|b| v2(&format!("sub2api:{user}"), b))
                .transpose()?;
            match (a, b) {
                (None, None) => {
                    if let Some(bytes) = sources.legacy_v1
                        && let Some(mut item) = original::v1(bytes, user, now_ms)?
                    {
                        merge::assign(&mut workspace, &mut item)?;
                        workspace.state.active_id = Some(item.id);
                        workspace.state.conversations.push(item);
                        LegacyV1
                    } else {
                        Empty
                    }
                }
                (Some(old), None) | (None, Some(old)) => {
                    old.install(&mut workspace)?;
                    AliasesV2
                }
                (Some(a), Some(b)) => {
                    aliases(a, b)?.install(&mut workspace)?;
                    AliasesV2
                }
            }
        } else {
            Empty
        };
        if !matches!(source, Empty | Snapshot) {
            // A migration is viable only if its result can be saved intact.
            workspace.snapshot()?;
        }
        Ok(LoadedHistory {
            workspace,
            source,
            unreadable,
        })
    }
}
