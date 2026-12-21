use super::*;
use crate::timeline::{AUDIO_SAMPLE_RATE, FrameRate, Segment};
use std::cell::Cell;

mod containers;

fn packet(rate: u32, channels: u16, start_time: f64, values: &[f32]) -> DecodedAudio {
    DecodedAudio {
        data: values.to_vec(),
        channels,
        sample_rate: rate,
        start_time,
    }
}

fn left(data: &[f32]) -> Vec<f32> {
    data.iter().step_by(2).copied().collect()
}

#[test]
fn gains_match_the_three_choices_and_restore_without_music() {
    assert_eq!(ClipSound::default(), ClipSound::Quiet);
    assert_eq!(
        ClipSound::Normal.gains(),
        Gains {
            clip: 1.0,
            music: 0.3
        }
    );
    assert_eq!(
        ClipSound::Quiet.gains(),
        Gains {
            clip: 0.3,
            music: 0.7
        }
    );
    assert_eq!(
        ClipSound::Off.gains(),
        Gains {
            clip: 0.0,
            music: 0.9
        }
    );
    assert_eq!(
        Gains::default(),
        Gains {
            clip: 1.0,
            music: 0.0
        }
    );
}

#[test]
fn mixes_speaker_layouts_and_skips_lfe() {
    assert_eq!(mix_to_stereo(&[0.5]), Ok([0.5, 0.5]));
    assert_eq!(mix_to_stereo(&[1.0, 0.5]), Ok([1.0, 0.5]));
    assert_eq!(mix_to_stereo(&[1.0, 0.5, 0.25]), Ok([1.0, 0.5]));
    assert_eq!(mix_to_stereo(&[0.25, 0.75, 0.75, 1.0]), Ok([0.5, 0.875]));
    let frame = [0.25, 0.5, 0.125, 1.0, 0.375, 0.625];
    let c = std::f64::consts::FRAC_1_SQRT_2;
    assert_eq!(mix_to_stereo(&frame), Ok([0.25 + c * 0.5, 0.5 + c * 0.75]));
    assert!(mix_to_stereo(&[]).is_err());
    assert!(mix_to_stereo(&[f32::INFINITY]).is_err());
}

#[test]
fn emits_contiguous_blocks_and_silence_with_a_partial_tail_once() {
    let mut chunks = vec![];
    let mut output = vec![];
    let mut pcm = PcmAssembler::new(10, 4, |chunk| {
        chunks.push((chunk.first_frame, chunk.frame_count()));
        output.extend_from_slice(chunk.data);
        Ok(())
    })
    .unwrap();
    let decoded = packet(10, 1, 0.5, &[1.0; 3]);
    pcm.add(&decoded, 0..100).unwrap();
    pcm.finish(10).unwrap();
    pcm.finish(100).unwrap();
    assert_eq!(pcm.add(&decoded, 0..1), Err(SoundError::Finished));
    assert_eq!(chunks, [(0, 4), (4, 4), (8, 2)]);
    assert_eq!(left(&output), [0., 0., 0., 0., 0., 1., 1., 1., 0., 0.]);
    assert!(output.as_chunks::<2>().0.iter().all(|f| f[0] == f[1]));
}

#[test]
fn clips_the_sample_window_and_never_rewrites_already_emitted_audio() {
    let mut output = vec![];
    let mut pcm = PcmAssembler::new(10, 2, |chunk| {
        output.extend_from_slice(chunk.data);
        Ok(())
    })
    .unwrap();
    pcm.add(&packet(10, 2, 0.0, &[1.; 20]), 2..6).unwrap();
    pcm.add(&packet(10, 1, 0.0, &[0.5; 10]), 0..6).unwrap();
    pcm.finish(8).unwrap();
    assert_eq!(left(&output), [0., 0., 1., 1., 0.5, 0.5, 0., 0.]);
}

#[test]
fn linearly_interpolates_on_the_film_clock() {
    let mut output = vec![];
    let mut pcm = PcmAssembler::new(4, 3, |chunk| {
        output.extend_from_slice(chunk.data);
        Ok(())
    })
    .unwrap();
    pcm.add(&packet(2, 1, 0.0, &[0., 1.]), 0..4).unwrap();
    pcm.finish(4).unwrap();
    assert_eq!(left(&output), [0., 0.5, 1., 1.]);
}

#[test]
fn two_rates_have_no_gap_or_overlap_at_a_picture_cut() {
    let mut output = vec![];
    let mut pcm = PcmAssembler::new(AUDIO_SAMPLE_RATE, 257, |chunk| {
        output.extend_from_slice(chunk.data);
        Ok(())
    })
    .unwrap();
    pcm.add(&packet(44_100, 2, 0.0, &vec![0.25; 88_200]), 0..48_000)
        .unwrap();
    pcm.add(&packet(24_000, 1, 1.0, &vec![0.5; 24_000]), 48_000..96_000)
        .unwrap();
    pcm.finish(96_000).unwrap();
    assert_eq!(output.len(), 192_000);
    assert!(output[..96_000].iter().all(|&s| s == 0.25));
    assert!(output[96_000..].iter().all(|&s| s == 0.5));
}

#[test]
fn maps_trimmed_original_audio_and_fades_to_the_picture_clock() {
    let segment = Segment {
        clip_index: 0,
        source_start: 0.5,
        source_end: 0.615,
        first_frame: 1,
        frame_count: 3,
        frame_rate: FrameRate::Fps25,
        fade_in_frames: 1,
        fade_out_frames: 1,
        caption: String::new(),
        has_audio: true,
    };
    let mut output = vec![];
    let mut pcm = PcmAssembler::new(AUDIO_SAMPLE_RATE, 220, |chunk| {
        output.extend_from_slice(chunk.data);
        Ok(())
    })
    .unwrap();
    let decoded = packet(24_000, 1, 0.4, &vec![1.; 7_200]);
    pcm.add_segment(&decoded, &segment, ClipSound::Quiet.gains().clip)
        .unwrap();
    pcm.finish(8_000).unwrap();
    let samples = left(&output);
    assert!(samples[..=1920].iter().all(|&s| s == 0.0));
    assert_eq!(samples[2880], 0.15);
    assert_eq!(samples[3840], 0.3);
    assert_eq!(samples[6720], 0.15);
    assert!(samples[7440..].iter().all(|&s| s == 0.0));
}

#[test]
fn rejects_invalid_buffers_and_propagates_encoder_failures_once() {
    assert!(PcmAssembler::new(10, 0, |_| Ok(())).is_err());
    assert!(PcmAssembler::new(0, 4, |_| Ok(())).is_err());
    assert!(PcmAssembler::new(10, usize::MAX, |_| Ok(())).is_err());
    let mut count = 0;
    let mut pcm = PcmAssembler::new(10, 2, |_| {
        count += 1;
        Err(SoundError::Output)
    })
    .unwrap();
    for invalid in [
        packet(10, 0, 0.0, &[1.]),
        packet(10, 2, 0.0, &[1.]),
        packet(0, 1, 0.0, &[1.]),
        packet(10, 1, f64::NAN, &[1.]),
        packet(10, 1, 0.0, &[f32::NAN]),
        packet(10, 1, 0.0, &[]),
    ] {
        assert_eq!(pcm.add(&invalid, 0..2), Err(SoundError::InvalidAudio));
    }
    assert_eq!(pcm.finish(u64::MAX), Err(SoundError::InvalidWindow));
    assert_eq!(pcm.finish(10), Err(SoundError::Output));
    assert_eq!(pcm.finish(10), Err(SoundError::Output));
    assert_eq!(
        pcm.add(&packet(10, 1, 0.0, &[1.]), 0..2),
        Err(SoundError::Finished)
    );
    assert_eq!(count, 1);
}

struct Song<'a> {
    duration: f64,
    rate: u32,
    samples: &'a [f32],
    piece: usize,
    next: usize,
    passes: &'a Cell<u32>,
}

impl MusicSource for Song<'_> {
    fn duration_seconds(&self) -> f64 {
        self.duration
    }
    fn next_packet(&mut self) -> Result<Option<DecodedAudio>, SoundError> {
        if self.next == 0 {
            self.passes.set(self.passes.get() + 1);
        }
        if self.next == self.samples.len() {
            return Ok(None);
        }
        let from = self.next;
        self.next = self.samples.len().min(from + self.piece);
        Ok(Some(packet(
            self.rate,
            1,
            from as f64 / f64::from(self.rate),
            &self.samples[from..self.next],
        )))
    }
    fn rewind(&mut self) -> Result<(), SoundError> {
        self.next = 0;
        Ok(())
    }
}

fn song<'a>(samples: &'a [f32], rate: u32, piece: usize, passes: &'a Cell<u32>) -> Song<'a> {
    Song {
        duration: samples.len() as f64 / f64::from(rate),
        samples,
        rate,
        piece,
        next: 0,
        passes,
    }
}

fn mix(
    mut mixer: MusicMixer<impl MusicSource>,
    total: usize,
    size: usize,
    original: f32,
) -> Vec<f32> {
    let mut output = vec![original; total * 2];
    for (i, data) in output.chunks_mut(size * 2).enumerate() {
        mixer
            .mix_into(PcmChunk {
                first_frame: (i * size) as u64,
                data,
            })
            .unwrap();
    }
    assert!(output.as_chunks::<2>().0.iter().all(|f| f[0] == f[1]));
    left(&output)
}

#[test]
fn fades_over_the_last_frames_regardless_of_output_block_size() {
    for size in [1, 3, 4, 10] {
        let passes = Cell::new(0);
        let source = song(&[1.; 20], 10, 3, &passes);
        let mixer = MusicMixer::with_format(source, 10, 10, 0.5, 4).unwrap();
        assert_eq!(
            mix(mixer, 10, size, 0.0),
            [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.375, 0.25, 0.125]
        );
        assert_eq!(passes.get(), 1);
    }
}

#[test]
fn loops_only_until_the_film_ends_and_trims_decoder_overrun() {
    let passes = Cell::new(0);
    let mut source = song(&[1., 0.5, 0., -1., -0.8], 10, 2, &passes);
    source.duration = 0.4;
    let mixer = MusicMixer::with_format(source, 10, 10, 1.0, 1).unwrap();
    assert_eq!(
        mix(mixer, 10, 3, 0.0),
        [1., 0.5, 0., -1., 1., 0.5, 0., -1., 1., 0.5]
    );
    assert_eq!(passes.get(), 3);
}

#[test]
fn fractional_loop_period_does_not_accumulate_drift() {
    let passes = Cell::new(0);
    let source = song(&[1.], 4, 1, &passes);
    let mixer = MusicMixer::with_format(source, 10, 100, 1.0, 0).unwrap();
    assert_eq!(mix(mixer, 100, 7, 0.0), [1.; 100]);
    assert_eq!(passes.get(), 40);
}

#[test]
fn resamples_and_clips_both_polarities() {
    let passes = Cell::new(0);
    for sign in [1., -1.] {
        let samples = [0., sign];
        let source = song(&samples, 4, 2, &passes);
        let mixer = MusicMixer::with_format(source, 8, 4, 1.0, 0).unwrap();
        assert_eq!(
            mix(mixer, 4, 1, 0.75 * sign),
            [0.75 * sign, sign, sign, sign]
        );
    }
}

#[test]
fn skips_empty_subframe_or_muted_music_without_spinning() {
    for (duration, gain, reads) in [
        (0., 1., 0),
        (0.01, 1., 0),
        (f64::NAN, 1., 0),
        (1., 0., 0),
        (1., 1., 1),
    ] {
        let passes = Cell::new(0);
        let mut source = song(&[], 10, 2, &passes);
        source.duration = duration;
        let mixer = MusicMixer::with_format(source, 10, 100, gain, 2).unwrap();
        assert_eq!(mix(mixer, 100, 3, 0.25), [0.25; 100]);
        assert_eq!(passes.get(), reads);
    }
}

#[test]
fn rejects_malformed_mix_settings_and_non_contiguous_blocks_before_decoding() {
    let passes = Cell::new(0);
    for gain in [f64::NAN, -1., 1.1] {
        assert!(MusicMixer::new(song(&[1.], 10, 1, &passes), 4, gain).is_err());
    }
    let mut mixer = MusicMixer::new(song(&[1.], 10, 1, &passes), 4, 1.0).unwrap();
    for (first_frame, len) in [(2, 2), (0, 3), (0, 10)] {
        assert_eq!(
            mixer.mix_into(PcmChunk {
                first_frame,
                data: &mut vec![0.; len]
            }),
            Err(SoundError::InvalidWindow)
        );
    }
    assert_eq!(passes.get(), 0);
}

#[test]
fn leaves_gaps_silent_and_stops_a_failed_music_decoder() {
    struct Packets(std::vec::IntoIter<Result<DecodedAudio, SoundError>>);
    impl MusicSource for Packets {
        fn duration_seconds(&self) -> f64 {
            1.0
        }

        fn next_packet(&mut self) -> Result<Option<DecodedAudio>, SoundError> {
            self.0.next().transpose()
        }

        fn rewind(&mut self) -> Result<(), SoundError> {
            panic!("a short film must not rewind")
        }
    }

    let source = Packets(
        vec![
            Ok(packet(10, 1, 0.1, &[0.5; 2])),
            Ok(packet(10, 1, 0.4, &[-0.25])),
            Err(SoundError::Unreadable),
        ]
        .into_iter(),
    );
    let mut mixer = MusicMixer::with_format(source, 10, 8, 1.0, 0).unwrap();
    let mut samples = [0.25; 10];
    mixer
        .mix_into(PcmChunk {
            first_frame: 0,
            data: &mut samples,
        })
        .unwrap();
    assert_eq!(left(&samples), [0.25, 0.75, 0.75, 0.25, 0.0]);
    let mut next = [0.25; 6];
    assert_eq!(
        mixer.mix_into(PcmChunk {
            first_frame: 5,
            data: &mut next
        }),
        Err(SoundError::Unreadable)
    );
    assert_eq!(next, [0.25; 6]);
}

#[test]
fn composes_short_film_with_the_default_two_second_music_fade() {
    let passes = Cell::new(0);
    let gains = ClipSound::Quiet.gains();
    let mut mixer = MusicMixer::new(song(&[1.; 10], 10, 3, &passes), 48_000, gains.music).unwrap();
    let mut output = vec![];
    let mut pcm = PcmAssembler::new(AUDIO_SAMPLE_RATE, 1024, |chunk| {
        let PcmChunk { first_frame, data } = chunk;
        mixer.mix_into(PcmChunk { first_frame, data })?;
        output.extend_from_slice(data);
        Ok(())
    })
    .unwrap();
    pcm.add(
        &packet(24_000, 1, 0.0, &vec![gains.clip as f32; 24_000]),
        0..48_000,
    )
    .unwrap();
    pcm.finish(48_000).unwrap();
    assert!((output[0] - 0.65).abs() < 1e-6);
    assert!((output[48_000] - 0.475).abs() < 1e-6);
    assert!((output[95_999] - 0.300_007_3).abs() < 1e-6);
    assert_eq!(passes.get(), 1);
}
