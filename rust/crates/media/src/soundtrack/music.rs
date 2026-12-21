use super::pcm::{CHANNELS, check_length};
use super::{DecodedAudio, PcmChunk, SoundError};
use crate::timeline::AUDIO_SAMPLE_RATE;
use std::ops::Range;

/// A decoder must supply monotonically increasing timestamps relative to the
/// first playable instant. Reopening/rewinding is only needed for short songs.
pub trait MusicSource {
    fn duration_seconds(&self) -> f64;
    fn next_packet(&mut self) -> Result<Option<DecodedAudio>, SoundError>;
    fn rewind(&mut self) -> Result<(), SoundError>;
}

pub struct MusicMixer<S> {
    source: S,
    rate: u32,
    total: u64,
    gain: f64,
    fade: u64,
    next: u64,
    pass: u64,
    period: f64,
    window: Range<u64>,
    packet: Option<DecodedAudio>,
    span: Range<u64>,
    at_end: bool,
    silent: bool,
}

impl<S: MusicSource> MusicMixer<S> {
    /// The film uses 48 kHz stereo with two seconds of music fade-out.
    pub fn new(source: S, total_frames: u64, gain: f64) -> Result<Self, SoundError> {
        Self::with_format(
            source,
            AUDIO_SAMPLE_RATE,
            total_frames,
            gain,
            2 * u64::from(AUDIO_SAMPLE_RATE),
        )
    }

    pub fn with_format(
        source: S,
        sample_rate: u32,
        total_frames: u64,
        gain: f64,
        fade_frames: u64,
    ) -> Result<Self, SoundError> {
        check_length(sample_rate, total_frames)?;
        if !(0.0..=1.0).contains(&gain) {
            return Err(SoundError::InvalidAudio);
        }
        let period = source.duration_seconds() * f64::from(sample_rate);
        Ok(Self {
            source,
            rate: sample_rate,
            total: total_frames,
            gain,
            fade: fade_frames,
            next: 0,
            pass: 0,
            period,
            window: 0..period.round() as u64,
            packet: None,
            span: 0..0,
            at_end: false,
            silent: gain == 0.0 || !period.is_finite() || period < 1.0,
        })
    }

    /// Mix into consecutive stereo chunks after applying the original clip
    /// gain to the assembler. The music source retains just one decoded packet.
    pub fn mix_into(&mut self, chunk: PcmChunk<'_>) -> Result<(), SoundError> {
        if chunk.first_frame != self.next
            || !chunk.data.len().is_multiple_of(CHANNELS)
            || chunk.frame_count() as u64 > self.total - self.next
        {
            return Err(SoundError::InvalidWindow);
        }
        if !chunk.data.iter().all(|s| s.is_finite()) {
            return Err(SoundError::InvalidAudio);
        }
        for target in chunk.data.as_chunks_mut::<CHANNELS>().0 {
            let frame = self.next;
            if !self.silent
                && let Some(stereo) = self.music_at(frame)?
            {
                let left = self.total - frame;
                let level = if left >= self.fade {
                    self.gain
                } else {
                    self.gain * left as f64 / self.fade as f64
                };
                for (sample, song) in target.iter_mut().zip(stereo) {
                    *sample = (f64::from(*sample) + level * song).clamp(-1.0, 1.0) as f32;
                }
            }
            self.next += 1;
        }
        Ok(())
    }

    fn music_at(&mut self, frame: u64) -> Result<Option<[f64; CHANNELS]>, SoundError> {
        if frame >= self.window.end {
            self.source.rewind()?;
            self.pass += 1;
            // Round each absolute boundary, not the duration of each pass:
            // a fraction of a sample per pass would otherwise turn into drift.
            self.window = self.window.end..((self.pass + 1) as f64 * self.period).round() as u64;
            self.packet = None;
            self.at_end = false;
        }
        let local = frame - self.window.start;
        while !self.at_end {
            if let Some(packet) = &self.packet {
                if local < self.span.start {
                    return Ok(None);
                }
                if local < self.span.end {
                    return Ok(Some(
                        packet.sample(local as f64 / f64::from(self.rate) - packet.start_time),
                    ));
                }
            }
            let Some(packet) = self.source.next_packet()? else {
                // No decoded data in an entire pass: never retry an empty track.
                self.silent = self.packet.is_none();
                self.at_end = true;
                self.packet = None;
                break;
            };
            packet.validate()?;
            if self
                .packet
                .as_ref()
                .is_some_and(|prev| prev.start_time >= packet.start_time)
            {
                return Err(SoundError::InvalidWindow);
            }
            self.span = packet.span(packet.start_time, self.rate);
            self.packet = Some(packet);
        }
        Ok(None)
    }
}
