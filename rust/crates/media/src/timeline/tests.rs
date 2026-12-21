use super::*;
use image::{Rgba, RgbaImage};

fn clip(end: f64) -> Clip {
    Clip {
        end,
        ..Clip::default()
    }
}

fn landscape() -> Options {
    Options {
        aspect: Aspect::Landscape,
        frame_rate: FrameRate::Fps30,
        ..Options::default()
    }
}

#[test]
fn editor_trim_choices_and_restoration_keep_one_second_without_affecting_the_render_cutoff() {
    let mut trim = Trim::default();
    assert_eq!(trim.choices(Side::Start, 6.0), TRIM_CHOICES);
    assert_eq!(trim.choices(Side::End, 3.0), [0.0, 0.5, 1.0, 1.5, 2.0]);
    assert!(trim.set(Side::End, 2.5, 0.5));
    assert_eq!(trim.choices(Side::Start, 2.5), [0.0, 0.5, 1.0]);
    assert!(!trim.set(Side::Start, 2.5, 1.5));
    assert!(!trim.set(Side::Start, 2.5, 0.7));
    assert!(trim.set(Side::Start, 2.5, 1.0));
    assert!(!trim.set(Side::Start, 2.5, 1.0));
    assert_eq!(trim.remaining(2.5), 1.0);
    assert_eq!(Trim::restore(2.5, trim.start, trim.end), trim);
    assert_eq!(Trim::restore(2.4, trim.start, trim.end), Trim::default());
    assert_eq!(
        Trim::restore(6.0, f64::NAN, 0.5),
        Trim {
            start: 0.0,
            end: 0.5
        }
    );
    assert_eq!(
        Trim {
            start: 0.0,
            end: 2.0
        }
        .choices(Side::End, 1.0),
        [0.0, 2.0]
    );
    assert!(Plan::build(&[clip(0.2)], landscape()).is_ok());
}

#[test]
fn preserves_nonzero_source_clocks_skips_hidden_preroll_and_rounds_to_whole_frames() {
    let segments = [
        clip(5.0),
        Clip {
            caption: "  第二段\r\n  字幕  ".into(),
            ..clip(6.04)
        },
        Clip {
            start: 0.02,
            trim_start: 0.5,
            trim_end: 0.5,
            ..clip(3.0)
        },
    ];
    let plan = Plan::build(&segments, landscape()).unwrap();
    assert_eq!(
        (plan.width, plan.height, plan.frame_count, plan.duration),
        (1280, 720, 390, 13.0)
    );
    let cuts: Vec<_> = plan
        .segments
        .iter()
        .map(|s| (s.first_frame, s.frame_count))
        .collect();
    assert_eq!(cuts, [(0, 150), (150, 181), (331, 59)]);
    assert_eq!(plan.segments[1].caption, "第二段\n字幕");
    assert_eq!(plan.frame(331).unwrap().source_seconds, 0.52);
    assert!(plan.frame(389).unwrap().source_seconds < 2.5);
    assert!(plan.frame(390).is_none());
    assert_eq!(plan.frame(150).unwrap().clip_index, 1);
    let starts = [
        Clip {
            start: -0.25,
            ..clip(1.0)
        },
        Clip {
            start: -0.5,
            trim_start: 0.5,
            ..clip(2.0)
        },
        Clip {
            start: 0.5,
            ..clip(2.0)
        },
    ];
    let plan = Plan::build(&starts, landscape()).unwrap();
    assert_eq!(
        plan.segments
            .iter()
            .map(|s| (s.source_start, s.frame_count))
            .collect::<Vec<_>>(),
        [(0.0, 30), (0.5, 45), (0.5, 45)]
    );
}

#[test]
fn overlong_message_includes_all_clips_and_rounds_up_a_single_extra_frame() {
    let error = Plan::build(
        &[clip(600.0), clip(1.0), clip(4.0 + 1.0 / 30.0)],
        landscape(),
    )
    .unwrap_err();
    assert_eq!(error, Error::TooLong(606));
    assert_eq!(error.to_string(), "成片最长 10 分钟，现在是 10 分 6 秒");
    let full = vec![clip(12.0); 50];
    assert_eq!(Plan::build(&full, landscape()).unwrap().frame_count, 18_000);
}

#[test]
fn all_output_specs_keep_even_edges_strict_timestamps_and_matching_stereo_windows() {
    for (resolution, short, long) in [
        (Resolution::P480, 480, 854),
        (Resolution::P720, 720, 1280),
        (Resolution::P1080, 1080, 1920),
    ] {
        for (aspect, size) in [
            (Aspect::Landscape, (long, short)),
            (Aspect::Portrait, (short, long)),
            (Aspect::Square, (short, short)),
        ] {
            for frame_rate in [FrameRate::Fps24, FrameRate::Fps25, FrameRate::Fps30] {
                for fit in [Fit::Cover, Fit::Contain] {
                    let options = Options {
                        resolution,
                        aspect,
                        frame_rate,
                        fit,
                        ..Options::default()
                    };
                    assert_eq!(options.output_size(), size);
                    let plan = Plan::build(
                        &[
                            Clip {
                                start: 1.0,
                                trim_start: 0.25,
                                has_audio: true,
                                ..clip(2.0)
                            },
                            clip(1.0),
                        ],
                        options,
                    )
                    .unwrap();
                    let step = frame_rate.samples_per_frame();
                    assert_eq!(step * frame_rate.fps(), AUDIO_SAMPLE_RATE);
                    assert_eq!(
                        plan.segments[0].audio_window().end,
                        plan.segments[1].audio_window().start
                    );
                    assert_eq!(plan.segments[1].audio_window().end, plan.audio_frames());
                    assert_eq!(plan.frame(0).unwrap().source_seconds, 1.25);
                    for i in 0..plan.frame_count {
                        let frame = plan.frame(i).unwrap();
                        assert_eq!(frame.index, i);
                        assert!(frame.source_seconds < plan.segments[frame.clip_index].source_end);
                        assert_eq!(
                            frame.output_seconds,
                            f64::from(i) / f64::from(frame_rate.fps())
                        );
                        if i > 0 {
                            assert!(
                                frame.output_seconds > plan.frame(i - 1).unwrap().output_seconds
                            );
                        }
                    }
                    if frame_rate == FrameRate::Fps24 {
                        assert_eq!(plan.segments[0].frame_count, 18);
                        assert_eq!(plan.frame(17).unwrap().source_seconds, 1.25 + 17.0 / 24.0);
                    }
                    assert_eq!(plan.needs_audio(1.0, None), Ok(true));
                    assert_eq!(plan.needs_audio(0.0, None), Ok(false));
                    assert_eq!(plan.needs_audio(0.0, Some(0.7)), Ok(true));
                }
            }
        }
    }
}

#[test]
fn transitions_reserve_clear_frames_and_apply_the_same_curve_to_sound_and_picture() {
    let clips = [clip(5.0), clip(0.6), clip(3.0)];
    for (transition, fade_out, pairs) in [
        (Transition::Cut, false, [(0, 0), (0, 0), (0, 0)]),
        (Transition::Fade, false, [(0, 12), (6, 6), (12, 0)]),
        (Transition::Cut, true, [(0, 0), (0, 0), (0, 30)]),
        (Transition::Fade, true, [(0, 12), (6, 6), (12, 30)]),
    ] {
        let plan = Plan::build(
            &clips,
            Options {
                transition,
                fade_out,
                ..landscape()
            },
        )
        .unwrap();
        assert_eq!(
            plan.segments
                .iter()
                .map(|s| (s.fade_in_frames, s.fade_out_frames))
                .collect::<Vec<_>>(),
            pairs
        );
        for segment in &plan.segments {
            for local in 0..segment.frame_count {
                let midpoint = u64::from(local) * 1600 + 800;
                assert_eq!(
                    segment.audio_level(midpoint),
                    segment.frame(local).unwrap().level
                );
            }
            assert_eq!(
                segment.audio_level(u64::from(segment.frame_count) * 1600),
                0.0
            );
        }
    }
    let short = Plan::build(
        &[clip(1.0)],
        Options {
            fade_out: true,
            ..landscape()
        },
    )
    .unwrap();
    let segment = &short.segments[0];
    assert_eq!(segment.fade_out_frames, 15);
    assert_eq!(segment.fade_level(22.5), 0.5);
    assert_eq!(segment.fade_level(30.0), 0.0);
    assert_eq!(segment.fade_level(f64::NAN), 0.0);
    let padded = Plan::build(&[clip(1.02)], landscape()).unwrap();
    assert_eq!(padded.segments[0].audio_level(48_960), 0.0);
}

#[test]
fn rejects_invalid_source_intervals_before_any_frame_or_huge_allocation() {
    let build = |clips: &[Clip]| Plan::build(clips, landscape());
    assert_eq!(build(&[]), Err(Error::Empty));
    assert_eq!(build(&vec![clip(1.0); 51]), Err(Error::TooMany));
    assert!(build(&vec![clip(12.0); 50]).is_ok());
    assert_eq!(build(&[clip(300.0), clip(300.0)]).unwrap().duration, 600.0);
    assert_eq!(
        build(&[clip(300.0), clip(300.1)]).unwrap_err().to_string(),
        "成片最长 10 分钟，现在是 10 分 1 秒"
    );
    assert_eq!(
        build(&[clip(400.0), clip(201.5)]).unwrap_err().to_string(),
        "成片最长 10 分钟，现在是 10 分 2 秒"
    );
    assert_eq!(build(&[clip(1.0), clip(f64::NAN)]), Err(Error::Duration(2)));
    assert!(build(&[clip(f64::MAX)]).is_err());
    assert_eq!(
        build(&[Clip {
            start: -1.0,
            ..clip(0.0)
        }]),
        Err(Error::Duration(1))
    );
    for bad in [f64::NEG_INFINITY, -1.0, f64::NAN, f64::INFINITY] {
        assert_eq!(
            build(&[Clip {
                trim_start: bad,
                ..clip(1.0)
            }]),
            Err(Error::Trim(1))
        );
        assert_eq!(
            build(&[Clip {
                trim_end: bad,
                ..clip(1.0)
            }]),
            Err(Error::Trim(1))
        );
    }
    assert_eq!(
        build(&[Clip {
            trim_start: 0.5,
            trim_end: 0.4,
            ..clip(1.0)
        }]),
        Err(Error::TooShort(1))
    );
    let plan = build(&[clip(1.0)]).unwrap();
    assert_eq!(plan.needs_audio(f64::NAN, None), Err(Error::Gain));
    assert_eq!(plan.needs_audio(1.0, Some(1.1)), Err(Error::Gain));
    assert_eq!(plan.needs_audio(1.0, None), Ok(false));
}

#[test]
fn caption_limits_count_unicode_characters_after_normalization() {
    assert_eq!(
        normalize_caption(" Hello  world \r\r 你好 "),
        "Hello  world\n你好"
    );
    let repeated = |n| Clip {
        caption: "🌧".repeat(n),
        ..clip(1.0)
    };
    assert!(Plan::build(&[repeated(200)], landscape()).is_ok());
    assert_eq!(
        Plan::build(&[repeated(201)], landscape()),
        Err(Error::Caption(1))
    );
    assert_eq!(
        Plan::build(
            &[Clip {
                caption: " ".repeat(1001),
                ..clip(1.0)
            }],
            landscape()
        ),
        Err(Error::Caption(1))
    );
    let off = Plan::build(
        &[repeated(200)],
        Options {
            captions: None,
            ..landscape()
        },
    )
    .unwrap();
    assert!(off.segments[0].caption.is_empty());
    assert_eq!(off.caption_layout(0, |_, _| panic!()), Ok(None));
    for (seconds, label) in [
        (59.6, "1 分 0 秒"),
        (65.0, "1 分 5 秒"),
        (3599.6, "1 小时 0 分钟"),
        (4503.0, "1 小时 15 分钟"),
    ] {
        assert_eq!(format_duration(seconds), label);
    }
}

#[test]
fn fit_uses_the_upright_source_center_and_black_letterboxing_for_mixed_formats() {
    let mut plan = Plan::build(
        &[clip(1.0)],
        Options {
            resolution: Resolution::P480,
            aspect: Aspect::Square,
            ..Options::default()
        },
    )
    .unwrap();
    let placed = plan.placement((1920, 1080), Rotation::None).unwrap();
    assert_eq!(
        placed.crop,
        Rect {
            x: 420.0,
            y: 0.0,
            width: 1080.0,
            height: 1080.0
        }
    );
    assert_eq!(
        placed.destination,
        Rect {
            x: 0.0,
            y: 0.0,
            width: 480.0,
            height: 480.0
        }
    );
    assert_eq!(
        plan.placement((0, 1), Rotation::None),
        Err(Error::Dimensions)
    );
    let source = RgbaImage::from_fn(2, 1, |x, _| {
        if x == 0 {
            Rgba([255, 0, 0, 255])
        } else {
            Rgba([0, 255, 0, 255])
        }
    });
    let mut output = RgbaImage::new(plan.width, plan.height);
    plan.fit = Fit::Contain;
    let rotated = plan
        .placement(source.dimensions(), Rotation::Clockwise90)
        .unwrap();
    assert_eq!(
        rotated.destination,
        Rect {
            x: 120.0,
            y: 0.0,
            width: 240.0,
            height: 480.0
        }
    );
    let red = Rgba([255, 0, 0, 255]);
    let green = Rgba([0, 255, 0, 255]);
    let black = Rgba([0, 0, 0, 255]);
    for (rotation, first, last) in [
        (Rotation::None, (10, 240), (470, 240)),
        (Rotation::Clockwise90, (240, 10), (240, 470)),
        (Rotation::HalfTurn, (470, 240), (10, 240)),
        (Rotation::Clockwise270, (240, 470), (240, 10)),
    ] {
        plan.draw_frame(0, Some(&source), rotation, &mut output, |_, _, _| panic!())
            .unwrap();
        assert_eq!(output[first], red);
        assert_eq!(output[last], green);
        assert_eq!(output[(0, 0)], black);
    }
    plan.fit = Fit::Cover;
    let striped = RgbaImage::from_fn(4, 2, |x, _| if x == 0 || x == 3 { red } else { green });
    plan.draw_frame(
        0,
        Some(&striped),
        Rotation::None,
        &mut output,
        |_, _, _| panic!(),
    )
    .unwrap();
    assert_eq!(output[(220, 240)], green);
    assert_eq!(output[(300, 10)], green);
    assert_eq!(output[(0, 0)], green);
    assert_eq!(output[(479, 479)], green);
}

#[test]
fn matched_and_resampled_frames_both_flatten_alpha_over_black() {
    let plan = Plan::build(
        &[clip(1.0)],
        Options {
            aspect: Aspect::Square,
            resolution: Resolution::P480,
            ..Options::default()
        },
    )
    .unwrap();
    let mut output = RgbaImage::new(plan.width, plan.height);
    for edge in [1, 480] {
        let source = RgbaImage::from_pixel(edge, edge, Rgba([255, 128, 1, 128]));
        plan.draw_frame(
            0,
            Some(&source),
            Rotation::None,
            &mut output,
            |_, _, _| panic!(),
        )
        .unwrap();
        assert!(
            output
                .pixels()
                .all(|pixel| *pixel == Rgba([128, 64, 1, 255]))
        );
    }
}

#[test]
fn picture_and_text_fade_together_and_missing_input_never_stretches_the_previous_shot() {
    let options = Options {
        aspect: Aspect::Square,
        resolution: Resolution::P480,
        fade_out: true,
        ..landscape()
    };
    let plan = Plan::build(
        &[
            Clip {
                caption: "前".into(),
                ..clip(1.0)
            },
            Clip {
                caption: "后".into(),
                ..clip(1.0)
            },
        ],
        options,
    )
    .unwrap();
    let mut output = RgbaImage::new(plan.width, plan.height);
    let source = RgbaImage::from_pixel(1, 1, Rgba([180, 180, 180, 255]));
    let paint = |out: &mut RgbaImage, text: &str, style: CaptionStyle| {
        assert_eq!(text, "后");
        assert_eq!(style, CaptionStyle::default());
        out[(1, 1)] = Rgba([240, 240, 240, 255]);
        Ok(())
    };
    plan.draw_frame(30, None, Rotation::None, &mut output, paint)
        .unwrap();
    assert_eq!(output[(0, 0)], Rgba([0, 0, 0, 255]));
    assert_eq!(output[(1, 1)], Rgba([240, 240, 240, 255]));
    plan.draw_frame(59, Some(&source), Rotation::None, &mut output, paint)
        .unwrap();
    assert_eq!(output[(0, 0)], Rgba([6, 6, 6, 255]));
    assert_eq!(output[(1, 1)], Rgba([8, 8, 8, 255]));
    assert_eq!(
        plan.draw_frame(60, None, Rotation::None, &mut output, paint),
        Err(Error::Frame)
    );
    assert_eq!(
        plan.draw_frame(1, None, Rotation::None, &mut RgbaImage::new(1, 1), paint),
        Err(Error::Dimensions)
    );
}
