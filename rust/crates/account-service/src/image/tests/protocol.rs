use super::*;
use crate::image::protocol::{Encoded, Endpoint};

fn body(req: &Request) -> Value {
    let encoded = Encoded::build(req, &[]).unwrap();
    assert_eq!(encoded.content_type, "application/json");
    serde_json::from_slice(&encoded.body).unwrap()
}

#[test]
fn prompts_sources_and_identifiers_are_validated_before_queueing() {
    let mut req = request("gpt-image-2");
    for prompt in ["", " ", "\t \n", "invalid\0data", "x\u{7f}"] {
        req.prompt = prompt.into();
        assert_eq!(req.validate(), Err(Problem::Prompt));
    }
    req.prompt = "🌅".repeat(20_000);
    req.validate().unwrap();
    req.prompt.push('x');
    assert_eq!(req.validate(), Err(Problem::Prompt));
    req.prompt = "ok".into();
    for sources in [
        vec!["x".into()],
        vec![SOURCE.into(); 2],
        vec![SOURCE.into(); 5],
    ] {
        req.sources = sources;
        assert_eq!(req.validate(), Err(Problem::Source));
    }
    req.sources.clear();
    req.request_id = "x".repeat(161);
    assert_eq!(req.validate(), Err(Problem::Identifier));
    req.request_id = "1".into();
    req.group = "https://invalid.example".into();
    assert_eq!(req.validate(), Err(Problem::Identifier));
    assert!(capability("\u{feff}gpt-image-2").is_none());
}

#[test]
fn upload_size_and_media_type_must_match_the_operation() {
    let mut req = request("gpt-image-2");
    let mut generation = Encoded::build(&req, &[]).unwrap();
    assert!(generation.valid_upload());
    generation.body.resize(256 * 1024 + 1, 0);
    assert!(!generation.valid_upload());
    req.sources = vec![SOURCE.to_owned()];
    let mut edit = Encoded::build(&req, &[fixture()]).unwrap();
    assert!(edit.valid_upload());
    edit.content_type = "application/json".into();
    assert!(!edit.valid_upload());
    req.model = "nano-banana".into();
    let mut chat = Encoded::build(&req, &[fixture()]).unwrap();
    assert!(chat.valid_upload());
    chat.body.clear();
    assert!(!chat.valid_upload());
}

#[test]
fn generation_payloads_match_the_per_provider_contract() {
    let mut req = request("gpt-image-2.6-flare");
    assert_eq!(
        body(&req),
        json!({"model":req.model,"prompt":req.prompt,"n":1,"size":"1024x1024","quality":"low"})
    );
    req.size = Some("1280x720".into());
    req.quality = Some(Quality::High);
    req.resolution = Some(Resolution::K2);
    assert_eq!(body(&req)["size"], "1920x1088");
    req.resolution = Some(Resolution::K4);
    assert_eq!(body(&req)["size"], "3840x2160");
    req.size = Some("768x512".into());
    assert_eq!(body(&req)["size"], "4096x2736");
    for invalid in [
        "255x512",
        "1024x1023",
        "1040X257",
        "4096x4112",
        "0x123",
        "256+256",
        "512x+256",
    ] {
        req.size = Some(invalid.into());
        assert!(req.validate().is_err());
    }
    req.size = Some("768x512".into());
    req.model = "jimeng_high_aes_general_v21_L".into();
    assert_eq!(req.validate(), Err(Problem::Resolution));
    req.resolution = None;
    assert_eq!(
        body(&req),
        json!({"model":req.model,"prompt":req.prompt,"n":1,"extra_fields":{"width":768,"height":512}})
    );
    req.model = "grok-imagine-image".into();
    assert_eq!(
        body(&req),
        json!({"model":req.model,"prompt":req.prompt,"n":1,"response_format":"b64_json"})
    );
    req.model = "seedream-4.5".into();
    assert_eq!(
        body(&req),
        json!({"model":req.model,"prompt":req.prompt,"n":1})
    );
    req.sources = vec![SOURCE.into()];
    assert_eq!(req.validate(), Err(Problem::Edit));
}

#[test]
fn hidden_unknown_text_video_and_edit_only_names_are_never_mistaken_for_new_generation_targets() {
    for model in [
        "gpt-5.6-sol",
        "gpt-image-",
        "unknown",
        "flux-video",
        "qwen-image-edit",
        "grok-imagine-video-2",
        "gpt-image-2-2026-04-21",
    ] {
        assert!(capability(model).is_none());
    }
    assert!(capability("gpt-image-2").unwrap().supports_mask);
    assert!(!capability("gpt-image-2.6-flare").unwrap().supports_mask);
    assert!(capability("nano-banana-2").unwrap().supports_edits);
}

#[test]
fn a_generic_image_model_with_a_provider_prefix_cannot_receive_references() {
    for model in [
        "gemini-flux-images",
        "nano-banana-flux/flux-1",
        "gpt-image-variant/flux-1",
        "grok-imagine-images-flux",
        "jimeng_test-flux",
    ] {
        let mut req = request(model);
        let cap = capability(model).unwrap();
        assert_eq!(cap.family, Family::Other, "{model}");
        assert!(!cap.supports_edits);
        assert_eq!(
            Encoded::build(&req, &[]).unwrap().endpoint,
            Endpoint::Generations
        );
        req.sources = vec![SOURCE.to_owned()];
        assert_eq!(req.validate(), Err(Problem::Edit));
    }
}

#[test]
fn masked_edit_and_multipart_check_the_pixels_and_use_safe_synthetic_filenames() {
    let mut req = request("gpt-image-2");
    req.sources = vec![SOURCE.to_owned(), SECOND.to_owned()];
    req.mask = Some(fixture());
    assert_eq!(req.validate(), Err(Problem::Mask));
    req.mask = None;
    let encoded = Encoded::build(&req, &[fixture(), fixture()]).unwrap();
    assert_eq!(encoded.endpoint, Endpoint::Edits);
    let data = String::from_utf8_lossy(&encoded.body);
    assert_eq!(data.matches("name=\"image\"").count(), 2);
    assert!(data.find("source-1.png").unwrap() < data.find("source-2.png").unwrap());
    assert!(!data.contains(SOURCE));
    assert!(data.contains("name=\"quality\"\r\n\r\nlow"));
    req.sources.pop();
    req.mask = Some(fixture());
    req.model = "gpt-image-2.6-flare".into();
    assert_eq!(req.validate(), Err(Problem::Mask));
    req.model = "gpt-image-2".into();
    req.mask = Some(rgba_fixture(2, 1, 0));
    assert!(matches!(
        Encoded::build(&req, &[fixture()]),
        Err(Problem::Mask)
    ));
    req.mask = Some(rgba_fixture(1, 1, 255));
    assert!(matches!(
        Encoded::build(&req, &[fixture()]),
        Err(Problem::Mask)
    ));
    req.mask = Some(rgba_fixture(1, 1, 0));
    let encoded = Encoded::build(&req, &[fixture()]).unwrap();
    assert!(
        String::from_utf8_lossy(&encoded.body).contains("name=\"mask\"; filename=\"mask.png\"")
    );
}

#[test]
fn gemini_references_follow_the_description_and_legacy_omits_resolution() {
    let mut req = request("gemini-3-pro-image-preview");
    req.size = Some("1280x720".into());
    req.resolution = Some(Resolution::K4);
    req.sources = vec![SOURCE.to_owned()];
    let encoded = Encoded::build(&req, &[fixture()]).unwrap();
    assert_eq!(encoded.endpoint, Endpoint::Chat);
    let value: Value = serde_json::from_slice(&encoded.body).unwrap();
    assert_eq!(value["messages"][0]["content"][0]["text"], req.prompt);
    assert_eq!(
        value["messages"][0]["content"][1]["image_url"]["url"],
        format!("data:image/png;base64,{SAMPLE_PNG}")
    );
    assert_eq!(
        value["extra_body"]["google"]["image_config"],
        json!({"aspect_ratio":"16:9","image_size":"4K"})
    );
    req.sources.clear();
    req.model = "nano-banana".into();
    assert_eq!(req.validate(), Err(Problem::Resolution));
    req.resolution = None;
    assert_eq!(
        body(&req)["extra_body"]["google"]["image_config"],
        json!({"aspect_ratio":"16:9"})
    );
}

fn rgba_fixture(w: u32, h: u32, a: u8) -> Picture {
    let mut output = std::io::Cursor::new(Vec::new());
    image::RgbaImage::from_pixel(w, h, image::Rgba([0, 0, 0, a]))
        .write_to(&mut output, image::ImageFormat::Png)
        .unwrap();
    Picture::decode(output.into_inner()).unwrap()
}

#[test]
fn gemini_references_are_bounded_before_forming_data_uris() {
    let mut req = request("nano-banana-2");
    req.sources = vec![SOURCE.into()];
    let encoded = Encoded::build(&req, &[rgba_fixture(4096, 64, 255)]).unwrap();
    let value: Value = serde_json::from_slice(&encoded.body).unwrap();
    let image = response::inline(
        value["messages"][0]["content"][1]["image_url"]["url"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(image.size(), (2048, 32));
    assert!(image.original().len() <= 2 * 1024 * 1024);
}
