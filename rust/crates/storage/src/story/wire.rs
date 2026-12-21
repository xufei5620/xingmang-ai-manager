//! Version 1 is the format shared by localStorage-era drafts and project files.
//! Read each optional field independently. A missing option must not cost the
//! customer their other clips or the original ID of an outstanding request.

use super::*;
use serde::{Deserialize, Deserializer, Serializer, de::Error as _, ser::SerializeMap};
use serde_json::Value;
use std::collections::HashSet;
use xingmang_media::timeline::Trim;

fn text(value: &Value, max: usize) -> String {
    limited(value.as_str().unwrap_or_default(), max)
}

fn member(value: &Value, choices: &[&str], fallback: String) -> String {
    match value.as_str() {
        Some(s) if choices.contains(&s) => s.into(),
        _ => fallback,
    }
}

fn positive(value: &Value) -> Option<f64> {
    value.as_f64().filter(|n| n.is_finite() && *n > 0.0)
}

fn integer(value: &Value) -> Option<u32> {
    positive(value)
        .filter(|n| n.fract() == 0.0 && *n <= f64::from(u32::MAX))
        .map(|n| n as u32)
}

fn seconds(value: &Value) -> Option<u8> {
    integer(value).filter(|&n| n <= 15).map(|n| n as u8)
}

fn valid_name(name: &str) -> bool {
    name.encode_utf16().count() <= 200 && !name.bytes().any(|b| b.is_ascii_control())
}

fn name(value: &Value) -> String {
    value
        .as_str()
        .filter(|s| valid_name(s))
        .unwrap_or_default()
        .into()
}

impl Settings {
    fn read(value: &Value) -> Self {
        let d = Self::default();
        Self {
            idea: text(&value["idea"], MAX_IDEA_LENGTH),
            shot_count: integer(&value["shotCount"])
                .and_then(|n| u8::try_from(n).ok())
                .filter(|n| SHOT_COUNTS.contains(n))
                .unwrap_or(d.shot_count),
            seconds_per_shot: seconds(&value["secondsPerShot"]).unwrap_or(d.seconds_per_shot),
            aspect: member(&value["aspect"], &ASPECTS, d.aspect),
            captions: value["captions"].as_bool().unwrap_or(d.captions),
            text_model: name(&value["textModel"]),
            text_group: name(&value["textGroup"]),
            video_model: name(&value["videoModel"]),
            video_group: name(&value["videoGroup"]),
            image_model: name(&value["imageModel"]),
            image_group: name(&value["imageGroup"]),
            resolution: integer(&value["resolution"])
                .and_then(|n| u16::try_from(n).ok())
                .filter(|n| RESOLUTIONS.contains(n))
                .unwrap_or(d.resolution),
            fit: member(&value["fit"], &FITS, d.fit),
            transition: member(&value["transition"], &TRANSITIONS, d.transition),
            fade_out: value["fadeOut"].as_bool().unwrap_or(d.fade_out),
            caption_size: member(&value["captionSize"], &CAPTION_SIZES, d.caption_size),
            caption_position: member(
                &value["captionPosition"],
                &CAPTION_POSITIONS,
                d.caption_position,
            ),
        }
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.idea.encode_utf16().count() > MAX_IDEA_LENGTH {
            return Err(format!("想法最多 {MAX_IDEA_LENGTH} 个字"));
        }
        if !SHOT_COUNTS.contains(&self.shot_count)
            || !(1..=15).contains(&self.seconds_per_shot)
            || !ASPECTS.contains(&self.aspect.as_str())
            || !RESOLUTIONS.contains(&self.resolution)
            || !FITS.contains(&self.fit.as_str())
            || !TRANSITIONS.contains(&self.transition.as_str())
            || !CAPTION_SIZES.contains(&self.caption_size.as_str())
            || !CAPTION_POSITIONS.contains(&self.caption_position.as_str())
        {
            return Err("视频画面、字幕或分镜设置无效".into());
        }
        if ![
            &self.text_model,
            &self.text_group,
            &self.video_model,
            &self.video_group,
            &self.image_model,
            &self.image_group,
        ]
        .into_iter()
        .all(|s| valid_name(s))
        {
            return Err("模型或分组名称无效".into());
        }
        Ok(())
    }
}

fn valid_duration(duration: Option<f64>) -> bool {
    duration.is_none_or(|n| n.is_finite() && n > 0.0)
}

impl Clip {
    fn read(value: &Value) -> Option<Self> {
        let id = value["assetId"].as_str().filter(|s| valid_asset_id(s))?;
        let (version, target) = value["thumbnailUrl"]
            .as_str()?
            .strip_prefix("xingmang-asset://thumb/v")?
            .split_once("/video/")?;
        if !(1..=4).contains(&version.len())
            || !version.bytes().all(|b| b.is_ascii_digit())
            || target != id
        {
            return None;
        }
        // Never copy a URL out of a draft, even a matching old thumbnail URL.
        Some(Self {
            width: integer(&value["width"]),
            height: integer(&value["height"]),
            duration_seconds: positive(&value["durationSeconds"]),
            ..Self::new(id)
        })
    }

    pub fn is_valid(&self) -> bool {
        valid_asset_id(&self.asset_id)
            && self
                .thumbnail_url
                .strip_prefix("xingmang-asset://thumb/v2/video/")
                == Some(self.asset_id.as_str())
            && self.width != Some(0)
            && self.height != Some(0)
            && valid_duration(self.duration_seconds)
    }
}

impl Music {
    pub(super) fn clean_name(name: &str) -> String {
        let cleaned = name
            .split(|c: char| c.is_ascii_control() || js_space(c))
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        trim(&limited(&cleaned, 80)).into()
    }

    fn read(value: &Value) -> Option<Self> {
        let asset_id = value["assetId"]
            .as_str()
            .filter(|s| valid_asset_id(s))?
            .into();
        let name = Self::clean_name(value["name"].as_str()?);
        (!name.is_empty()).then(|| Self {
            asset_id,
            name,
            duration_seconds: positive(&value["durationSeconds"]),
            clip_sound: member(&value["clipSound"], &CLIP_SOUNDS, "quiet".into()),
        })
    }

    pub fn is_valid(&self) -> bool {
        valid_asset_id(&self.asset_id)
            && !self.name.is_empty()
            && self.name == Self::clean_name(&self.name)
            && valid_duration(self.duration_seconds)
            && CLIP_SOUNDS.contains(&self.clip_sound.as_str())
    }
}

impl Serialize for Shot {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(None)?;
        map.serialize_entry("id", &self.id)?;
        map.serialize_entry("prompt", &self.prompt)?;
        map.serialize_entry("caption", &self.caption)?;
        if let Some(image) = &self.image {
            map.serialize_entry("image", image)?;
        }
        if let Some(seconds) = self.seconds {
            map.serialize_entry("seconds", &seconds)?;
        }
        if let Some(clip) = &self.clip {
            map.serialize_entry("clip", clip)?;
            if self.borrowed {
                map.serialize_entry("borrowed", &true)?;
            }
            if self.trim_start != 0.0 {
                map.serialize_entry("trimStart", &self.trim_start)?;
            }
            if self.trim_end != 0.0 {
                map.serialize_entry("trimEnd", &self.trim_end)?;
            }
        }
        if let Some(id) = &self.request_id {
            map.serialize_entry("requestId", id)?;
            // Retry uses the same ID. Reopen by looking it up first, never by
            // resubmitting it or silently assuming a missing receipt means free.
            let retry = self.unconfirmed && self.status == ShotStatus::Generating;
            if self.unconfirmed && !retry {
                map.serialize_entry("unconfirmed", &true)?;
            }
            if self.unrecorded || retry {
                map.serialize_entry("unrecorded", &true)?;
            }
        }
        map.end()
    }
}

impl Shot {
    fn read(value: &Value, id: String, default_seconds: u8) -> Self {
        let clip = Clip::read(&value["clip"]);
        let image = value["image"]["assetId"].as_str().and_then(ShotImage::new);
        let seconds = seconds(&value["seconds"]).filter(|&n| n != default_seconds);
        let cuts = clip.as_ref().map_or(Trim::default(), |c| {
            let duration = c
                .duration_seconds
                .unwrap_or(f64::from(seconds.unwrap_or(default_seconds)));
            Trim::restore(
                duration,
                value["trimStart"].as_f64().unwrap_or_default(),
                value["trimEnd"].as_f64().unwrap_or_default(),
            )
        });
        let request_id = value["requestId"]
            .as_str()
            .filter(|s| valid_id(s))
            .map(str::to_owned);
        let unconfirmed = request_id.is_some() && value["unconfirmed"] == true;
        let unrecorded = request_id.is_some() && !unconfirmed && value["unrecorded"] == true;
        let status = if unconfirmed {
            ShotStatus::Failed
        } else if request_id.is_some() {
            ShotStatus::Generating
        } else if clip.is_some() {
            ShotStatus::Done
        } else {
            ShotStatus::Idle
        };
        Self {
            id,
            prompt: text(&value["prompt"], MAX_PROMPT_LENGTH),
            caption: text(&value["caption"], MAX_CAPTION_LENGTH),
            image,
            seconds,
            borrowed: clip.is_some() && value["borrowed"] == true,
            clip,
            trim_start: cuts.start,
            trim_end: cuts.end,
            request_id,
            unconfirmed,
            unrecorded,
            status,
            error: unconfirmed.then(|| UNCONFIRMED_MESSAGE.into()),
            ..Self::default()
        }
    }

    fn valid(&self, default_seconds: u8) -> bool {
        let cuts = Trim {
            start: self.trim_start,
            end: self.trim_end,
        };
        let valid_clip = match &self.clip {
            Some(clip) => {
                let duration = clip
                    .duration_seconds
                    .unwrap_or(f64::from(self.seconds.unwrap_or(default_seconds)));
                clip.is_valid() && cuts == Trim::restore(duration, cuts.start, cuts.end)
            }
            None => !self.borrowed && cuts == Trim::default(),
        };
        valid_clip
            && valid_id(&self.id)
            && self.prompt.encode_utf16().count() <= MAX_PROMPT_LENGTH
            && self.caption.encode_utf16().count() <= MAX_CAPTION_LENGTH
            && self
                .image
                .as_ref()
                .is_none_or(|image| ShotImage::new(&image.asset_id).as_ref() == Some(image))
            && self.seconds.is_none_or(|n| (1..=15).contains(&n))
            && match self.request_id.as_deref() {
                Some(id) => valid_id(id),
                None => {
                    !self.unconfirmed && !self.unrecorded && self.status != ShotStatus::Generating
                }
            }
    }
}

impl Project {
    pub fn restore(value: &Value) -> Option<Self> {
        if value["version"].as_f64() != Some(1.0) || !value["settings"].is_object() {
            return None;
        }
        let settings = Settings::read(&value["settings"]);
        let raw = value["shots"]
            .as_array()
            .map_or(&[][..], |v| &v[..v.len().min(MAX_SHOTS)]);
        // Preserve even later valid IDs when filling in damaged or repeated ones.
        let reserved: HashSet<_> = raw.iter().filter_map(|v| v["id"].as_str()).collect();
        let mut ids = HashSet::new();
        let mut fallback = 0;
        let mut shots = Vec::new();
        for entry in raw.iter().filter(|v| v.is_object()) {
            let id = match entry["id"].as_str() {
                Some(id) if valid_id(id) && ids.insert(id) => id.into(),
                _ => loop {
                    fallback += 1;
                    let id = format!("shot-{fallback}");
                    if !reserved.contains(id.as_str()) {
                        break id;
                    }
                },
            };
            shots.push(Shot::read(entry, id, settings.seconds_per_shot));
        }
        Some(Self {
            version: 1,
            title: text(&value["title"], MAX_TITLE_LENGTH),
            settings,
            shots,
            music: Music::read(&value["music"]),
            exported: Clip::read(&value["exported"]),
        })
    }

    /// Reading tolerates incomplete legacy records. A new save must fail visibly
    /// instead of accepting a locally malformed project that loses work on reload.
    pub fn validate(&self) -> Result<(), String> {
        self.settings.validate()?;
        if self.version != 1
            || self.title.encode_utf16().count() > MAX_TITLE_LENGTH
            || self.shots.len() > MAX_SHOTS
        {
            return Err("视频工程版本、片名或镜头数量无效".into());
        }
        let mut ids = HashSet::new();
        for (i, shot) in self.shots.iter().enumerate() {
            if !shot.valid(self.settings.seconds_per_shot) || !ids.insert(&shot.id) {
                return Err(format!(
                    "第 {} 个镜头格式无效，请检查镜头编号、描述、字幕、素材和裁切",
                    i + 1
                ));
            }
        }
        if self.exported.as_ref().is_some_and(|clip| !clip.is_valid())
            || self.music.as_ref().is_some_and(|music| !music.is_valid())
        {
            return Err("成片或配乐信息无效".into());
        }
        Ok(())
    }
}

impl<'de> Deserialize<'de> for Project {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = Value::deserialize(deserializer)?;
        Self::restore(&value).ok_or_else(|| D::Error::custom("视频工程格式或版本无效"))
    }
}
