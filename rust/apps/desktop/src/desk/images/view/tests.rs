use super::composer::{Layout, same_request, valid_prompt};
use super::gallery::step;
use super::options::{custom_size, sizes};
use super::*;

#[test]
fn dimensions_use_the_current_models_limits_and_cannot_supply_partial_values() {
    let gpt = capability("gpt-image-2").unwrap().sizes;
    let narrow = SizePolicy::Divisible {
        min: 256,
        max: 1024,
        divisor: 16,
    };
    assert_eq!(sizes(narrow), vec!["1024x1024"]);
    assert_eq!(sizes(gpt), vec!["1024x1024", "1536x1024", "1024x1536"]);
    assert_eq!(custom_size(gpt, "4096", "256").as_deref(), Some("4096x256"));
    assert_eq!(
        custom_size(gpt, "0256", "1024").as_deref(),
        Some("256x1024")
    );
    for text in [
        "", "16", "0", "256x", "+256", " 256", "257", "4112", "12345",
    ] {
        assert!(custom_size(gpt, "512", text).is_none());
        assert!(custom_size(gpt, text, "512").is_none());
    }
    assert!(custom_size(narrow, "1040", "256").is_none());
    assert!(sizes(SizePolicy::Auto).is_empty());
    let presets = SizePolicy::Presets(&["1280x720", "720x1280"]);
    assert_eq!(sizes(presets), ["1280x720", "720x1280"]);
    assert!(custom_size(presets, "256", "256").is_none());
}

#[test]
fn image_prompt_checks_the_same_utf16_budget_and_controls_as_the_service() {
    for text in ["", "\t\u{feff}\n", "画一张\u{0}", "云\u{7f}"] {
        assert!(!valid_prompt(text));
    }
    let exact = "🌙".repeat(MAX_PROMPT / 2);
    assert!(valid_prompt(&exact));
    assert!(!valid_prompt(&format!("{exact}图")));
    assert!(valid_prompt("  海边\n灯塔\t 月亮  "));
}

#[test]
fn a_repeated_paid_submission_is_identified_without_reusing_its_request_id() {
    let request = Request {
        request_id: "before".into(),
        prompt: "海边".into(),
        group: "图片模型".into(),
        model: "gpt-image-2".into(),
        sources: vec!["a".repeat(43)],
        ..Default::default()
    };
    let mut after = request.clone();
    after.request_id = "different".into();
    after.resolution = Some(Resolution::K1);
    after.quality = Some(Quality::Low);
    after.size = Some("1024x1024".into());
    assert!(same_request(&request, &after));
    after.quality = Some(Quality::High);
    assert!(!same_request(&request, &after));
    after.quality = None;
    after.sources.clear();
    assert!(!same_request(&request, &after));
}

#[test]
fn preview_wraps_only_if_the_image_is_still_in_the_gallery() {
    assert_eq!(step(0, 0, true), None);
    assert_eq!(step(2, 2, false), None);
    assert_eq!(step(0, 3, false), Some(2));
    assert_eq!(step(2, 3, true), Some(0));
    assert_eq!(step(0, 1, false), Some(0));
}

#[test]
fn editor_and_gallery_fit_compact_and_wide_workbenches() {
    for width in [280., 374., 640., 819., 820., 1090., 2400.] {
        let layout = Layout::new(width, 640.);
        assert_eq!(layout.split, width >= 820.);
        assert!(layout.margin >= 12.);
        assert!(layout.editor <= layout.content && layout.result <= layout.content);
        if layout.split {
            assert!(layout.result >= 400.);
            assert!((layout.result + layout.editor + 16. - layout.content).abs() < 0.1);
        }
    }
}
