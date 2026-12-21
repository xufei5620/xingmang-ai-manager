//! Desktop canvas preserves the original values when a model changes.
//! Apply each returned settings or order snapshot as one host undo action.
//! The canvas relay has a narrower model list than the chat endpoint.

use super::{
    Error, GROK_SIZES, MINIMAX_MODES, MINIMAX_RATIOS, MINIMAX_RESOLUTIONS, Parameters, Provider,
    Request, identifier,
};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Settings {
    pub model: String,
    pub protocol: Option<String>,
    pub candidates: Option<u8>,
    pub generate_audio: Option<bool>,
    /// Keep raw text, including unsupported persisted values such as "05".
    pub seconds: Option<String>,
    pub size: Option<String>,
    pub mode: Option<String>,
    pub resolution: Option<String>,
    pub aspect_ratio: Option<String>,
    pub prompt_optimization: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Field {
    Duration,
    Size,
    Mode,
    Resolution,
    AspectRatio,
    PromptOptimization,
}

impl Field {
    pub fn label(self) -> &'static str {
        match self {
            Self::Duration => "时长",
            Self::Size => "画面尺寸",
            Self::Mode => "生成模式",
            Self::Resolution => "视频分辨率",
            Self::AspectRatio => "视频比例",
            Self::PromptOptimization => "提示词优化",
        }
    }
}

/// Evaluate the current node and its ancestors at the time of the action.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EditState {
    Editable,
    Locked,
    Disabled,
    Queued,
    Running,
}

impl EditState {
    fn check(self) -> Result<(), Error> {
        match self {
            Self::Editable => Ok(()),
            Self::Locked | Self::Disabled => Err(Error::Locked),
            Self::Queued | Self::Running => Err(Error::Busy),
        }
    }
}

impl Settings {
    pub fn provider(&self) -> Result<Provider, Error> {
        if !matches!(self.protocol.as_deref(), None | Some("relay-videos")) {
            return Err(Error::Protocol);
        }
        if self.candidates.unwrap_or(1) != 1 {
            return Err(Error::Candidates);
        }
        // Explicit false is a request for silent video, also unsupported.
        if self.generate_audio.is_some() {
            return Err(Error::AudioSwitch);
        }
        match self.model.as_str() {
            "grok-imagine-video" | "grok-imagine-video-1.5" => Ok(Provider::Grok),
            "minimax-h3-mini" | "minimax-h3-fast" | "minimax-h3-base" => Ok(Provider::MiniMax),
            _ => Err(Error::UnsupportedModel),
        }
    }

    fn dimensions(&self) -> Option<(u16, u16)> {
        let size = self.size.as_deref().unwrap_or("");
        if size.is_empty() {
            return Some((1280, 720));
        }
        GROK_SIZES
            .iter()
            .copied()
            .find(|(w, h)| size == format!("{w}x{h}"))
    }

    fn seconds(&self, provider: Provider) -> Result<u8, Error> {
        let raw = self.seconds.as_deref().unwrap_or("5");
        raw.parse::<u8>()
            .ok()
            .filter(|n| provider.seconds().contains(n) && raw == n.to_string())
            .ok_or(Error::Duration(provider))
    }

    /// Report all incompatible fields at once. A source or candidate error
    /// has no automatic fix, even when this node came from another host.
    pub fn incompatible(&self) -> Result<Vec<Field>, Error> {
        let provider = self.provider()?;
        let mut fields = Vec::new();
        if self.seconds(provider).is_err() {
            fields.push(Field::Duration);
        }
        let dimensions = self.dimensions();
        let layout = match dimensions {
            Some((1280, 720)) => Some("16:9"),
            Some((720, 1280)) => Some("9:16"),
            Some((1024, 1024)) => Some("1:1"),
            Some((1024, 768)) => Some("4:3"),
            Some((768, 1024)) => Some("3:4"),
            _ => None,
        };
        let mode = self.mode.as_deref().unwrap_or("auto");
        let ratio = self.aspect_ratio.as_deref();
        let resolution = self.resolution.as_deref();
        match provider {
            Provider::Grok => {
                if dimensions.is_none() {
                    fields.push(Field::Size);
                }
                if mode != "auto" {
                    fields.push(Field::Mode);
                }
                if ratio.is_some() && ratio != layout {
                    fields.push(Field::AspectRatio);
                }
                if resolution.is_some()
                    && (resolution != Some("720p")
                        || !matches!(dimensions, Some((1280, 720) | (720, 1280))))
                {
                    fields.push(Field::Resolution);
                }
                if self.prompt_optimization == Some(true) {
                    fields.push(Field::PromptOptimization);
                }
            }
            Provider::MiniMax => {
                // Both sizes occur in old templates as inactive defaults.
                let neutral = matches!(
                    self.size.as_deref(),
                    None | Some("" | "1280x720" | "1280x736")
                );
                if !neutral && (ratio.is_none() || ratio != layout) {
                    fields.push(Field::Size);
                }
                if mode != "auto" && !MINIMAX_MODES.contains(&mode) {
                    fields.push(Field::Mode);
                }
                if resolution.is_some_and(|v| !MINIMAX_RESOLUTIONS.contains(&v)) {
                    fields.push(Field::Resolution);
                }
                if ratio.is_some_and(|v| !MINIMAX_RATIOS.contains(&v)) {
                    fields.push(Field::AspectRatio);
                }
            }
        }
        Ok(fields)
    }

    pub fn with_model(&self, model: &str, state: EditState) -> Result<Self, Error> {
        state.check()?;
        let next = Self {
            model: model.into(),
            ..self.clone()
        };
        next.provider()?;
        Ok(next)
    }

    /// Only an explicit reset edits a stored value. Do not drop unsupported
    /// protocol switches or collapse multiple candidates into one task.
    pub fn reset(&self, state: EditState, references: &References) -> Result<Self, Error> {
        state.check()?;
        if references.has_batch() {
            return Err(Error::UnexpandedBatch);
        }
        let mut next = self.clone();
        let minimax = self.provider()? == Provider::MiniMax;
        for field in self.incompatible()? {
            match field {
                Field::Duration => next.seconds = Some("5".into()),
                Field::Size => next.size = Some("1280x720".into()),
                Field::Mode => next.mode = minimax.then(|| "auto".into()),
                Field::Resolution => next.resolution = minimax.then(|| "720p".into()),
                Field::AspectRatio => next.aspect_ratio = minimax.then(|| "16:9".into()),
                Field::PromptOptimization => next.prompt_optimization = None,
            }
        }
        Ok(next)
    }

    pub fn request(
        &self,
        request_id: &str,
        group: &str,
        prompt: &str,
        references: &References,
    ) -> Result<Request, Error> {
        let provider = self.provider()?;
        let seconds = self.seconds(provider)?;
        if let Some(field) = self.incompatible()?.first() {
            return Err(Error::Incompatible(*field));
        }
        // A placeholder for a not-yet-expanded batch can precede the batch's
        // current output. Ask the user to wait, never to remove that position.
        if references.has_batch() {
            return Err(Error::UnexpandedBatch);
        }
        let mut request = Request {
            request_id: request_id.into(),
            group: group.into(),
            model: self.model.clone(),
            prompt: prompt.into(),
            params: Parameters {
                seconds,
                ..Parameters::default()
            },
            ..Request::default()
        };
        for item in references.items() {
            match &item.media {
                Media::Image(id) => request.image_asset_ids.push(id.clone()),
                Media::Audio(id) => request.audio_asset_ids.push(id.clone()),
                Media::Video => return Err(Error::ReferenceVideo),
                Media::Pending => return Err(Error::PendingSlot),
                Media::Batch => return Err(Error::UnexpandedBatch),
                Media::Missing => return Err(Error::MissingSlot),
            }
        }
        match provider {
            Provider::Grok => {
                let (w, h) = self.dimensions().ok_or(Error::Dimensions)?;
                request.params.width = Some(w);
                request.params.height = Some(h);
            }
            Provider::MiniMax => {
                request.params.mode = Some(references.mode(self)?.into());
                request.params.resolution =
                    Some(self.resolution.as_deref().unwrap_or("720p").into());
                request.params.aspect_ratio =
                    Some(self.aspect_ratio.as_deref().unwrap_or("16:9").into());
                request.params.prompt_optimization =
                    Some(self.prompt_optimization.unwrap_or(false));
            }
        }
        request.validate()?;
        Ok(request)
    }
}

/// The edge plus output index identifies a position, even for the same asset.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Slot {
    pub edge_id: String,
    pub output_index: u8,
}

#[derive(Clone, Eq, PartialEq)]
pub enum Media {
    Image(String),
    Audio(String),
    Video,
    Pending,
    Batch,
    Missing,
}

#[derive(Clone, Eq, PartialEq)]
pub struct Reference {
    pub slot: Slot,
    pub media: Media,
}

#[derive(Clone, Default, Eq, PartialEq)]
pub struct References(Vec<Reference>);

impl References {
    /// Restore saved positions before appending new connections. A missing
    /// first frame keeps its position until the user explicitly removes it.
    pub fn ordered(inputs: &[Reference], saved: &[Slot]) -> Result<Self, Error> {
        if inputs.len() > 12 || saved.len() > 12 {
            return Err(Error::SlotLimit);
        }
        let valid = |slot: &Slot| identifier(&slot.edge_id, 256) && slot.output_index < 20;
        let mut ordered = Vec::new();
        for (i, slot) in saved.iter().enumerate() {
            if !valid(slot) || saved[..i].contains(slot) {
                return Err(Error::Slot);
            }
            let item = inputs.iter().find(|item| &item.slot == slot);
            ordered.push(item.cloned().unwrap_or_else(|| Reference {
                slot: slot.clone(),
                media: Media::Missing,
            }));
        }
        for (i, item) in inputs.iter().enumerate() {
            if !valid(&item.slot) || inputs[..i].iter().any(|v| v.slot == item.slot) {
                return Err(Error::Slot);
            }
            if !saved.contains(&item.slot) {
                ordered.push(item.clone());
            }
        }
        if ordered.len() > 12 {
            return Err(Error::SlotLimit);
        }
        Ok(Self(ordered))
    }

    pub fn items(&self) -> &[Reference] {
        &self.0
    }

    pub fn order(&self) -> Vec<Slot> {
        self.0.iter().map(|v| v.slot.clone()).collect()
    }

    fn has_batch(&self) -> bool {
        self.0.iter().any(|item| item.media == Media::Batch)
    }

    /// Keep explicit tail and pair roles visible even if inputs are absent.
    /// Auto mode may only resolve when the entire selection is ready.
    pub fn mode<'a>(&self, settings: &'a Settings) -> Result<&'a str, Error> {
        let provider = settings.provider()?;
        if let Some(mode) = settings.mode.as_deref().filter(|m| *m != "auto") {
            return match provider {
                Provider::Grok => Err(Error::GrokOptions),
                Provider::MiniMax if MINIMAX_MODES.contains(&mode) => Ok(mode),
                Provider::MiniMax => Err(Error::Mode),
            };
        }
        if self.has_batch() {
            return Err(Error::UnexpandedBatch);
        }
        let mut images = 0;
        let mut audio = 0;
        for item in &self.0 {
            match item.media {
                Media::Image(_) => images += 1,
                Media::Audio(_) => audio += 1,
                Media::Video => return Err(Error::ReferenceVideo),
                Media::Pending => return Err(Error::PendingSlot),
                Media::Missing => return Err(Error::MissingSlot),
                Media::Batch => return Err(Error::UnexpandedBatch),
            }
        }
        if provider == Provider::Grok && (images > 1 || audio > 0) {
            return Err(Error::GrokMedia);
        }
        if images > 9 || audio > 3 {
            return Err(Error::MediaLimit);
        }
        Ok(match (images, audio) {
            (0, 0) => "t2va",
            (1, 0) => "i2va",
            (2, 0) => "fl2va",
            _ => "ref2va",
        })
    }

    /// Includes empty positions for an explicitly selected frame mode.
    pub fn frame_roles(&self, settings: &Settings) -> &'static [&'static str] {
        match self.mode(settings) {
            Ok("fl2va") => &["首帧", "尾帧"],
            Ok("i2va") => &["首帧"],
            Ok("l2va") => &["尾帧"],
            _ => &[],
        }
    }

    pub fn swap_frames(&self, settings: &Settings, state: EditState) -> Result<Vec<Slot>, Error> {
        state.check()?;
        if self.mode(settings)? != "fl2va"
            || self.0.len() != 2
            || !self
                .0
                .iter()
                .all(|item| matches!(item.media, Media::Image(_)))
        {
            return Err(Error::FramePair);
        }
        self.move_slot(0, 1, state)
    }

    pub fn move_slot(&self, from: usize, to: usize, state: EditState) -> Result<Vec<Slot>, Error> {
        state.check()?;
        if self.has_batch() {
            return Err(Error::UnexpandedBatch);
        }
        if from >= self.0.len() || to >= self.0.len() {
            return Err(Error::Slot);
        }
        let mut slots = self.order();
        let slot = slots.remove(from);
        slots.insert(to, slot);
        Ok(slots)
    }

    pub fn remove_missing(&self, index: usize, state: EditState) -> Result<Vec<Slot>, Error> {
        state.check()?;
        if self.has_batch() {
            return Err(Error::UnexpandedBatch);
        }
        if self.0.get(index).is_none_or(|v| v.media != Media::Missing) {
            return Err(Error::Slot);
        }
        let mut slots = self.order();
        slots.remove(index);
        Ok(slots)
    }
}
