use super::{Grant, Problem, Request, Videos};
use crate::transport::Body;
use serde_json::json;
use std::io::Write;
use xingmang_account_core::{AccountId, video::Provider};
use xingmang_media::Picture;
use xingmang_storage::asset_library::Query;

const BOUNDARY: &str = "xm-video-218f7cb410664cbc8a72a75dc73dec7e";
const MAX_INLINE: usize = 12 * 1024 * 1024;
const MAX_UPLOAD: usize = 120 * 1024 * 1024;
const MAX_FIELDS: usize = 256 * 1024;

/// References are resolved by the host. No paths, URLs or client-supplied
/// filenames enter multipart headers. The default host has no audio library.
pub trait AudioSources: Send + Sync {
    fn read(&self, owner: AccountId, project: Option<&str>, id: &str) -> Result<Audio, Problem>;
}

pub struct Audio {
    pub bytes: Vec<u8>,
    pub mime: &'static str,
}

pub(super) struct Encoded {
    pub body: Body,
    pub content_type: String,
    pub request_id: String,
    pub idempotent: bool,
}

impl Encoded {
    pub fn valid(&self) -> bool {
        let bound = if self.content_type == "application/json" {
            if self.idempotent { 0 } else { MAX_INLINE }
        } else if self.idempotent
            && self
                .content_type
                .strip_prefix("multipart/form-data; boundary=")
                == Some(BOUNDARY)
        {
            MAX_UPLOAD
        } else {
            return false;
        };
        !self.body.is_empty()
            && self.body.len() <= bound + MAX_FIELDS
            && (!self.idempotent || self.request_id.bytes().all(|b| b.is_ascii_graphic()))
    }

    pub fn build(videos: &Videos, req: &Request, grant: &Grant<'_>) -> Result<Self, Problem> {
        let provider = req.validate().map_err(Problem::Invalid)?;
        let params = &req.params;
        let mut fields = json!({
            "model": req.model,
            "prompt": req.prompt,
            "seconds": params.seconds.to_string(),
        });
        let mut multipart = false;
        match provider {
            Provider::Grok => {
                if let (Some(w), Some(h)) = (params.width, params.height) {
                    fields["width"] = w.into();
                    fields["height"] = h.into();
                }
                if let Some(id) = req.image_asset_ids.first() {
                    grant.check(false)?;
                    let picture = videos.picture(id)?;
                    let prefix = format!("data:{};base64,", picture.mime());
                    if prefix.len() + picture.original().len().div_ceil(3) * 4 > MAX_INLINE {
                        return Err(Problem::Source);
                    }
                    fields["image"] = format!("{prefix}{}", picture.encoded()).into();
                }
            }
            Provider::MiniMax => {
                fields["mode"] = params.mode.as_deref().ok_or(Problem::Source)?.into();
                fields["resolution"] = params.resolution.as_deref().unwrap_or("720p").into();
                fields["aspect_ratio"] = params.aspect_ratio.as_deref().unwrap_or("16:9").into();
                fields["prompt_optimization"] = params.prompt_optimization.unwrap_or(false).into();
                multipart = !req.image_asset_ids.is_empty() || !req.audio_asset_ids.is_empty();
            }
        }
        let (body, content_type) = if multipart {
            let mut form = Form::default();
            for name in [
                "model",
                "mode",
                "resolution",
                "prompt",
                "seconds",
                "aspect_ratio",
                "prompt_optimization",
            ] {
                let text = match fields[name].as_bool() {
                    Some(true) => "true",
                    Some(false) => "false",
                    None => fields[name].as_str().ok_or(Problem::Source)?,
                };
                form.field(name, text)?;
            }
            for (i, id) in req.image_asset_ids.iter().enumerate() {
                grant.check(false)?;
                let picture = videos.picture(id)?;
                form.media("image", i, picture.mime(), picture.original())?;
            }
            for (i, id) in req.audio_asset_ids.iter().enumerate() {
                grant.check(false)?;
                let audio = videos
                    .audio
                    .as_ref()
                    .ok_or(Problem::Source)?
                    .read(videos.account(), videos.project.as_deref(), id)
                    .map_err(|_| Problem::Source)?;
                form.media("audio", i, audio.mime, &audio.bytes)?;
            }
            write!(&mut *form.body, "--{BOUNDARY}--\r\n").map_err(|_| Problem::Source)?;
            (
                form.body,
                format!("multipart/form-data; boundary={BOUNDARY}"),
            )
        } else {
            (
                crate::encode(&fields).map_err(|_| Problem::Source)?,
                "application/json".into(),
            )
        };
        let result = Self {
            body,
            content_type,
            request_id: req.request_id.clone(),
            idempotent: provider == Provider::MiniMax,
        };
        if !result.valid() {
            return Err(Problem::Source);
        }
        Ok(result)
    }
}

impl Videos {
    fn picture(&self, id: &str) -> Result<Picture, Problem> {
        let library = self
            .images
            .as_ref()
            .filter(|lib| lib.account() == self.account())
            .ok_or(Problem::Source)?;
        if self.project.is_none() {
            return library.picture(id).map_err(|_| Problem::Source);
        }
        let page = library
            .list(&Query {
                project_id: self.project.clone(),
                search: id.into(),
                limit: 100,
                ..Default::default()
            })
            .map_err(|_| Problem::Source)?;
        let item = page
            .items
            .into_iter()
            .find(|a| a.id == id && a.project_id == self.project)
            .ok_or(Problem::Source)?;
        library.preview(&item).map_err(|_| Problem::Source)
    }
}

#[derive(Default)]
struct Form {
    body: Body,
    bytes: usize,
}

impl Form {
    fn field(&mut self, name: &str, value: &str) -> Result<(), Problem> {
        if value.contains(BOUNDARY) {
            return Err(Problem::Source);
        }
        write!(
            &mut *self.body,
            "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n"
        )
        .map_err(|_| Problem::Source)
    }

    fn media(&mut self, kind: &str, index: usize, mime: &str, data: &[u8]) -> Result<(), Problem> {
        let ext = match (kind, mime) {
            ("image", "image/png") => "png",
            ("image", "image/jpeg") => "jpg",
            ("image", "image/webp") => "webp",
            ("audio", "audio/mpeg") => "mp3",
            ("audio", "audio/wav" | "audio/x-wav") => "wav",
            ("audio", "audio/ogg") => "ogg",
            ("audio", "audio/mp4") => "m4a",
            _ => return Err(Problem::Source),
        };
        let limit = if kind == "image" { 20 } else { 50 } * 1024 * 1024;
        if data.is_empty()
            || data.len() > limit
            || data.len() > MAX_UPLOAD - self.bytes
            || data
                .windows(BOUNDARY.len())
                .any(|s| s == BOUNDARY.as_bytes())
        {
            return Err(Problem::Source);
        }
        self.bytes += data.len();
        write!(&mut *self.body,"--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"{kind}s\"; filename=\"{kind}-{}.{ext}\"\r\nContent-Type: {mime}\r\n\r\n", index+1)
            .map_err(|_|Problem::Source)?;
        self.body.extend_from_slice(data);
        self.body.extend_from_slice(b"\r\n");
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fixed_headers_and_aggregate_limit_apply_before_form_append() {
        let mut form = Form::default();
        assert!(form.media("image", 0, "audio/mpeg", b"hello").is_err());
        assert!(
            form.media("audio", 0, "audio/mp4\r\nBAD", b"hello")
                .is_err()
        );
        assert!(
            form.media("audio", 0, "audio/mpeg", BOUNDARY.as_bytes())
                .is_err()
        );
        assert!(form.field("prompt", BOUNDARY).is_err());
        form.media("audio", 1, "audio/wav", b"example").unwrap();
        assert!(
            String::from_utf8_lossy(&form.body)
                .contains("name=\"audios\"; filename=\"audio-2.wav\"")
        );
        form.bytes = MAX_UPLOAD;
        assert!(form.media("image", 0, "image/png", b"1").is_err());
    }
}
