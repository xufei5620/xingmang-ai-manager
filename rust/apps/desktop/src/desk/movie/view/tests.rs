use super::{
    composer::{Layout, invalid_prompt_control, prompt_len},
    models::matching,
    results::{details, tile_width},
    review::Confirmation,
    *,
};
use xingmang_account_core::video::CHAT_PROMPT_LIMIT;
use xingmang_storage::video_library::VideoAsset;

#[test]
fn layout_preserves_a_single_column_at_compact_widths_and_fits_both_panes() {
    for width in [280., 390., 600., 696., 819., 820., 1024., 1280., 2400.] {
        let layout = Layout::new(width, 490.);
        assert!(layout.width <= width && layout.width <= 1080.);
        assert_eq!(layout.split, width >= 820.);
        if layout.split {
            assert!(layout.editor >= 354. && layout.results >= 400.);
            assert!((layout.editor + layout.results + 16. - layout.width).abs() < 0.1);
        } else {
            assert_eq!(layout.editor, layout.width);
            assert_eq!(layout.results, layout.width);
        }
    }
}

#[test]
fn multiple_clips_split_only_on_wide_stages_without_overflowing_the_card() {
    for width in [256., 405., 527., 528., 626., 755.] {
        assert_eq!(tile_width(width, 1), width - 30.);
        let tile = tile_width(width, 20);
        if width < 528. {
            assert_eq!(tile, width - 30.);
        } else {
            assert!(tile >= 243. && 2. * tile + 10. <= width - 30.);
        }
    }
}

#[test]
fn prompt_counter_uses_the_trimmed_utf16_budget_including_supplementary_characters() {
    assert_eq!(prompt_len(" \t\u{feff}\n"), 0);
    assert_eq!(prompt_len("\n 云🌙 \r"), 3);
    assert!(!invalid_prompt_control("海边\n月亮\t白帆"));
    assert!(invalid_prompt_control("灯塔\u{0000}白帆"));
    let exact = "🌙".repeat(CHAT_PROMPT_LIMIT / 2);
    assert_eq!(prompt_len(&exact), CHAT_PROMPT_LIMIT);
    assert_eq!(prompt_len(&format!("{exact}尾")), CHAT_PROMPT_LIMIT + 1);
}

#[test]
fn model_search_keeps_original_indices_and_billing_groups() {
    let choices = vec![
        ("分组一".to_owned(), "Grok-Imagine-Video".to_owned()),
        ("分组二".to_owned(), "minimax-h3-fast".to_owned()),
        ("分组二".to_owned(), "grok-imagine-video".to_owned()),
    ];
    assert_eq!(matching(&choices, "  GROK "), [0, 2]);
    assert_eq!(matching(&choices, "分组二"), [1, 2]);
    assert_eq!(matching(&choices, ""), [0, 1, 2]);
    assert!(matching(&choices, "不存在").is_empty());
}

#[test]
fn confirmation_expires_after_any_change_to_the_reviewed_form_or_account() {
    let mut session = Session::default();
    session.practice();
    session.request.prompt = "夜色里的灯塔".into();
    let review = Confirmation::new(&session, None);
    assert!(review.current(&session));
    let original = session.request.clone();
    session.request.model = "minimax-h3-base".into();
    assert!(!review.current(&session));
    session.request.clone_from(&original);
    session.request.group.push('二');
    assert!(!review.current(&session));
    session.request.clone_from(&original);
    session.request.prompt.push('。');
    assert!(!review.current(&session));
    session.request.clone_from(&original);
    session.request.image_asset_ids.push("x".repeat(43));
    assert!(!review.current(&session));
    session.request.clone_from(&original);
    session.request.params.seconds = 8;
    assert!(!review.current(&session));
    session.request = original;
    session.aspect = Aspect::Portrait;
    assert!(!review.current(&session));
    session.aspect = Aspect::Landscape;
    assert!(review.current(&session));
    session.stamp = Arc::new(());
    assert!(!review.current(&session));
}

#[test]
fn clip_metadata_does_not_invent_unmeasured_dimensions_or_duration() {
    let mut asset = VideoAsset {
        id: "x".repeat(43),
        bytes: 1024,
        width: Some(1280),
        height: None,
        duration_ms: None,
    };
    assert_eq!(details(&asset), "1.0 KiB");
    asset.height = Some(720);
    asset.duration_ms = Some(3500);
    assert_eq!(details(&asset), "1280 × 720 · 3.5 秒 · 1.0 KiB");
    asset.duration_ms = Some(3000);
    asset.bytes = 1_048_576;
    assert_eq!(details(&asset), "1280 × 720 · 3 秒 · 1.0 MiB");
}
