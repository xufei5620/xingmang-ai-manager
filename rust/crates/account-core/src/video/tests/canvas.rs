use super::{GROK, MINIMAX, assets};
use crate::video::canvas::{EditState, Field, Media, Reference, References, Settings, Slot};
use crate::video::{Error, Provider};

const EDIT: EditState = EditState::Editable;

fn settings(model: &str) -> Settings {
    Settings {
        model: model.into(),
        ..Settings::default()
    }
}

fn slot(id: &str, index: u8) -> Slot {
    Slot {
        edge_id: id.into(),
        output_index: index,
    }
}

fn image(id: &str, index: u8, asset: char) -> Reference {
    Reference {
        slot: slot(id, index),
        media: Media::Image(asset.to_string().repeat(43)),
    }
}

#[test]
fn desktop_refuses_foreign_protocols_audio_switches_and_multiple_candidates_before_reset() {
    let refs = References::default();
    let mut saved = settings(GROK);
    for protocol in ["xai-native", "ark-seedance", "unknown"] {
        saved.protocol = Some(protocol.into());
        assert_eq!(saved.request("id", "g", "p", &refs), Err(Error::Protocol));
        assert_eq!(saved.reset(EDIT, &refs), Err(Error::Protocol));
    }
    saved.protocol = Some("relay-videos".into());
    for flag in [true, false] {
        saved.generate_audio = Some(flag);
        assert_eq!(
            saved.request("id", "g", "p", &refs),
            Err(Error::AudioSwitch)
        );
        assert_eq!(saved.reset(EDIT, &refs), Err(Error::AudioSwitch));
    }
    saved.generate_audio = None;
    for count in [0, 2, 3, 4, 255] {
        saved.candidates = Some(count);
        assert_eq!(saved.request("id", "g", "p", &refs), Err(Error::Candidates));
    }
    saved.candidates = Some(1);
    assert_eq!(
        saved.request("id", "g", "p", &refs).unwrap().params.width,
        Some(1280)
    );

    for model in ["future-video", "grok-imagine-video-2"] {
        let unknown = settings(model);
        assert_eq!(unknown.incompatible(), Err(Error::UnsupportedModel));
        assert_eq!(unknown.reset(EDIT, &refs), Err(Error::UnsupportedModel));
    }
}

#[test]
fn persisted_parameters_survive_model_changes_and_only_an_explicit_reset_repairs_them() {
    let refs = References::default();
    let mut original = settings(MINIMAX);
    original.mode = Some("fl2va".into());
    original.seconds = Some("8".into());
    original.resolution = Some("480p".into());
    original.aspect_ratio = Some("9:16".into());
    original.prompt_optimization = Some(true);
    assert!(original.incompatible().unwrap().is_empty());
    let switch = original.with_model(GROK, EDIT).unwrap();
    assert_eq!(switch.mode, original.mode);
    assert_eq!(
        switch.incompatible().unwrap(),
        vec![
            Field::Mode,
            Field::AspectRatio,
            Field::Resolution,
            Field::PromptOptimization
        ]
    );
    assert!(matches!(
        switch.request("id", "g", "p", &refs),
        Err(Error::Incompatible(Field::Mode))
    ));
    let reset = switch.reset(EDIT, &refs).unwrap();
    assert_eq!(
        reset,
        Settings {
            seconds: Some("8".into()),
            ..settings(GROK)
        }
    );
    assert_eq!(switch.with_model(MINIMAX, EDIT).unwrap(), original);
    assert_eq!(switch.mode.as_deref(), Some("fl2va"));
    assert_eq!(original.model, MINIMAX);
    assert_eq!(
        reset.request("id", "g", "p", &refs).unwrap().params.seconds,
        8
    );
}

#[test]
fn invalid_numbers_and_layouts_are_not_coerced_and_inactive_template_defaults_are_safe() {
    let refs = References::default();
    let mut saved = settings(MINIMAX);
    for raw in ["", "2", "+5", "05", " 5", "5.0", "16"] {
        saved.seconds = Some(raw.into());
        assert_eq!(saved.incompatible().unwrap(), [Field::Duration]);
        assert_eq!(
            saved.request("id", "g", "p", &refs),
            Err(Error::Duration(Provider::MiniMax))
        );
        assert_eq!(
            saved.reset(EDIT, &refs).unwrap().seconds.as_deref(),
            Some("5")
        );
    }
    saved.mode = Some("old-mode".into());
    saved.resolution = Some("1080p".into());
    saved.aspect_ratio = Some("7:9".into());
    saved.size = Some("1920x1080".into());
    assert_eq!(
        saved.incompatible().unwrap(),
        [
            Field::Duration,
            Field::Size,
            Field::Mode,
            Field::Resolution,
            Field::AspectRatio
        ]
    );
    let mut fixed = saved.reset(EDIT, &refs).unwrap();
    assert!(fixed.incompatible().unwrap().is_empty());
    assert_eq!(fixed.mode.as_deref(), Some("auto"));
    assert_eq!(
        fixed
            .request("id", "g", "p", &refs)
            .unwrap()
            .params
            .mode
            .as_deref(),
        Some("t2va")
    );
    fixed.aspect_ratio = Some("9:16".into());
    for size in ["1280x720", "1280x736", "720x1280"] {
        fixed.size = Some(size.into());
        assert_eq!(
            fixed
                .request("id", "g", "p", &refs)
                .unwrap()
                .params
                .aspect_ratio
                .as_deref(),
            Some("9:16")
        );
    }
    fixed.size = Some("1024x1024".into());
    assert_eq!(fixed.incompatible().unwrap(), [Field::Size]);
    fixed.size = Some("720x1280".into());
    let mut grok = fixed.with_model(GROK, EDIT).unwrap();
    assert!(grok.incompatible().unwrap().is_empty());
    assert_eq!(
        grok.request("id", "g", "p", &refs).unwrap().params.width,
        Some(720)
    );
    grok.size = Some("1024x1024".into());
    assert_eq!(
        grok.incompatible().unwrap(),
        [Field::AspectRatio, Field::Resolution]
    );
}

#[test]
fn frame_swaps_use_slot_identity_but_submission_still_requires_distinct_owned_ids() {
    let model = settings(MINIMAX);
    let inputs = [image("first", 0, 'a'), image("last", 0, 'a')];
    let pair = References::ordered(&inputs, &[]).unwrap();
    assert_eq!(pair.mode(&model), Ok("fl2va"));
    let reversed = pair.swap_frames(&model, EDIT).unwrap();
    assert_eq!(reversed, [slot("last", 0), slot("first", 0)]);
    assert_eq!(pair.order(), [slot("first", 0), slot("last", 0)]);
    assert_eq!(model.request("id", "g", "p", &pair), Err(Error::Duplicate));
    let distinct = [inputs[0].clone(), image("last", 0, 'b')];
    let ordered = References::ordered(&distinct, &reversed[..1]).unwrap();
    assert_eq!(ordered.order(), reversed);
    let req = model.request("id", "g", "p", &ordered).unwrap();
    assert_eq!(req.image_asset_ids, ["b".repeat(43), "a".repeat(43)]);
    assert_eq!(req.params.mode.as_deref(), Some("fl2va"));
    assert_eq!(
        settings(GROK).request("id", "g", "p", &ordered),
        Err(Error::GrokMedia)
    );
}

#[test]
fn a_saved_tail_never_becomes_a_start_image_until_a_missing_slot_is_removed() {
    let mut model = settings(MINIMAX);
    let input = [image("last", 0, 'z')];
    let order = [slot("first", 0), slot("last", 0)];
    let refs = References::ordered(&input, &order).unwrap();
    assert!(matches!(refs.items()[0].media, Media::Missing));
    assert_eq!(refs.items()[1].slot, slot("last", 0));
    assert_eq!(refs.mode(&model), Err(Error::MissingSlot));
    assert!(refs.frame_roles(&model).is_empty());
    assert_eq!(
        model.request("id", "g", "p", &refs),
        Err(Error::MissingSlot)
    );
    model.mode = Some("fl2va".into());
    assert_eq!(refs.mode(&model), Ok("fl2va"));
    assert_eq!(refs.frame_roles(&model), &["首帧", "尾帧"]);
    assert!(refs.swap_frames(&model, EDIT).is_err());
    assert!(refs.remove_missing(1, EDIT).is_err());
    let corrected = References::ordered(&input, &refs.remove_missing(0, EDIT).unwrap()).unwrap();
    assert_eq!(
        model.request("id", "g", "p", &corrected),
        Err(Error::FramePair)
    );
    model.mode = None;
    assert_eq!(corrected.mode(&model), Ok("i2va"));
    model.mode = Some("l2va".into());
    assert_eq!(corrected.frame_roles(&model), &["尾帧"]);
    assert_eq!(
        model
            .request("id", "g", "p", &corrected)
            .unwrap()
            .params
            .mode
            .as_deref(),
        Some("l2va")
    );
}

#[test]
fn unknown_batches_do_not_count_as_one_and_complete_slots_move_with_audio() {
    let model = settings(MINIMAX);
    let order = [slot("batch", 7), slot("batch", 3)];
    let waiting = Reference {
        slot: slot("batch", 3),
        media: Media::Batch,
    };
    let refs = References::ordered(&[waiting], &order).unwrap();
    assert_eq!(refs.order(), order);
    assert_eq!(refs.mode(&model), Err(Error::UnexpandedBatch));
    assert_eq!(refs.move_slot(0, 1, EDIT), Err(Error::UnexpandedBatch));
    assert_eq!(model.reset(EDIT, &refs), Err(Error::UnexpandedBatch));
    assert!(model.with_model(GROK, EDIT).is_ok());
    assert_eq!(
        model.request("id", "g", "p", &refs),
        Err(Error::UnexpandedBatch)
    );
    let audio = Reference {
        slot: slot("audio", 0),
        media: Media::Audio("z".repeat(43)),
    };
    let inputs = [image("batch", 3, 'a'), audio, image("batch", 7, 'b')];
    let complete = References::ordered(&inputs, &order).unwrap();
    assert_eq!(complete.mode(&model), Ok("ref2va"));
    let next = complete.move_slot(2, 1, EDIT).unwrap();
    assert_eq!(next, [slot("batch", 7), slot("audio", 0), slot("batch", 3)]);
    let req = model
        .request(
            "id",
            "g",
            "p",
            &References::ordered(&inputs, &next).unwrap(),
        )
        .unwrap();
    assert_eq!(req.params.mode.as_deref(), Some("ref2va"));
    assert_eq!(req.image_asset_ids, ["b".repeat(43), "a".repeat(43)]);
    assert_eq!(req.audio_asset_ids, ["z".repeat(43)]);
}

#[test]
fn stale_or_ambiguous_positions_and_blocked_edits_cannot_change_the_frame_order() {
    let model = settings(MINIMAX);
    let inputs = [image("a", 0, 'a'), image("b", 0, 'b')];
    let pair = References::ordered(&inputs, &[]).unwrap();
    for (state, err) in [
        (EditState::Locked, Error::Locked),
        (EditState::Disabled, Error::Locked),
        (EditState::Queued, Error::Busy),
        (EditState::Running, Error::Busy),
    ] {
        assert_eq!(model.with_model(GROK, state), Err(err));
        assert_eq!(model.reset(state, &pair), Err(err));
        assert_eq!(pair.move_slot(0, 1, state), Err(err));
        assert_eq!(pair.swap_frames(&model, state), Err(err));
        assert_eq!(pair.remove_missing(1, state), Err(err));
    }
    assert!(matches!(
        References::ordered(&[inputs[0].clone(), inputs[0].clone()], &[]),
        Err(Error::Slot)
    ));
    for slots in [
        vec![slot("a", 0), slot("a", 0)],
        vec![slot("", 0)],
        vec![slot("b", 20)],
    ] {
        assert!(matches!(
            References::ordered(&inputs, &slots),
            Err(Error::Slot)
        ));
    }
    let many: Vec<Slot> = assets(13).into_iter().map(|s| slot(&s, 0)).collect();
    assert!(matches!(
        References::ordered(&[], &many),
        Err(Error::SlotLimit)
    ));
    for (media, err) in [
        (Media::Video, Error::ReferenceVideo),
        (Media::Pending, Error::PendingSlot),
    ] {
        let refs = References::ordered(
            &[Reference {
                slot: slot("a", 0),
                media,
            }],
            &[],
        )
        .unwrap();
        assert_eq!(model.request("id", "g", "p", &refs), Err(err));
    }
}
