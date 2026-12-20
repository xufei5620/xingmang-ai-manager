use super::*;
use serde::de::{DeserializeOwned, IgnoredAny, SeqAccess, Visitor};
use std::marker::PhantomData;

pub(super) const IMAGE_NOTE: &str = "[图片未随记录迁移]";
pub(super) const VIDEO_NOTE: &str = "[视频未随记录迁移]";

pub(super) fn decode<T: DeserializeOwned>(bytes: &[u8]) -> Result<T> {
    if bytes.len() > MAX_TRANSFER_BYTES {
        return Err(ChatError::TooLarge);
    }
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    serde_json::from_slice(bytes).map_err(|_| ChatError::InvalidHistory)
}

/// Enforce limits as arrays are decoded. A small JSON array element can
/// expand to a much larger in-memory structure.
pub(super) fn array<'de, const N: usize, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Vec<T>, D::Error> {
    struct Limited<T, const N: usize>(PhantomData<T>);
    impl<'de, T: Deserialize<'de>, const N: usize> Visitor<'de> for Limited<T, N> {
        type Value = Vec<T>;

        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("a bounded list")
        }

        fn visit_seq<A: SeqAccess<'de>>(
            self,
            mut seq: A,
        ) -> std::result::Result<Self::Value, A::Error> {
            let mut items = Vec::new();
            while let Some(item) = seq.next_element()? {
                if items.len() >= N {
                    return Err(serde::de::Error::custom("too many entries"));
                }
                items.push(item);
            }
            Ok(items)
        }
    }
    d.deserialize_seq(Limited::<T, N>(PhantomData))
}

// A complete native message occupies more than 64 bytes even without text.
// This guard cannot exclude a history small enough for the native save path.
const MAX_MESSAGES: usize = MAX_SNAPSHOT_BYTES / 64;

pub(super) fn check_id(value: &str) -> Result<()> {
    if value.is_empty() || units(value) > 160 {
        return Err(ChatError::InvalidHistory);
    }
    Ok(())
}

fn digest(id: &str) -> [u8; 32] {
    crate::source_digest(id.as_bytes())
}

pub(super) fn sanitized(s: String) -> String {
    match privacy::redact(&s) {
        std::borrow::Cow::Borrowed(_) => s,
        std::borrow::Cow::Owned(s) => s,
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OldParameters {
    temperature: Option<f64>,
    top_p: Option<f64>,
    max_tokens: Option<u32>,
    frequency_penalty: Option<f64>,
    presence_penalty: Option<f64>,
    seed: Option<i32>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Settings {
    mode: Option<String>,
    group: Option<String>,
    model: Option<String>,
    system_prompt: Option<String>,
    parameters: Option<OldParameters>,
}

impl Settings {
    fn apply(self, item: &mut Conversation) {
        let group = self.group.unwrap_or_default();
        let group = match group.as_str() {
            "Claude-MAX订阅" => "Claude-MAX",
            "GPT-中转/订阅" => "GPT",
            "Grok-中转/订阅" => "Grok",
            "Gemini-中转/订阅" => "Gemini",
            "图片模型-中转/订阅" => "图片模型",
            "视频模型-中转/订阅" => "视频模型",
            other => other,
        };
        let model = self.model.unwrap_or_default();
        // Never turn a non-text request into a routable text model. A missing
        // or unusable legacy selection must be chosen again by the user.
        if self.mode.as_deref().is_none_or(|m| m == "text") && replies::valid_model(group, &model) {
            item.group = group.to_owned();
            item.model = model;
        }
        item.system_prompt = sanitized(self.system_prompt.unwrap_or_default());
        if let Some(p) = self.parameters {
            item.parameters = Parameters {
                temperature: p.temperature,
                top_p: p.top_p,
                max_tokens: p.max_tokens,
                frequency_penalty: p.frequency_penalty,
                presence_penalty: p.presence_penalty,
                seed: p.seed,
            };
        }
    }
}

#[derive(Deserialize)]
struct File {
    name: String,
    text: String,
    #[serde(default)]
    truncated: bool,
}

fn files(entries: Vec<File>) -> Vec<TextFile> {
    entries
        .into_iter()
        .map(|file| TextFile {
            name: sanitized(file.name),
            text: sanitized(file.text),
            truncated: file.truncated,
        })
        .collect()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Asset {
    asset_id: String,
}

fn assets(values: Vec<Asset>) -> Result<Vec<String>> {
    let mut ids = Vec::new();
    for asset in values {
        if !ids.contains(&asset.asset_id) {
            ids.push(asset.asset_id);
        }
    }
    if !replies::valid_images(&ids) {
        return Err(ChatError::InvalidHistory);
    }
    Ok(ids)
}

#[derive(Deserialize)]
struct Video {
    clip: Option<IgnoredAny>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Message {
    #[serde(default)]
    id: String,
    role: String,
    status: Option<String>,
    content: Option<String>,
    reasoning: Option<String>,
    created_at: Option<i64>,
    #[serde(default, deserialize_with = "array::<MAX_FILES, _, _>")]
    files: Vec<File>,
    #[serde(default, deserialize_with = "array::<MAX_IMAGES, _, _>")]
    assets: Vec<Asset>,
    #[serde(default, deserialize_with = "array::<MAX_IMAGES, _, _>")]
    images: Vec<Asset>,
    video: Option<Video>,
}

fn add_note(text: &mut String, note: &str) {
    if !text.is_empty() {
        text.push_str("\n\n");
    }
    text.push_str(note);
}

impl Message {
    fn convert(self, id: u64, portable: bool) -> Result<ChatMessage> {
        check_id(&self.id)?;
        let role = match self.role.as_str() {
            "user" => Role::User,
            "assistant" => Role::Assistant,
            _ => return Err(ChatError::InvalidHistory),
        };
        let mut text = sanitized(self.content.unwrap_or_default());
        let mut images = assets(if self.assets.is_empty() {
            self.images
        } else {
            self.assets
        })?;
        if portable && !images.is_empty() {
            images.clear();
            add_note(&mut text, IMAGE_NOTE);
        }
        if self.video.is_some_and(|video| video.clip.is_some()) {
            add_note(&mut text, VIDEO_NOTE);
        }
        let status = match (role, self.status.as_deref()) {
            (Role::User, _) | (_, Some("complete")) => Status::Complete,
            (_, Some("error")) => Status::Error,
            _ => Status::Canceled,
        };
        Ok(ChatMessageData {
            id,
            source: Some(digest(&self.id)),
            role,
            text,
            files: files(self.files),
            images,
            reasoning: sanitized(self.reasoning.unwrap_or_default()),
            status,
            created_at: self.created_at.unwrap_or_default(),
        }
        .into())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Original {
    pub id: String,
    title: Option<String>,
    created_at: Option<i64>,
    updated_at: Option<i64>,
    draft: Option<String>,
    #[serde(default, deserialize_with = "array::<MAX_FILES, _, _>")]
    draft_files: Vec<File>,
    // Some older builds wrote multiple references to the same draft image.
    #[serde(default, deserialize_with = "array::<16, _, _>")]
    draft_images: Vec<Asset>,
    settings: Option<Settings>,
    #[serde(default)]
    length_notice_dismissed: bool,
    #[serde(default)]
    pinned: bool,
    #[serde(default)]
    renamed: bool,
    #[serde(deserialize_with = "array::<MAX_MESSAGES, _, _>")]
    messages: Vec<Message>,
}

impl Original {
    /// Assign temporary unique IDs so that the existing native validator can
    /// run before any import modifies the receiver's allocation sequence.
    pub(super) fn convert(self, portable: bool) -> Result<Conversation> {
        check_id(&self.id)?;
        let mut chat = Conversation::blank(1, self.created_at.unwrap_or_default());
        let title = title_of(self.title.as_deref().unwrap_or_default(), 40);
        if !title.is_empty() {
            chat.title = title;
        }
        chat.source = Some(digest(&self.id));
        chat.updated_at = self.updated_at.unwrap_or_default();
        chat.draft = sanitized(self.draft.unwrap_or_default());
        chat.draft_files = files(self.draft_files);
        let draft_images = assets(self.draft_images)?;
        if !portable {
            chat.draft_images = draft_images;
        }
        self.settings.unwrap_or_default().apply(&mut chat);
        chat.length_notice_dismissed = self.length_notice_dismissed;
        chat.pinned = self.pinned;
        chat.renamed = self.renamed;
        let mut seen = BTreeSet::new();
        for (i, message) in self.messages.into_iter().enumerate() {
            let converted = message.convert(i as u64 + 2, portable)?;
            if !seen.insert(converted.source) {
                return Err(ChatError::InvalidHistory);
            }
            chat.messages.push(converted);
        }
        history::validate(&chat, &mut BTreeSet::new())?;
        Ok(chat)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Legacy {
    version: u8,
    user_id: String,
    data: LegacyData,
}

#[derive(Deserialize)]
struct LegacyData {
    group: Option<String>,
    model: Option<String>,
    #[serde(deserialize_with = "array::<MAX_MESSAGES, _, _>")]
    messages: Vec<Message>,
}

pub(super) fn v1(bytes: &[u8], user: &str, now_ms: i64) -> Result<Option<Conversation>> {
    let source: Legacy = decode(bytes)?;
    if source.version != 1 {
        return Err(ChatError::InvalidHistory);
    }
    if source.user_id != user {
        return Err(ChatError::WrongOwner);
    }
    let mut prompts = Vec::new();
    let mut messages = Vec::new();
    for message in source.data.messages {
        if message.role == "system" {
            prompts.push(message.content.unwrap_or_default());
        } else {
            messages.push(message);
        }
    }
    let system_prompt = prompts.join("\n\n");
    if messages.is_empty() && system_prompt.is_empty() {
        return Ok(None);
    }
    Original {
        id: format!("v1:{user}"),
        title: Some("之前的聊天".into()),
        created_at: Some(now_ms),
        updated_at: Some(now_ms),
        draft: None,
        draft_files: Vec::new(),
        draft_images: Vec::new(),
        settings: Some(Settings {
            group: source.data.group,
            model: source.data.model,
            system_prompt: Some(system_prompt),
            ..Settings::default()
        }),
        length_notice_dismissed: false,
        pinned: false,
        renamed: false,
        messages,
    }
    .convert(false)
    .map(Some)
}
