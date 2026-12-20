use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};
use xingmang_media::{MAX_IMAGE_EDGE, MAX_IMAGE_PIXELS};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    #[default]
    Imported,
    Generated,
    Legacy,
}

/// Only validated images can be added today. Keeping media type separate from
/// origin lets the common index and filters serve further media codecs.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaType {
    Image,
    Video,
    Audio,
}

#[derive(Clone, Default)]
pub struct Metadata {
    pub name: String,
    pub project_id: Option<String>,
    pub source: Source,
    pub prompt: Option<String>,
    pub run_id: Option<String>,
    pub node_id: Option<String>,
    pub after_stop: bool,
}

#[derive(Clone, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Details {
    pub id: String,
    #[serde(default)]
    pub(super) stamp: Option<store::Stamp>,
    pub picture_id: String,
    pub media_type: MediaType,
    pub project_id: Option<String>,
    pub name: String,
    pub mime: String,
    pub width: u32,
    pub height: u32,
    pub bytes: usize,
    pub source: Source,
    pub prompt: Option<String>,
    pub run_id: Option<String>,
    pub node_id: Option<String>,
    pub after_stop: bool,
    pub tags: Vec<String>,
    pub favorite: bool,
    pub created_at: u64,
    pub updated_at: u64,
    pub last_used_at: Option<u64>,
    pub deleted_at: Option<u64>,
}

/// Immutable observation bound to this login. Neither a string ID nor a
/// deserialized Details record authorizes an edit.
#[derive(Clone)]
pub struct Asset {
    pub(super) item: Details,
    pub(super) session: Arc<Mutex<Budget>>,
}

impl std::ops::Deref for Asset {
    type Target = Details;
    fn deref(&self) -> &Details {
        &self.item
    }
}

impl Asset {
    pub fn cover(&self) -> Cover {
        Cover::new("image", &self.id).expect("checked image asset id")
    }
}

pub(super) fn valid_id(value: &str) -> bool {
    value.len() == 43
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

pub(super) fn valid_project(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_digit() || matches!(b, b'a'..=b'f')
            }
        })
}

pub(super) fn asset_id(root: &Path, account: AccountId, bytes: &[u8]) -> String {
    // Match scopedLocalAssetId's domain separation. All project copies in one
    // account share this namespace. Board content hashes remain unchanged.
    let digest = Sha256::new()
        .chain_update(b"xingmang-local-asset-v1\0")
        .chain_update(root.as_os_str().as_encoded_bytes())
        .chain_update([0])
        .chain_update(account.user_id().to_string().as_bytes())
        .chain_update([0])
        .chain_update(bytes)
        .finalize();
    URL_SAFE_NO_PAD.encode(digest)
}

pub(super) fn now(previous: u64) -> Result<u64> {
    let clock = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| UNAVAILABLE)?
        .as_millis() as u64;
    Ok(clock.max(previous.checked_add(1).ok_or(INVALID)?))
}

pub(super) fn short(text: &str, max: usize) -> bool {
    !text.is_empty()
        && text.trim() == text
        && text.encode_utf16().count() <= max
        && !text.chars().any(char::is_control)
}

pub(super) fn name(text: &str) -> Result<String> {
    let value = text.trim();
    if !short(value, 120) || value.contains(['<', '>', ':', '"', '/', '\\', '|', '?', '*']) {
        return Err("素材名称无效，请输入不超过 120 个字符的名称。");
    }
    Ok(value.to_owned())
}

pub(super) fn tags(values: &[String]) -> Result<Vec<String>> {
    let mut seen = HashSet::new();
    if values.len() > 12 {
        return Err("每份素材最多添加 12 个标签。");
    }
    values
        .iter()
        .map(|v| {
            let tag = v.trim();
            if !short(tag, 32) || !seen.insert(tag.to_lowercase()) {
                return Err("标签不可重复，每个标签需要 1 至 32 个字符。");
            }
            Ok(tag.to_owned())
        })
        .collect()
}

impl Metadata {
    pub(super) fn normalize(mut self) -> Result<Self> {
        self.name = if self.name.is_empty() {
            if self.source == Source::Generated {
                "生成图片"
            } else {
                "导入图片"
            }
            .into()
        } else {
            name(&self.name)?
        };
        if self
            .project_id
            .as_deref()
            .is_some_and(|id| !valid_project(id))
            || [self.node_id.as_deref(), self.run_id.as_deref()]
                .into_iter()
                .flatten()
                .any(|s| !short(s, 256))
            || (self.after_stop && self.source != Source::Generated)
        {
            return Err(INVALID);
        }
        if let Some(prompt) = self.prompt.take() {
            let mut remaining = 2000usize;
            let clean: String = prompt
                .trim()
                .chars()
                .take_while(|c| {
                    if let Some(rest) = remaining.checked_sub(c.len_utf16()) {
                        remaining = rest;
                        true
                    } else {
                        false
                    }
                })
                .map(|c| {
                    if c.is_control() && !matches!(c, '\n' | '\r' | '\t') {
                        ' '
                    } else {
                        c
                    }
                })
                .collect();
            if !clean.trim().is_empty() {
                self.prompt = Some(clean.trim().to_owned());
            }
        }
        Ok(self)
    }
}

impl Details {
    pub(super) fn new(id: String, image: &Picture, m: Metadata, time: u64) -> Self {
        let (width, height) = image.size();
        let mut item = Self {
            id,
            stamp: None,
            picture_id: image.id().to_owned(),
            media_type: MediaType::Image,
            project_id: m.project_id,
            name: m.name,
            mime: image.mime().to_owned(),
            width,
            height,
            bytes: image.original().len(),
            source: m.source,
            prompt: m.prompt,
            run_id: m.run_id,
            node_id: m.node_id,
            after_stop: false,
            tags: vec![],
            favorite: false,
            created_at: time,
            updated_at: time,
            last_used_at: None,
            deleted_at: None,
        };
        if m.after_stop {
            item.flag_stop();
        }
        item
    }

    pub(super) fn flag_stop(&mut self) {
        self.after_stop = true;
        if self.tags.len() < 12 && !self.tags.iter().any(|t| t == STOP_TAG) {
            self.tags.push(STOP_TAG.to_owned());
        }
    }

    pub(super) fn valid(&self) -> bool {
        valid_id(&self.id)
            && self.picture_id.len() == 64
            && self
                .picture_id
                .bytes()
                .all(|v| v.is_ascii_digit() || matches!(v, b'a'..=b'f'))
            && self.project_id.as_deref().is_none_or(valid_project)
            && self.media_type == MediaType::Image
            && matches!(
                self.mime.as_str(),
                "image/png" | "image/jpeg" | "image/webp"
            )
            && (1..=MAX_IMAGE_BYTES).contains(&self.bytes)
            && (1..=MAX_IMAGE_EDGE).contains(&self.width)
            && (1..=MAX_IMAGE_EDGE).contains(&self.height)
            && u64::from(self.width) * u64::from(self.height) <= MAX_IMAGE_PIXELS
            && name(&self.name).as_ref() == Ok(&self.name)
            && tags(&self.tags).as_ref() == Ok(&self.tags)
            && [self.node_id.as_deref(), self.run_id.as_deref()]
                .into_iter()
                .flatten()
                .all(|s| short(s, 256))
            && self.prompt.as_deref().is_none_or(|p| {
                !p.is_empty()
                    && p.trim() == p
                    && p.encode_utf16().count() <= 2000
                    && !p
                        .chars()
                        .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
            })
            && self.created_at > 0
            && self.updated_at >= self.created_at
            && [self.last_used_at, self.deleted_at]
                .into_iter()
                .flatten()
                .all(|t| (self.created_at..=self.updated_at).contains(&t))
    }

    pub(super) fn matches_image(&self, p: &Picture) -> bool {
        p.id() == self.picture_id
            && p.mime() == self.mime
            && p.size() == (self.width, self.height)
            && p.original().len() == self.bytes
    }
}
