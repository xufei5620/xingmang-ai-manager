use super::{Family, Picture, Problem, Request, capability, options::Dimensions};
use crate::transport::Body;
use ::image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, codecs::jpeg::JpegEncoder};
use serde_json::{Value, json};
use std::io::{Cursor, Write};

pub(super) const MAX_SOURCES: usize = 64 * 1024 * 1024;
pub(super) const MAX_MASK: usize = 4 * 1024 * 1024;
const MAX_REFERENCE: usize = 2 * 1024 * 1024;
const BOUNDARY: &str = "xm-image-b28a6f20d265457a9b5cd4639c33234d";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Endpoint {
    Generations,
    Edits,
    Chat,
}

impl Endpoint {
    #[cfg(feature = "https")]
    pub(super) fn path(self) -> &'static str {
        match self {
            Self::Generations => "/v1/images/generations",
            Self::Edits => "/v1/images/edits",
            Self::Chat => "/v1/chat/completions",
        }
    }
}

pub(super) struct Encoded {
    pub endpoint: Endpoint,
    pub content_type: String,
    pub body: Body,
}

impl Encoded {
    /// Limit the actual wire representation as well as each input. A plain
    /// generation never carries pixel data. Chat sends four re-encoded
    /// references at most, edits use the unencoded sources and a PNG mask.
    pub fn valid_upload(&self) -> bool {
        const FIELDS: usize = 256 * 1024;
        let (additional, valid_type) = match self.endpoint {
            Endpoint::Generations => (0, self.content_type == "application/json"),
            Endpoint::Chat => (
                4 * MAX_REFERENCE.div_ceil(3) * 4,
                self.content_type == "application/json",
            ),
            Endpoint::Edits => (
                MAX_SOURCES + MAX_MASK,
                self.content_type
                    .strip_prefix("multipart/form-data; boundary=")
                    == Some(BOUNDARY),
            ),
        };
        valid_type && !self.body.is_empty() && self.body.len() <= FIELDS + additional
    }

    pub fn build(req: &Request, sources: &[Picture]) -> Result<Self, Problem> {
        req.validate()?;
        if sources.len() != req.sources.len()
            || sources
                .iter()
                .map(|picture| picture.original().len())
                .sum::<usize>()
                > MAX_SOURCES
        {
            return Err(Problem::Source);
        }
        let cap = capability(&req.model).ok_or(Problem::Model)?;
        let mut fields = json!({"model":req.model,"n":1,"prompt":req.prompt});
        match req.dimensions(cap)? {
            Dimensions::Size(size) => {
                fields["size"] = size.into();
                fields["quality"] = req.quality.unwrap_or_default().as_str().into();
            }
            Dimensions::Pixels(width, height) => {
                fields["extra_fields"] = json!({"width":width,"height":height});
            }
            Dimensions::Aspect(ratio) => {
                let mut config = json!({"aspect_ratio":ratio});
                if cap.resolutions.len() > 1 {
                    config["image_size"] = req.resolution.unwrap_or_default().as_str().into();
                }
                let content = if sources.is_empty() {
                    Value::String(req.prompt.clone())
                } else {
                    let mut parts = vec![json!({"type":"text","text":req.prompt})];
                    for source in sources {
                        let picture = reference(source)?;
                        let uri = format!("data:{};base64,{}", picture.mime(), picture.encoded());
                        parts.push(json!({"type":"image_url","image_url":{"url":uri}}));
                    }
                    Value::Array(parts)
                };
                return Self::json(
                    Endpoint::Chat,
                    json!({
                        "model":req.model,"messages":[{"role":"user","content":content}],
                        "stream":false,"extra_body":{"google":{"image_config":config}}
                    }),
                );
            }
            Dimensions::Auto if cap.family == Family::Grok => {
                fields["response_format"] = "b64_json".into();
            }
            Dimensions::Auto => {}
        }
        if sources.is_empty() {
            Self::json(Endpoint::Generations, fields)
        } else {
            Self::multipart(sources, req.mask.as_ref(), &fields)
        }
    }

    fn json(endpoint: Endpoint, value: Value) -> Result<Self, Problem> {
        Ok(Self {
            endpoint,
            content_type: "application/json".into(),
            body: crate::encode(&value).map_err(|_| Problem::Identifier)?,
        })
    }

    fn multipart(
        sources: &[Picture],
        mask: Option<&Picture>,
        fields: &Value,
    ) -> Result<Self, Problem> {
        // Only a fixed field set and synthetic filenames enter MIME headers.
        // Reject any embedded delimiter, including in untrusted pixel data.
        let mut data = Body::default();
        if let Some(mask) = mask {
            if raw_size(&sources[0])? != raw_size(mask)? {
                return Err(Problem::Mask);
            }
            // Painting requires fully transparent pixels. An opaque PNG
            // would spend a request without designating any area to edit.
            let pixels = reader(mask)?
                .decode()
                .map_err(|_| Problem::Mask)?
                .into_rgba8();
            if !pixels.pixels().any(|p| p[3] == 0) {
                return Err(Problem::Mask);
            }
        }
        for (i, picture) in sources.iter().chain(mask).enumerate() {
            let (name, filename) = if i == sources.len() {
                ("mask", "mask.png".to_owned())
            } else {
                ("image", format!("source-{}.{}", i + 1, picture.extension()))
            };
            let bytes = picture.original();
            if bytes
                .windows(BOUNDARY.len())
                .any(|s| s == BOUNDARY.as_bytes())
            {
                return Err(Problem::Source);
            }
            write!(
                &mut *data,
                "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"{name}\"; filename=\"{filename}\"\r\nContent-Type: {}\r\n\r\n",
                picture.mime()
            ).map_err(|_| Problem::Source)?;
            data.extend_from_slice(bytes);
            data.extend_from_slice(b"\r\n");
        }
        for name in ["model", "prompt", "n", "response_format", "size", "quality"] {
            let text = if name == "n" {
                "1"
            } else if let Some(value) = fields[name].as_str() {
                value
            } else {
                continue;
            };
            if text.contains(BOUNDARY) {
                return Err(Problem::Prompt);
            }
            write!(
                &mut *data,
                "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{text}\r\n"
            )
            .map_err(|_| Problem::Source)?;
        }
        write!(&mut *data, "--{BOUNDARY}--\r\n").map_err(|_| Problem::Source)?;
        Ok(Self {
            endpoint: Endpoint::Edits,
            content_type: format!("multipart/form-data; boundary={BOUNDARY}"),
            body: data,
        })
    }
}

fn reader(picture: &Picture) -> Result<ImageReader<Cursor<&[u8]>>, Problem> {
    ImageReader::new(Cursor::new(picture.original()))
        .with_guessed_format()
        .map_err(|_| Problem::Source)
}

fn raw_size(picture: &Picture) -> Result<(u32, u32), Problem> {
    // Mask comparison uses the pixels sent to the relay, before EXIF rotation.
    reader(picture)?
        .into_dimensions()
        .map_err(|_| Problem::Mask)
}

/// Only the Gemini chat transport carries inline references. Preserve small
/// originals byte for byte. Larger originals have already passed all container,
/// dimension, pixel and decode limits in Picture::decode.
fn reference(source: &Picture) -> Result<Picture, Problem> {
    const EDGE: u32 = 2048;
    let (w, h) = source.size();
    if w.max(h) <= EDGE && source.original().len() <= MAX_REFERENCE {
        return Ok(source.clone());
    }
    let mut decoder = reader(source)?
        .into_decoder()
        .map_err(|_| Problem::Source)?;
    let orientation = decoder.orientation().map_err(|_| Problem::Source)?;
    let mut raster = DynamicImage::from_decoder(decoder).map_err(|_| Problem::Source)?;
    if w.max(h) > EDGE {
        raster = raster.thumbnail(EDGE, EDGE)
    }
    raster.apply_orientation(orientation);
    let mut png = Cursor::new(Vec::new());
    raster
        .write_to(&mut png, ImageFormat::Png)
        .map_err(|_| Problem::Source)?;
    if png.get_ref().len() <= MAX_REFERENCE {
        return Picture::decode(png.into_inner()).map_err(|_| Problem::Source);
    }
    let rgb = raster.into_rgb8();
    for quality in [85, 70, 55] {
        let mut jpeg = Vec::new();
        JpegEncoder::new_with_quality(&mut jpeg, quality)
            .encode_image(&rgb)
            .map_err(|_| Problem::Source)?;
        if jpeg.len() <= MAX_REFERENCE {
            return Picture::decode(jpeg).map_err(|_| Problem::Source);
        }
    }
    Err(Problem::LargeReference)
}
