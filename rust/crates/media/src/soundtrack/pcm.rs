use super::SoundError;
use crate::timeline::{AUDIO_CHANNELS, AUDIO_SAMPLE_RATE, MAX_DURATION_SECONDS, Segment};
use std::ops::Range;

pub(super) const CHANNELS: usize = AUDIO_CHANNELS as usize;

pub(super) fn check_length(rate: u32, frames: u64) -> Result<(), SoundError> {
    // Never expand a bad decoder clock into more work than a full film.
    if rate == 0
        || frames > u64::from(rate.min(AUDIO_SAMPLE_RATE)) * u64::from(MAX_DURATION_SECONDS)
    {
        return Err(SoundError::InvalidWindow);
    }
    Ok(())
}

/// One interleaved decoder packet. Time is measured in seconds on the source
/// clock for `add_segment`, on the film clock for `add`, and from the start
/// of the song for `MusicSource`. Frame count is derived from the sample data.
pub struct DecodedAudio {
    pub data: Vec<f32>,
    pub channels: u16,
    pub sample_rate: u32,
    pub start_time: f64,
}

impl DecodedAudio {
    pub(super) fn validate(&self) -> Result<(), SoundError> {
        if self.channels == 0
            || self.sample_rate == 0
            || !self.start_time.is_finite()
            || self.data.is_empty()
            || !self.data.len().is_multiple_of(usize::from(self.channels))
            || !self.data.iter().all(|s| s.is_finite())
        {
            return Err(SoundError::InvalidAudio);
        }
        Ok(())
    }

    fn frames(&self) -> usize {
        self.data.len() / usize::from(self.channels)
    }

    pub(super) fn span(&self, start: f64, rate: u32) -> Range<u64> {
        let end = start + self.frames() as f64 / f64::from(self.sample_rate);
        frame_at(start, rate)..frame_at(end, rate)
    }

    fn stereo(&self, frame: usize) -> [f64; CHANNELS] {
        let width = usize::from(self.channels);
        downmix(&self.data[frame * width..(frame + 1) * width])
    }

    pub(super) fn sample(&self, seconds: f64) -> [f64; CHANNELS] {
        let position = (seconds * f64::from(self.sample_rate)).max(0.0);
        let lower = (position as usize).min(self.frames() - 1);
        let upper = (lower + 1).min(self.frames() - 1);
        let fraction = (position - lower as f64).min(1.0);
        let a = self.stereo(lower);
        let b = self.stereo(upper);
        std::array::from_fn(|ch| a[ch] + fraction * (b[ch] - a[ch]))
    }
}

// Rounding a timestamp that is only a few ulps past an integer must not
// introduce a single silent sample at a cut.
fn frame_at(seconds: f64, sample_rate: u32) -> u64 {
    (seconds * f64::from(sample_rate) - 1e-6).ceil() as u64
}

/// Downmix one complete, interleaved speaker frame. The 5.1 LFE channel
/// is excluded to match the browser's stereo speaker layout.
pub fn mix_to_stereo(frame: &[f32]) -> Result<[f64; CHANNELS], SoundError> {
    if frame.is_empty() || !frame.iter().all(|s| s.is_finite()) {
        return Err(SoundError::InvalidAudio);
    }
    Ok(downmix(frame))
}

fn downmix(frame: &[f32]) -> [f64; CHANNELS] {
    let at = |channel: usize| f64::from(frame[channel]);
    std::array::from_fn(|ch| match frame.len() {
        1 => at(0),
        4 => (at(ch) + at(ch + 2)) * 0.5,
        6 => at(ch) + std::f64::consts::FRAC_1_SQRT_2 * (at(2) + at(ch + 4)),
        _ => at(ch),
    })
}

/// A callback borrows this stereo slice until the encoder accepts it.
pub struct PcmChunk<'a> {
    pub first_frame: u64,
    pub data: &'a mut [f32],
}

impl PcmChunk<'_> {
    pub fn frame_count(&self) -> usize {
        self.data.len() / CHANNELS
    }
}

/// Keeps at most one output chunk. A full chunk stays mutable until the next
/// frame is needed, allowing a later packet to replace its overlapping tail.
pub struct PcmAssembler<F> {
    rate: u32,
    first: u64,
    buffer: Vec<f32>,
    emit: F,
    completion: Option<Result<(), SoundError>>,
}

impl<F: FnMut(PcmChunk<'_>) -> Result<(), SoundError>> PcmAssembler<F> {
    pub fn new(rate: u32, chunk_frames: usize, emit: F) -> Result<Self, SoundError> {
        // The composition pipeline normally emits one second at a time.
        if rate == 0 || chunk_frames == 0 || chunk_frames > AUDIO_SAMPLE_RATE as usize {
            return Err(SoundError::InvalidAudio);
        }
        Ok(Self {
            rate,
            first: 0,
            buffer: vec![0.0; chunk_frames * CHANNELS],
            emit,
            completion: None,
        })
    }

    pub fn add(&mut self, packet: &DecodedAudio, window: Range<u64>) -> Result<(), SoundError> {
        self.place(packet, packet.start_time, window, |_| 1.0)
    }

    /// Map source timestamps onto the same 48 kHz clock as the picture.
    /// Source trim and film cut are both exclusive upper bounds.
    pub fn add_segment(
        &mut self,
        packet: &DecodedAudio,
        segment: &Segment,
        clip_gain: f64,
    ) -> Result<(), SoundError> {
        if self.completion.is_some() {
            return Err(SoundError::Finished);
        }
        if !(0.0..=1.0).contains(&clip_gain) || self.rate != AUDIO_SAMPLE_RATE {
            return Err(SoundError::InvalidAudio);
        }
        if !segment.has_audio || clip_gain == 0.0 {
            return Ok(());
        }
        if !segment.source_start.is_finite()
            || !segment.source_end.is_finite()
            || segment.source_end <= segment.source_start
        {
            return Err(SoundError::InvalidWindow);
        }
        let window = segment.audio_window();
        let start = window.start;
        let time = (packet.start_time - segment.source_start) + start as f64 / f64::from(self.rate);
        self.place(packet, time, window, |frame| {
            clip_gain * segment.audio_level(frame - start)
        })
    }

    fn place(
        &mut self,
        packet: &DecodedAudio,
        start: f64,
        window: Range<u64>,
        gain: impl Fn(u64) -> f64,
    ) -> Result<(), SoundError> {
        if self.completion.is_some() {
            return Err(SoundError::Finished);
        }
        packet.validate()?;
        if window.start > window.end || !start.is_finite() {
            return Err(SoundError::InvalidWindow);
        }
        let span = packet.span(start, self.rate);
        let first = span.start.max(window.start).max(self.first);
        let end = span.end.min(window.end);
        if first >= end {
            return Ok(());
        }
        check_length(self.rate, end)?;
        let capacity = self.buffer.len() / CHANNELS;
        for frame in first..end {
            while frame >= self.first + capacity as u64 {
                self.flush(capacity)?;
            }
            let stereo = packet.sample(frame as f64 / f64::from(self.rate) - start);
            let offset = (frame - self.first) as usize * CHANNELS;
            let level = gain(frame);
            for (ch, sample) in stereo.into_iter().enumerate() {
                let value = (level * sample) as f32;
                if !value.is_finite() {
                    return Err(SoundError::InvalidAudio);
                }
                self.buffer[offset + ch] = value;
            }
        }
        Ok(())
    }

    fn flush(&mut self, count: usize) -> Result<(), SoundError> {
        let result = (self.emit)(PcmChunk {
            first_frame: self.first,
            data: &mut self.buffer[..count * CHANNELS],
        });
        if let Err(error) = result {
            // A failed encoder may already have consumed part of this block.
            self.completion = Some(Err(error));
            return Err(error);
        }
        self.first += count as u64;
        self.buffer.fill(0.0);
        Ok(())
    }

    pub fn finish(&mut self, total_frames: u64) -> Result<(), SoundError> {
        if let Some(result) = self.completion {
            return result;
        }
        check_length(self.rate, total_frames)?;
        if total_frames < self.first {
            return Err(SoundError::InvalidWindow);
        }
        let capacity = self.buffer.len() / CHANNELS;
        while self.first < total_frames {
            self.flush((total_frames - self.first).min(capacity as u64) as usize)?;
        }
        self.completion = Some(Ok(()));
        Ok(())
    }
}
