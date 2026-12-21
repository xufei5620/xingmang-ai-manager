use super::*;

mod canvas;

const GROK: &str = "grok-imagine-video-1.5";
const MINIMAX: &str = "minimax-h3-base";

fn chat(model: &str, prompt: &str, images: &[String]) -> Result<Request, Error> {
    Request::chat(
        "turn-1",
        "图片模型",
        model,
        prompt,
        ChatSettings::default(),
        images,
        0,
    )
}

fn assets(n: usize) -> Vec<String> {
    (0..n).map(|i| format!("{i:043}")).collect()
}

#[test]
fn video_discovery_does_not_promote_other_protocols_or_unknown_versions() {
    for model in ["grok-imagine-video", GROK, "Grok-Imagine-Video-2.5-Test_v1"] {
        assert_eq!(Provider::for_model(model), Some(Provider::Grok));
    }
    for model in [MINIMAX, "minimax-h3-mini", "minimax-h3-fast"] {
        assert_eq!(Provider::for_model(model), Some(Provider::MiniMax));
    }
    for model in [
        "",
        "gpt-image-2",
        "minimax-h3",
        "minimax-h3-beta",
        "MiniMax-H3-Mini",
        "grok-imagine-video-",
        "grok-imagine-video-/2",
        "groK-imagine-video-2\n",
        "sora-2",
        "doubao-seedance-2-0-mini-260615",
    ] {
        assert!(Provider::for_model(model).is_none(), "{model}");
        assert!(chat_seconds_choices(model).is_empty());
        assert_eq!(chat(model, "test", &[]), Err(Error::UnsupportedModel));
        assert_eq!(
            chat(model, "test", &assets(1)),
            Err(Error::StartImageUnsupported)
        );
    }
    assert_eq!(model_mode("future-video-2"), None);
}

#[test]
fn chat_defaults_fixed_steps_and_ties_prefer_the_shorter_duration() {
    assert_eq!(chat_seconds_choices(GROK), &[3, 4, 5, 6, 8, 10, 12, 15]);
    assert_eq!(chat_seconds_choices(MINIMAX), &[5, 6, 8, 10, 12, 15]);
    let settings = ChatSettings::default();
    assert_eq!(settings.aspect, Aspect::Landscape);
    assert_eq!(settings.seconds, 5);
    for (seconds, expected) in [
        (0, 5),
        (3, 5),
        (7, 6),
        (9, 8),
        (13, 12),
        (14, 15),
        (255, 15),
    ] {
        let selected = ChatSettings {
            seconds,
            ..settings
        };
        assert_eq!(selected.for_model(MINIMAX).seconds, expected);
        assert_eq!(selected.for_model(""), selected);
    }
    for &(aspect, ratio, size) in &[
        (Aspect::Landscape, "16:9", (1280, 720)),
        (Aspect::Portrait, "9:16", (720, 1280)),
        (Aspect::Square, "1:1", (1024, 1024)),
    ] {
        let settings = ChatSettings { aspect, seconds: 4 };
        let input = |model, count| {
            Request::chat("turn", "group", model, "test", settings, &assets(count), 0)
                .unwrap()
                .params
        };
        assert_eq!(
            input(GROK, 1),
            Parameters {
                seconds: 4,
                width: Some(size.0),
                height: Some(size.1),
                ..Parameters::default()
            }
        );
        for (count, mode) in [(0, "t2va"), (1, "i2va")] {
            assert_eq!(
                input(MINIMAX, count),
                Parameters {
                    seconds: 5,
                    mode: Some(mode.into()),
                    aspect_ratio: Some(ratio.into()),
                    resolution: Some("720p".into()),
                    prompt_optimization: Some(false),
                    ..Parameters::default()
                }
            );
        }
    }
}

#[test]
fn chat_filters_controls_after_checking_the_trimmed_utf16_limit_and_attachments() {
    let input = |prompt: &str| chat(GROK, prompt, &[]);
    assert_eq!(input("\t \n\u{feff}"), Err(Error::EmptyPrompt));
    assert_eq!(input("\u{b}\x7f"), Err(Error::EmptyPrompt));
    assert_eq!(input(" a\x01\nb\tc\r\n ").unwrap().prompt, "a\nb\tc");
    assert!(input(&format!("  {} ", "🌧".repeat(750))).is_ok());
    assert_eq!(
        input(&format!("{}a", "🌧".repeat(750))),
        Err(Error::ChatPromptLimit)
    );
    assert_eq!(chat(GROK, "a", &assets(2)), Err(Error::StartImageLimit));
    assert_eq!(
        Request::chat("id", "group", GROK, "a", ChatSettings::default(), &[], 1),
        Err(Error::Files)
    );
    assert_eq!(
        chat(GROK, "a", &["file://image.png".into()]),
        Err(Error::Asset)
    );
    let request = chat(MINIMAX, "private description", &assets(1)).unwrap();
    assert_eq!(request.image_asset_ids, assets(1));
    let log = format!("{request:?}");
    for value in [
        &request.request_id,
        &request.group,
        &request.prompt,
        &request.image_asset_ids[0],
    ] {
        assert!(!log.contains(value));
    }
}

#[test]
fn service_rechecks_identifier_and_prompt_limits_without_chat_clamping() {
    for (model, minimum, limit) in [(GROK, 1, 40_000), (MINIMAX, 5, 30_000)] {
        let mut request = chat(model, "a", &[]).unwrap();
        for seconds in 0..=u8::MAX {
            request.params.seconds = seconds;
            assert_eq!(
                request.validate().is_ok(),
                (minimum..=15).contains(&seconds)
            );
        }
        request.params.seconds = minimum;
        request.request_id = "i".repeat(160);
        request.group = "组".repeat(128);
        request.prompt = "字".repeat(limit);
        assert!(request.validate().is_ok());
        request.request_id.push('a');
        assert_eq!(request.validate(), Err(Error::Identifier));
        request.request_id = "id".into();
        request.group.push('a');
        assert_eq!(request.validate(), Err(Error::Identifier));
        request.group = "g".into();
        request.prompt.push('a');
        assert_eq!(request.validate(), Err(Error::InvalidPrompt));
        request.prompt = "a\x07b".into();
        assert_eq!(request.validate(), Err(Error::InvalidPrompt));
        request.prompt = "a\nb\tc".into();
        request.video_asset_ids = assets(1);
        assert_eq!(request.validate(), Err(Error::ReferenceVideo));
    }
}

#[test]
fn grok_uses_only_verified_dimension_pairs_and_one_optional_image() {
    let mut request = chat(GROK, "a", &assets(1)).unwrap();
    for &(width, height) in GROK_SIZES {
        request.params.width = Some(width);
        request.params.height = Some(height);
        assert_eq!(request.validate(), Ok(Provider::Grok));
    }
    request.params.width = None;
    assert_eq!(request.validate(), Err(Error::Dimensions));
    request.params.height = None;
    assert_eq!(request.validate(), Ok(Provider::Grok));
    request.params.width = Some(1920);
    request.params.height = Some(1080);
    assert_eq!(request.validate(), Err(Error::Dimensions));
    request.params = Parameters {
        mode: Some("i2va".into()),
        ..Parameters::default()
    };
    assert_eq!(request.validate(), Err(Error::GrokOptions));
    request.params = Parameters::default();
    request.image_asset_ids = assets(2);
    assert_eq!(request.validate(), Err(Error::GrokMedia));
    request.image_asset_ids.clear();
    request.audio_asset_ids = assets(1);
    assert_eq!(request.validate(), Err(Error::GrokMedia));
}

#[test]
fn minimax_modes_check_every_image_and_audio_count_and_preserve_reference_order() {
    let mut request = chat(MINIMAX, "a", &[]).unwrap();
    for mode in ["t2va", "i2va", "l2va", "fl2va", "ref2va", "auto", "unknown"] {
        request.params.mode = Some(mode.into());
        for images in 0..=10 {
            request.image_asset_ids = assets(images);
            for audio in 0..=4 {
                request.audio_asset_ids = (0..audio).map(|i| format!("a{i:042}")).collect();
                let allowed = match mode {
                    "t2va" => images == 0 && audio == 0,
                    "i2va" | "l2va" => images == 1 && audio == 0,
                    "fl2va" => images == 2 && audio == 0,
                    "ref2va" => images + audio > 0 && images <= 9 && audio <= 3,
                    _ => false,
                };
                assert_eq!(
                    request.validate().is_ok(),
                    allowed,
                    "{mode} {images} {audio}"
                );
            }
        }
    }
    request.params.mode = Some("fl2va".into());
    request.audio_asset_ids.clear();
    request.image_asset_ids = assets(2);
    request.image_asset_ids.reverse();
    let before = request.clone();
    assert_eq!(request.validate(), Ok(Provider::MiniMax));
    assert_eq!(request, before);
    request.image_asset_ids[1] = request.image_asset_ids[0].clone();
    assert_eq!(request.validate(), Err(Error::Duplicate));
    request.params.mode = Some("ref2va".into());
    request.image_asset_ids = assets(1);
    request.audio_asset_ids = assets(1);
    assert_eq!(request.validate(), Err(Error::Duplicate));
}

#[test]
fn minimax_distinguishes_absent_options_from_unsupported_stored_values() {
    let mut request = chat(MINIMAX, "a", &[]).unwrap();
    request.params = Parameters::default();
    assert_eq!(request.validate(), Err(Error::Mode));
    request.params.mode = Some("t2va".into());
    assert!(request.validate().is_ok());
    for &ratio in MINIMAX_RATIOS {
        for &resolution in MINIMAX_RESOLUTIONS {
            request.params.aspect_ratio = Some(ratio.into());
            request.params.resolution = Some(resolution.into());
            assert!(request.validate().is_ok());
        }
    }
    request.params.aspect_ratio = Some("3:2".into());
    assert_eq!(request.validate(), Err(Error::Ratio));
    request.params.aspect_ratio = None;
    request.params.resolution = Some("1080p".into());
    assert_eq!(request.validate(), Err(Error::Resolution));
    request.params.resolution = None;
    request.params.width = Some(1280);
    assert_eq!(request.validate(), Err(Error::Dimensions));
}

#[test]
fn quotes_only_use_the_exact_group_and_model_price_without_a_second_multiplier() {
    let request = chat(GROK, "a", &[]).unwrap();
    let mut row = Price {
        group: request.group.clone(),
        model: request.model.clone(),
        per_call_usd: Some(0.25),
    };
    let quote = |p: &Price, balance| request.quote(std::slice::from_ref(p), balance);
    assert_eq!(
        quote(&row, Some(12.4)),
        "用「grok-imagine-video-1.5」生成 1 段、5 秒，单独计费，预计约 $0.25（估算）。当前余额 $12.40。"
    );
    let unknown = "用「grok-imagine-video-1.5」生成 1 段、5 秒，单独计费，暂时无法估算费用。";
    assert_eq!(request.quote(&[], None), unknown);
    row.group.push('2');
    assert_eq!(quote(&row, None), unknown);
    row.group = request.group.clone();
    row.model = MINIMAX.into();
    assert_eq!(quote(&row, None), unknown);
    row.model = request.model.clone();
    for price in [None, Some(-1.0), Some(f64::NAN), Some(f64::INFINITY)] {
        row.per_call_usd = price;
        assert_eq!(quote(&row, Some(f64::NAN)), unknown);
    }
    row.per_call_usd = Some(0.0002);
    assert!(quote(&row, Some(-0.03)).ends_with("预计不到 $0.01（估算）。当前余额 -$0.03。"));
    row.per_call_usd = Some(0.0);
    assert!(quote(&row, Some(-0.001)).ends_with("预计约 $0.00（估算）。当前余额 $0.00。"));
    row.per_call_usd = Some(0.005);
    assert!(quote(&row, Some(999.995)).ends_with("预计约 $0.01（估算）。当前余额 $1,000.00。"));
    assert_eq!(dollars(1.005), "$1.01");
    assert_eq!(dollars(-1_234_567.895), "-$1,234,567.90");
}
