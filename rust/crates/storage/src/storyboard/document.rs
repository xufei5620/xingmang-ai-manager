//! Only parse the video section of a user-selected document. Other sections
//! (including paths to media libraries) are opaque and confer no authority.
use super::*;
use serde::de::{Deserializer, Error, SeqAccess, Visitor};
use serde_json::value::RawValue;
use std::collections::BTreeSet;

const FORMAT: &str = "xingmang-data-transfer";

/// A present null must fail validation rather than act like an omitted key.
#[derive(Default)]
struct Field<'a>(Option<&'a RawValue>);

impl<'de: 'a, 'a> Deserialize<'de> for Field<'a> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        <&'de RawValue>::deserialize(d).map(|raw| Self(Some(raw)))
    }
}

impl<'a> Field<'a> {
    fn get(&self) -> Option<&'a str> {
        self.0.map(RawValue::get)
    }

    fn starts(&self, expected: char) -> bool {
        self.get().is_some_and(|raw| raw.starts_with(expected))
    }

    fn string(&self, limit: usize) -> Result<String> {
        let encoded = self.get().ok_or(INVALID)?;
        // A JSON escape can take six bytes for one decoded ASCII byte.
        if encoded.len() > 6 * limit + 2 {
            return Err(LARGE);
        }
        let value: String = serde_json::from_str(encoded).map_err(|_| INVALID)?;
        if value.len() > limit {
            return Err(LARGE);
        }
        Ok(value)
    }
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Envelope<'a> {
    version: Option<u8>,
    #[serde(borrow)]
    format: Field<'a>,
    #[serde(borrow)]
    settings: Field<'a>,
    #[serde(borrow)]
    conversations: Field<'a>,
    #[serde(borrow)]
    video_projects: Field<'a>,
    #[serde(borrow)]
    drafts: Field<'a>,
    #[serde(borrow)]
    shots: Field<'a>,
    #[serde(borrow)]
    key: Field<'a>,
    #[serde(borrow)]
    content: Field<'a>,
}

impl Envelope<'_> {
    fn file(&self) -> Result<TransferFile> {
        if self.format.0.is_some()
            || self.video_projects.0.is_some()
            || self.drafts.0.is_some()
            || self.shots.0.is_some()
        {
            return Err(INVALID);
        }
        let key = self.key.string(64).map_err(|_| INVALID)?;
        if !valid_key(&key) {
            return Err(INVALID);
        }
        Ok(TransferFile {
            key,
            content: self.content.string(MAX_FILE_BYTES)?,
        })
    }
}

struct Files(Vec<TransferFile>);

impl<'de> Deserialize<'de> for Files {
    fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        struct Rows;

        impl<'de> Visitor<'de> for Rows {
            type Value = Files;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("视频工程列表")
            }

            fn visit_seq<A: SeqAccess<'de>>(
                self,
                mut rows: A,
            ) -> std::result::Result<Files, A::Error> {
                let mut files = Vec::new();
                let mut keys = BTreeSet::new();
                while let Some(raw) = rows.next_element::<&RawValue>()? {
                    if files.len() == MAX_PROJECTS {
                        return Err(A::Error::custom(FULL));
                    }
                    if !raw.get().starts_with('{') {
                        return Err(A::Error::custom(INVALID));
                    }
                    let row: Envelope<'_> =
                        serde_json::from_str(raw.get()).map_err(A::Error::custom)?;
                    let file = row.file().map_err(A::Error::custom)?;
                    if !keys.insert(file.key.clone()) {
                        return Err(A::Error::custom(INVALID));
                    }
                    files.push(file);
                }
                Ok(Files(files))
            }
        }
        d.deserialize_seq(Rows)
    }
}

impl StoryboardStore {
    /// The caller supplies a bounded snapshot from an explicit file picker.
    /// No path from the document is ever opened, including at confirmation.
    pub fn preview_document(&self, json: &[u8]) -> Result<ImportPreview> {
        self.check()?;
        if json.len() > MAX_TOTAL_BYTES {
            return Err(LARGE);
        }
        let text = std::str::from_utf8(json.strip_prefix(b"\xef\xbb\xbf").unwrap_or(json))
            .map_err(|_| INVALID)?;
        let files = |raw: &str| {
            let Files(files) = serde_json::from_str(raw).map_err(|_| INVALID)?;
            self.preview_import(&files)
        };
        if text
            .trim_start_matches([' ', '\r', '\n', '\t'])
            .starts_with('[')
        {
            return files(text);
        }
        let input: Envelope<'_> = serde_json::from_str(text).map_err(|_| INVALID)?;
        let has_file = input.key.0.is_some() || input.content.0.is_some();
        if input.format.0.is_some() || input.video_projects.0.is_some() {
            if input.version != Some(1)
                || input.format.string(FORMAT.len()).as_deref() != Ok(FORMAT)
                || !input.settings.starts('{')
                || !input.conversations.starts('[')
                || input.drafts.0.is_some()
                || input.shots.0.is_some()
                || has_file
            {
                return Err(INVALID);
            }
            return files(input.video_projects.get().unwrap_or("[]"));
        }
        if has_file {
            return self.preview_import(&[input.file()?]);
        }
        if input.version != Some(1) || input.conversations.0.is_some() {
            return Err(INVALID);
        }
        if input.drafts.starts('[') && input.shots.0.is_none() {
            self.preview_legacy(None, Some(text))
        } else if input.settings.starts('{') && input.shots.starts('[') && input.drafts.0.is_none()
        {
            self.preview_legacy(Some(text), None)
        } else {
            Err(INVALID)
        }
    }
}
