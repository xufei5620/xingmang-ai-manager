use super::{Picture, Problem, SizePolicy};
use crate::{
    Realm,
    chat_stream::{ChatStream, ERROR_BYTES, Outcome, ResponseHead, StreamError},
    transport::Body,
};
use base64::prelude::{BASE64_STANDARD, Engine as _};
use serde::{
    Deserialize, Deserializer,
    de::{IgnoredAny, SeqAccess, Visitor},
};
use serde_json::{Value, value::RawValue};
use std::{fmt, time::Instant};
use xingmang_media::{MAX_BASE64_BYTES, MAX_IMAGE_BYTES};
use zeroize::Zeroizing;

pub(super) const MAX_RESPONSE: usize = 96 * 1024 * 1024;

pub(super) struct Reply {
    pub status: u16,
    pub body: Body,
    pub relay_id: Option<String>,
}

pub(super) enum Entry {
    Inline(Picture),
    Remote(Zeroizing<String>),
}

impl Reply {
    pub fn entries(&self, realm: Realm, key: &str) -> Result<Vec<Entry>, Problem> {
        if (400..500).contains(&self.status) {
            return Err(rejection(realm, self.status, &self.body));
        }
        if !(200..300).contains(&self.status) || self.body.len() > MAX_RESPONSE {
            return Err(Problem::Unconfirmed);
        }
        #[derive(Deserialize)]
        struct Envelope<'a> {
            #[serde(borrow)]
            data: Option<&'a RawValue>,
            #[serde(borrow)]
            choices: Option<&'a RawValue>,
            error: Option<IgnoredAny>,
        }
        let envelope: Envelope<'_> =
            serde_json::from_slice(&self.body).map_err(|_| Problem::Unconfirmed)?;
        if envelope.error.is_some() {
            return Err(Problem::Unconfirmed);
        }
        let mut entries = Vec::new();
        if let Some(data) = envelope.data {
            #[derive(Deserialize)]
            struct Row {
                b64_json: Option<String>,
                url: Option<String>,
            }
            for raw in rows(data)? {
                let Ok(row) = serde_json::from_str::<Row>(raw.get()) else {
                    continue;
                };
                match (row.b64_json, row.url) {
                    (Some(encoded), _) => entries.push(Entry::Inline(inline(&encoded)?)),
                    (_, Some(url)) if url.starts_with("data:image/") => {
                        entries.push(Entry::Inline(inline(&url)?))
                    }
                    (_, Some(url)) => {
                        // A provider URL is secret. It never leaves this module
                        // family or becomes a request with the relay headers.
                        let secret = key.strip_prefix("sk-").unwrap_or(key);
                        if url.len() > 4096
                            || !url.starts_with("https://")
                            || url.chars().any(|c| c.is_whitespace() || c.is_control())
                            || (!secret.is_empty() && url.contains(secret))
                        {
                            return Err(Problem::InvalidImage);
                        }
                        entries.push(Entry::Remote(Zeroizing::new(url)))
                    }
                    _ => {}
                }
            }
        } else if let Some(choices) = envelope.choices {
            #[derive(Deserialize)]
            struct Choice {
                message: Message,
            }
            #[derive(Deserialize)]
            struct Message {
                content: String,
            }
            for raw in rows(choices)? {
                if let Ok(choice) = serde_json::from_str::<Choice>(raw.get()) {
                    markdown(&choice.message.content, &mut entries)?;
                    if entries.len() == 8 {
                        break;
                    }
                }
            }
        }
        if entries.is_empty() {
            return Err(Problem::Unconfirmed);
        }
        Ok(entries)
    }
}

// Parse only the first eight rows. Skip surplus and unrelated fields in
// place so a 96 MiB JSON array cannot fan out into millions of Value nodes.
fn rows(raw: &RawValue) -> Result<Vec<&RawValue>, Problem> {
    struct First;
    impl<'de> Visitor<'de> for First {
        type Value = Vec<&'de RawValue>;
        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("an array of images")
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            let mut rows = Vec::with_capacity(8);
            while rows.len() < 8 {
                let Some(row) = seq.next_element()? else {
                    return Ok(rows);
                };
                rows.push(row);
            }
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            Ok(rows)
        }
    }
    let mut parser = serde_json::Deserializer::from_str(raw.get());
    parser
        .deserialize_seq(First)
        .map_err(|_| Problem::Unconfirmed)
}

pub(super) fn inline(encoded: &str) -> Result<Picture, Problem> {
    let (mime, data) = if let Some(rest) = encoded.strip_prefix("data:") {
        let (mime, data) = rest.split_once(";base64,").ok_or(Problem::InvalidImage)?;
        if !matches!(mime, "image/png" | "image/jpeg" | "image/webp") {
            return Err(Problem::InvalidImage);
        }
        (Some(mime), data)
    } else {
        (None, encoded)
    };
    if data.is_empty() || data.len() > MAX_BASE64_BYTES {
        return Err(Problem::InvalidImage);
    }
    let bytes = BASE64_STANDARD
        .decode(data)
        .map_err(|_| Problem::InvalidImage)?;
    checked(bytes, mime)
}

pub(super) fn checked(bytes: Vec<u8>, mime: Option<&str>) -> Result<Picture, Problem> {
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(Problem::InvalidImage);
    }
    let picture = Picture::decode(bytes).map_err(|_| Problem::InvalidImage)?;
    if mime.is_some_and(|m| m != picture.mime()) {
        return Err(Problem::InvalidImage);
    }
    Ok(picture)
}

fn markdown(content: &str, entries: &mut Vec<Entry>) -> Result<(), Problem> {
    // Only data URIs from Markdown image syntax. No remote links, HTML,
    // arbitrary message text or provider-created file paths are actionable.
    for part in content.split("![").skip(1) {
        if entries.len() >= 8 {
            break;
        }
        let Some((alt, after)) = part.split_once("](") else {
            continue;
        };
        if alt.encode_utf16().take(129).count() > 128 || alt.contains([']', '\r', '\n']) {
            continue;
        }
        let Some((data, _)) = after.split_once(')') else {
            continue;
        };
        let Some((prefix, value)) = data.split_once(',') else {
            continue;
        };
        if prefix.len() > 32 {
            continue;
        }
        let prefix = prefix.to_ascii_lowercase();
        if !matches!(
            prefix.as_str(),
            "data:image/png;base64" | "data:image/jpeg;base64" | "data:image/webp;base64"
        ) {
            continue;
        }
        let clean = value.replace(['\r', '\n'], "");
        entries.push(Entry::Inline(inline(&format!("{prefix},{clean}"))?))
    }
    Ok(())
}

fn rejection(realm: Realm, status: u16, body: &[u8]) -> Problem {
    let now = Instant::now();
    let mut parser = ChatStream::new(realm, now);
    let _ = parser.headers(ResponseHead::new(status, "application/json"), now);
    let _ = parser.push(body, now);
    let _ = parser.finish(now);
    let reason = match parser.outcome() {
        Some(Outcome::Failed(reason)) => reason,
        _ => StreamError::Upstream,
    };
    let data = if body.len() <= ERROR_BYTES {
        serde_json::from_slice::<Value>(body).unwrap_or_default()
    } else {
        Value::Null
    };
    let evidence = [
        &data["message"],
        &data["error"]["message"],
        &data["error"]["code"],
        &data["error"]["type"],
        &data["code"],
    ]
    .into_iter()
    .filter_map(Value::as_str)
    .collect::<Vec<_>>()
    .join(" ")
    .to_ascii_lowercase();
    let contains = |terms: &[&str]| terms.iter().any(|s| evidence.contains(s));
    if reason == StreamError::Moderated
        || contains(&[
            "content_policy",
            "content policy",
            "moderation_blocked",
            "safety system",
            "safety_violation",
            "content filter",
            "content_filter",
            "sensitive_word",
            "sensitive word",
            "敏感词",
            "安全审核",
            "内容违规",
            "内容不合规",
        ])
    {
        return Problem::Moderation;
    }
    if status == 413
        || status == 400
            && (contains(&[
                " MB",
                " mb",
                " mib",
                " kb",
                " kib",
                "bytes",
                "payload too large",
                "entity too large",
                "文件太大",
                "文件过大",
                "图片过大",
                "图片太大",
            ]) || contains(&["file"]) && contains(&["size", "large", "limit"]))
    {
        return Problem::LargeReference;
    }
    if status == 400 && evidence.contains("size") {
        return Problem::Size(SizePolicy::Auto);
    }
    if status == 400 && evidence.contains("quality") {
        return Problem::Quality;
    }
    Problem::Relay(reason)
}
