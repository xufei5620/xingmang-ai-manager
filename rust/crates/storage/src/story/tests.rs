use super::*;
use serde_json::{Value, json};

fn source() -> ClipSource {
    ClipSource {
        prompt: " \u{b}小猫\n冲进屋里。 ".into(),
        clip: clip("b", 2.5),
        image_asset_id: Some("i".repeat(43)),
    }
}

fn finished() -> Project {
    let mut p = planned();
    for (s, tag) in p.shots.iter_mut().zip(["a", "b", "c"]) {
        s.status = ShotStatus::Done;
        s.clip = Some(clip(tag, 6.0));
    }
    let key = p.compose_key();
    assert!(p.finish_export(&key, clip("f", 18.0)));
    p
}

#[test]
fn borrowed_clips_preserve_the_description_and_any_unsettled_request() {
    let mut p = finished();
    let source = source();
    assert!(!p.remove_clip("shot-1"));
    assert!(p.set_trim("shot-1", TrimSide::Start, 2.0));
    p.shots[0].request_id = Some("original".into());
    p.shots[0].unconfirmed = true;
    p.shots[0].status = ShotStatus::Failed;
    p.shots[0].error = Some(UNCONFIRMED_MESSAGE.into());
    assert!(p.assign_clip("shot-1", &source));
    assert_eq!(p.shots[0].prompt, "雨夜");
    assert_eq!(p.shots[0].trim_start, 0.0);
    assert!(p.shots[0].borrowed);
    assert_eq!(p.total_seconds(), 15);
    assert!(p.shots[0].unconfirmed);
    assert_eq!(p.shots[0].status, ShotStatus::Done);
    let mut p = restored(&p);
    assert!(p.remove_clip("shot-1"));
    assert!(!p.shots[0].borrowed);
    assert_eq!(p.shots[0].status, ShotStatus::Failed);
    assert_eq!(p.shots[0].request_id.as_deref(), Some("original"));
    assert_eq!(p.shots[0].error.as_deref(), Some(UNCONFIRMED_MESSAGE));
    assert!(p.shots[0].unconfirmed);
    assert!(p.edit_shot("shot-2", "  ", ""));
    assert!(p.assign_clip("shot-2", &source));
    assert_eq!(p.shots[1].prompt, "小猫\n冲进屋里。");
    assert!(p.remove_clip("shot-2"));
    assert_eq!(p.shots[1].status, ShotStatus::Idle);
    p.shots[1].drawing = Some("draw".into());
    assert!(!p.assign_clip("shot-2", &source));
    p.shots[2].status = ShotStatus::Generating;
    assert!(!p.assign_clip("shot-3", &source));
    assert!(!p.remove_shot("shot-3"));
    assert!(p.append_clip("library", &source));
    assert_eq!(p.shots[3].image, ShotImage::new(&"i".repeat(43)));
    assert!(p.shots[3].borrowed);
    assert_eq!(p.shots[3].clip.as_ref(), Some(&source.clip));
}

#[test]
fn trims_keep_one_second_and_do_not_follow_the_next_clip() {
    let mut p = finished();
    assert_eq!(
        p.shots[0].trim_options(TrimSide::Start, &p.settings),
        TRIM_CHOICES
    );
    assert!(p.set_trim("shot-1", TrimSide::Start, 1.5));
    assert!(p.exported.is_none());
    assert!(p.set_trim("shot-1", TrimSide::End, 1.0));
    assert_eq!(p.total_seconds(), 16);
    assert!(!p.set_trim("shot-1", TrimSide::End, 1.0));
    assert!(!p.set_trim("shot-1", TrimSide::Start, 0.7));
    assert_eq!(restored(&p), p);
    assert!(p.assign_clip("shot-1", &source()));
    assert_eq!((p.shots[0].trim_start, p.shots[0].trim_end), (0.0, 0.0));
    assert!(p.set_trim("shot-1", TrimSide::End, 0.5));
    assert_eq!(
        p.shots[0].trim_options(TrimSide::Start, &p.settings),
        [0.0, 0.5, 1.0]
    );
    assert!(!p.set_trim("shot-1", TrimSide::Start, 1.5));
    assert!(p.set_trim("shot-1", TrimSide::Start, 1.0));
    assert_eq!(p.total_seconds(), 13);
    assert_eq!(restored(&p), p);
    let mut bad = serde_json::to_value(&p).unwrap();
    bad["shots"][0]["trimEnd"] = json!(1);
    let clean = Project::restore(&bad).unwrap();
    assert_eq!(
        (clean.shots[0].trim_start, clean.shots[0].trim_end),
        (0.0, 0.0)
    );
    p.shots[0].status = ShotStatus::Generating;
    assert!(!p.set_trim("shot-1", TrimSide::End, 0.0));
    assert!(!p.ready_to_compose());
    assert!(p.validate().is_err());
}

#[test]
fn rejects_an_export_for_a_changed_timeline_but_keeps_it_after_prompt_edits() {
    let mut p = finished();
    assert!(p.ready_to_compose());
    let key = p.compose_key();
    assert_eq!(p.draft_progress(), "已合成 · 3 个镜头");
    assert!(p.edit_shot("shot-1", "修改描述", "下雨了"));
    assert!(p.assign_images("shot-1", &["z".repeat(43)]));
    let mut settings = p.settings.clone();
    settings.idea = "新的想法".into();
    settings.text_model = "候选文字".into();
    settings.image_group = "默认".into();
    settings.seconds_per_shot = 8;
    assert!(p.change_settings(settings));
    assert!(p.exported.is_some());
    assert_eq!(p.compose_key(), key);
    for change in [
        (|s: &mut Settings| s.caption_size = "large".into()) as fn(&mut Settings),
        |s| s.caption_position = "middle".into(),
        |s| s.transition = "fade".into(),
        |s| s.fade_out = true,
        |s| s.aspect = "16:9".into(),
        |s| s.fit = "contain".into(),
        |s| s.resolution = 1080,
        |s| s.captions = false,
    ] {
        let mut p = p.clone();
        let mut s = p.settings.clone();
        change(&mut s);
        assert!(p.change_settings(s));
        assert!(p.exported.is_none());
        assert_ne!(p.compose_key(), key);
        assert!(!p.finish_export(&key, clip("x", 6.0)));
    }
    assert!(p.edit_shot("shot-1", "修改描述", " 雨停了\r\n\r  晚安  "));
    assert!(p.exported.is_none());
    assert_eq!(p.compose_captions(), ["雨停了\n晚安", "", "到家了"]);
    assert_eq!(p.draft_progress(), "3 个镜头 · 已生成 3 段");
    let key = p.compose_key();
    assert!(p.move_shot("shot-1", 1));
    assert!(!p.finish_export(&key, clip("x", 6.0)));
}

#[test]
fn persists_music_and_sound_choices_but_never_uses_a_path_for_audio() {
    let mut p = finished();
    assert_eq!(p.sound_gains(), (1.0, 0.0));
    let song = Music {
        asset_id: "m".repeat(43),
        name: "晴\n天".into(),
        duration_seconds: Some(269.0),
        ..Music::default()
    };
    assert!(p.set_music(song));
    assert!(p.exported.is_none());
    assert_eq!(p.music.as_ref().unwrap().name, "晴 天");
    assert_eq!(p.sound_gains(), (0.3, 0.7));
    assert_eq!(restored(&p), p);
    let key = p.compose_key();
    assert!(p.set_clip_sound("normal"));
    assert_eq!(p.sound_gains(), (1.0, 0.3));
    assert_ne!(p.compose_key(), key);
    assert!(p.set_clip_sound("off"));
    assert_eq!(p.sound_gains(), (0.0, 0.9));
    assert!(p.set_music(Music {
        asset_id: "n".repeat(43),
        name: "换歌".into(),
        ..Music::default()
    }));
    assert_eq!(p.music.as_ref().unwrap().clip_sound, "off");
    assert!(!p.set_music(Music {
        asset_id: "file:///music.mp3".into(),
        name: "歌".into(),
        ..Music::default()
    }));
    assert!(p.remove_music());
    assert!(!p.remove_music());
    let p=Project::restore(&json!({
        "version":1, "settings":{},
        "music":{"assetId":"n".repeat(43),"name":"歌".repeat(100),"clipSound":"invalid","durationSeconds":-1}
    })).unwrap();
    let m = p.music.unwrap();
    assert_eq!(m.name, "歌".repeat(80));
    assert_eq!(m.duration_seconds, None);
    assert_eq!(m.clip_sound, "quiet");
}

#[test]
fn defaults_and_old_absent_options_match_the_studio() {
    let p = Project::default();
    let s = &p.settings;
    assert_eq!(
        (s.shot_count, s.seconds_per_shot, s.resolution),
        (4, 6, 720)
    );
    assert_eq!(s.aspect, "9:16");
    assert!(s.captions && !s.fade_out);
    assert_eq!(s.fit, "cover");
    assert_eq!(s.transition, "cut");
    assert_eq!(s.caption_size, "medium");
    assert_eq!(s.caption_position, "bottom");
    assert!(p.is_empty());
    assert_eq!(p.draft_name(), "未命名视频");
    assert_eq!(p.draft_progress(), "尚未编写分镜");
    assert_eq!(p.common_seconds(), None);
    assert_eq!(p.total_seconds(), 0);
    assert_eq!(
        p,
        Project::restore(&json!({"version":1,"settings":{}})).unwrap()
    );
    let old: Project = serde_json::from_value(json!({
        "version":1,"settings":{"idea":"一只橘猫\n在下雨的东京街头找回家的路，温暖治愈，最后它在家门口被主人抱起来"}
    })).unwrap();
    assert_eq!(
        old.draft_name(),
        "一只橘猫 在下雨的东京街头找回家的路，温暖治愈，…"
    );
    assert!(!old.is_empty());
    assert_eq!(restored(&old), old);
    assert_eq!(SHOT_COUNTS, [1, 2, 3, 4, 5, 6, 8, 10, 12]);
    for count in 0..=16 {
        let raw = json!({"version":1,"settings":{"shotCount":count}});
        let expected = if SHOT_COUNTS.contains(&count) {
            count
        } else {
            4
        };
        assert_eq!(
            Project::restore(&raw).unwrap().settings.shot_count,
            expected
        );
    }
}

#[test]
fn bounds_text_and_shot_count_without_splitting_unicode_scalars() {
    let row = json!({"id":"dup","prompt":"画".repeat(1501),"caption":"猫".repeat(61),"seconds":7});
    let raw = json!({"version":1,"settings":{"idea":"🎬".repeat(1001)},"shots":vec![row;20]});
    let mut p = Project::restore(&raw).unwrap();
    assert_eq!(p.shots.len(), MAX_SHOTS);
    assert_eq!(p.settings.idea, "🎬".repeat(1000));
    assert_eq!(p.shots[0].prompt, "画".repeat(1500));
    assert_eq!(p.shots[0].caption, "猫".repeat(60));
    assert_eq!(p.shots[0].seconds, Some(7));
    assert_eq!(restored(&p), p);
    assert!(!p.add_shot("overflow"));
    assert!(!p.edit_shot("dup", &"画".repeat(1501), ""));
    assert!(!p.edit_shot("dup", "", &"猫".repeat(61)));
    p.settings.idea.push('x');
    assert!(p.validate().is_err());
    p.settings.idea.clear();
    p.shots[0].id = "../secret".into();
    assert!(p.validate().is_err());
    let raw = json!({"version":1,"settings":{},"title":format!("{}🎬", "题".repeat(39)),
        "shots":[{"id":"x"},{"id":"x"},{"id":"shot-1"},{"id":"X","seconds":6.5},{"seconds":6}]});
    let p = Project::restore(&raw).unwrap();
    assert_eq!(p.title, "题".repeat(39));
    assert_eq!(p.shots[2].id, "shot-1");
    assert!(p.shots.iter().all(|s| s.seconds.is_none()));
    p.validate().unwrap();
}

#[test]
fn edits_whole_shots_and_replans_atomically() {
    let mut p = planned();
    assert_eq!(p.draft_name(), "回家的猫");
    assert!(!p.add_shot("shot-1"));
    assert!(!p.add_shot("bad_id"));
    assert!(!p.move_shot("shot-1", -1));
    assert!(!p.move_shot("shot-1", 2));
    assert!(!p.move_shot("shot-3", 1));
    assert!(p.add_shot("new"));
    assert!(p.edit_shot("new", "画面", "字幕"));
    assert!(p.move_shot("new", -1));
    assert_eq!(
        (p.shots[2].prompt.as_str(), p.shots[2].caption.as_str()),
        ("画面", "字幕")
    );
    assert!(p.remove_shot("shot-2"));
    assert_eq!(p.shots[1].id, "new");
    assert!(!p.remove_shot("shot-2"));
    p.exported = Some(clip("f", 10.0));
    let before = p.clone();
    let replacement = [
        ("一".to_owned(), String::new()),
        ("二".into(), "字幕".into()),
    ];
    assert!(!p.apply_plan("新片名", &replacement, || "duplicate".into()));
    assert_eq!(p, before);
    let mut n = 0;
    assert!(p.apply_plan(&"片".repeat(50), &replacement, || {
        n += 1;
        format!("new-{n}")
    }));
    assert!(p.exported.is_none());
    assert_eq!(p.title, "片".repeat(40));
    assert_eq!(p.shots.len(), 2);
    assert_eq!(p.shots[1].status, ShotStatus::Idle);
    assert_eq!(p.shots[1].caption, "字幕");
}

#[test]
fn assigns_pictures_in_order_without_racing_an_active_shot_or_replacing_clips() {
    let mut p = planned();
    let a = "a".repeat(43);
    let b = "b".repeat(43);
    let c = "c".repeat(43);
    p.shots[0].clip = Some(clip("v", 6.0));
    p.shots[0].status = ShotStatus::Done;
    p.shots[1].status = ShotStatus::Queued;
    assert!(p.assign_images(
        "shot-1",
        &["../bad".into(), a.clone(), b.clone(), c.clone()]
    ));
    assert_eq!(p.shots[0].image, ShotImage::new(&a));
    assert_eq!(p.shots[1].image, None);
    assert_eq!(p.shots[2].image, ShotImage::new(&b));
    assert!(p.assign_images("shot-1", &[c.clone(), a.clone()]));
    assert_eq!(p.shots[0].image, ShotImage::new(&c));
    assert_eq!(p.shots[0].clip, Some(clip("v", 6.0)));
    assert_eq!(p.shots[2].image, ShotImage::new(&b));
    assert!(!p.assign_images("shot-2", std::slice::from_ref(&a)));
    assert!(!p.remove_image("shot-2"));
    assert!(p.remove_image("shot-3"));
    p.shots[1].status = ShotStatus::Idle;
    p.shots[1].drawing = Some("draw".into());
    assert!(!p.assign_images("shot-2", &[a]));
    p.shots[1].drawing = None;
    assert!(p.apply_plan("重编", &[("新的".into(), String::new())], || {
        "again".into()
    }));
    assert_eq!(p.shots[0].image, ShotImage::new(&c));
    assert!(p.shots[0].clip.is_none());
}

#[test]
fn uses_the_chat_video_protocol_for_each_aspect_and_first_frame() {
    let image = "i".repeat(43);
    let mut shot = Shot::new("1");
    shot.prompt = " \u{b}\u{7f}\0 ".into();
    assert_eq!(
        shot.problem(1).as_deref(),
        Some("第 2 个镜头尚未填写画面描述")
    );
    shot.prompt = "雨\u{b}夜\0\n回家\t了\u{7f}".into();
    assert_eq!(shot.problem(0), None);
    let mut settings = Settings {
        video_group: "图片模型".into(),
        video_model: "grok-imagine-video-1.5".into(),
        ..Settings::default()
    };
    for (aspect, expected) in [
        ("16:9", (1280, 720)),
        ("9:16", (720, 1280)),
        ("1:1", (1024, 1024)),
    ] {
        settings.aspect = aspect.into();
        shot.image = ShotImage::new(&image);
        let req = shot.clip_request(&settings, "r-1").unwrap();
        assert_eq!(req.prompt, "雨夜\n回家\t了");
        assert_eq!(req.image_asset_ids, std::slice::from_ref(&image));
        assert_eq!(
            (req.params.width, req.params.height),
            (Some(expected.0), Some(expected.1))
        );
    }
    settings.video_model = "minimax-h3-base".into();
    let req = shot.clip_request(&settings, "r-2").unwrap();
    assert_eq!(req.params.mode.as_deref(), Some("i2va"));
    assert_eq!(req.params.aspect_ratio.as_deref(), Some("1:1"));
    assert_eq!(req.params.resolution.as_deref(), Some("720p"));
    assert_eq!(req.params.prompt_optimization, Some(false));
    assert_eq!(req.params.width, None);
    shot.image = None;
    assert_eq!(
        shot.clip_request(&settings, "r-3")
            .unwrap()
            .params
            .mode
            .as_deref(),
        Some("t2va")
    );
    assert!(shot.clip_request(&settings, "../request").is_err());
    shot.prompt = "长".repeat(1501);
    assert!(shot.clip_request(&settings, "r").is_err());
    assert!(shot.problem(0).unwrap().contains("1500"));
}

#[test]
fn clamps_each_override_and_restores_following_the_global_choice() {
    let mut p = planned();
    assert_eq!(p.common_seconds(), Some(6));
    assert_eq!(seconds_choices("grok-imagine-video"), SECONDS_CHOICES);
    assert_eq!(seconds_choices("minimax-h3-base"), [5, 6, 8, 10, 12, 15]);
    assert_eq!(clamp_seconds(9, "grok-imagine-video"), 8);
    assert!(p.select_video_model("grok-imagine-video", "影片"));
    assert!(p.set_shot_seconds("shot-2", 10));
    assert_eq!(p.total_seconds(), 22);
    assert_eq!(p.common_seconds(), None);
    for seconds_per_shot in [10, 6] {
        assert!(p.change_settings(Settings {
            seconds_per_shot,
            ..p.settings.clone()
        }));
        assert_eq!(p.shots[1].seconds, Some(10));
    }
    assert!(!p.set_shot_seconds("shot-2", 7));
    assert!(!p.set_shot_seconds("shot-2", 10));
    assert_eq!(
        p.shots[1]
            .clip_request(&p.settings, "r")
            .unwrap()
            .params
            .seconds,
        10
    );
    assert!(p.set_shot_seconds("shot-1", 3));
    assert!(p.set_shot_seconds("shot-3", 5));
    p.settings.seconds_per_shot = 3;
    assert!(p.select_video_model("minimax-h3-base", "影片"));
    assert_eq!(p.settings.seconds_per_shot, 5);
    assert_eq!(
        p.shots.iter().map(|s| s.seconds).collect::<Vec<_>>(),
        [None, Some(10), None]
    );
    assert_eq!(restored(&p), p);
    assert!(p.set_shot_seconds("shot-2", 5));
    assert_eq!(p.shots[1].seconds, None);
    p.shots[0].status = ShotStatus::Queued;
    assert!(!p.set_shot_seconds("shot-1", 8));
}

fn clip(letter: &str, seconds: f64) -> Clip {
    Clip {
        duration_seconds: Some(seconds),
        ..Clip::new(letter.repeat(43))
    }
}

fn planned() -> Project {
    let mut p = Project::default();
    let mut n = 0;
    assert!(p.apply_plan(
        "回家的猫",
        &[
            ("雨夜".into(), "下雨了".into()),
            ("橘猫穿过人群".into(), String::new()),
            ("跳上台阶".into(), "到家了".into()),
        ],
        || {
            n += 1;
            format!("shot-{n}")
        },
    ));
    p
}

fn restored(p: &Project) -> Project {
    p.validate().unwrap();
    serde_json::from_str(&serde_json::to_string(p).unwrap()).unwrap()
}

#[test]
fn keeps_the_saved_trim_valid_when_the_model_and_legacy_duration_disagree() {
    let mut p = Project::restore(&json!({
        "version":1,
        "settings":{"videoModel":"minimax-h3-base","secondsPerShot":3},
        "shots":[{"id":"old","clip": Clip::new("a".repeat(43))}]
    }))
    .unwrap();
    assert_eq!(p.shots[0].seconds(&p.settings), 5);
    assert!(!p.set_trim("old", TrimSide::Start, 3.0));
    assert!(p.set_trim("old", TrimSide::Start, 2.0));
    assert_eq!(restored(&p), p);
}

#[test]
fn restores_only_flags_bound_to_a_valid_request_and_ignores_transient_fields() {
    let p = Project::restore(&json!({
        "version":1, "settings":{}, "shots":[
            {"id":"a", "requestId":"lost", "unconfirmed":true, "unrecorded":true},
            {"id":"b", "unconfirmed":true, "unrecorded":true, "borrowed":true, "trimEnd":1.5},
            {"id":"c", "requestId":"running", "unrecorded":"yes", "status":"done","progress":100},
            {"id":"d", "requestId":"unrecorded", "unrecorded":true, "error":"ignore"}
        ]
    }))
    .unwrap();
    assert!(p.shots[0].unconfirmed && !p.shots[0].unrecorded);
    assert_eq!(p.shots[1], Shot::new("b"));
    assert_eq!(p.shots[2].status, ShotStatus::Generating);
    assert!(!p.shots[2].unrecorded);
    assert!(p.shots[2].progress.is_none());
    assert!(p.shots[3].unrecorded && p.shots[3].error.is_none());
    assert_eq!(restored(&p), p);
}

#[test]
fn never_accepts_stored_urls_or_identifiers_as_paths() {
    let asset = "a".repeat(43);
    let other = "b".repeat(43);
    let raw = json!({
        "version": 1,
        "settings": {
            "idea":7, "shotCount":99, "secondsPerShot":0, "aspect":"4:3",
            "captions":"yes", "textModel":"bad\nmodel", "resolution":4320, "fit":"stretch",
            "transition":"wipe", "fadeOut":"no", "captionSize":"7", "captionPosition":"side"
        },
        "title":"题".repeat(100),
        "shots":[
            {"id":"same","prompt":"一","clip":{"assetId":asset,"thumbnailUrl":"https://example.invalid/video"}},
            {"id":"same","prompt":"二","clip":{"assetId":asset,"thumbnailUrl":format!("xingmang-asset://thumb/v2/video/{other}")}},
            "not a shot",
            {"id":"../../x","prompt":3,"requestId":"../secret","unconfirmed":true,"image":{"assetId":"../../secret"}},
            {"id":"shot","image":{"assetId":asset,"url":"file:///ignored"},
                "clip":{"assetId":asset,"thumbnailUrl":format!("xingmang-asset://thumb/v1/video/{asset}")}}
        ],
        "music":{"assetId":"../secret","name":"song"},
        "exported":{"assetId":"../secret","thumbnailUrl":"xingmang-asset://thumb/v2/video/x"}
    });
    let p = Project::restore(&raw).unwrap();
    assert_eq!(p.settings, Settings::default());
    assert_eq!(p.title, "题".repeat(MAX_TITLE_LENGTH));
    assert_eq!(p.shots.len(), 4);
    assert_eq!(p.shots[0].id, "same");
    assert_ne!(p.shots[1].id, "same");
    assert!(
        p.shots[..3]
            .iter()
            .all(|s| s.clip.is_none() && s.image.is_none())
    );
    assert_eq!(p.shots[2].status, ShotStatus::Idle);
    assert!(!p.shots[2].unconfirmed);
    assert_eq!(p.shots[3].clip, Some(Clip::new(&asset)));
    assert_eq!(
        p.shots[3].image.as_ref().unwrap().url,
        format!("xingmang-asset://image/{asset}")
    );
    assert!(p.music.is_none() && p.exported.is_none());
    let safe = serde_json::to_value(&p).unwrap();
    assert_eq!(safe["shots"][3]["image"], json!({"assetId":asset}));
    assert_eq!(restored(&p), p);
    for bad in [
        Value::Null,
        json!({"version":2, "settings":{}}),
        json!({"version":1,"settings":[]}),
    ] {
        assert!(Project::restore(&bad).is_none());
        assert!(serde_json::from_value::<Project>(bad).is_err());
    }
}

#[test]
fn only_persists_pending_request_ids_and_durable_uncertainty() {
    let mut p = planned();
    let running = &mut p.shots[0];
    running.status = ShotStatus::Generating;
    running.request_id = Some("retry".into());
    running.clip = Some(clip("a", 6.0));
    running.unconfirmed = true;
    running.stage = Some("downloading".into());
    running.progress = Some(80);
    running.delayed = true;
    p.shots[1].status = ShotStatus::Failed;
    p.shots[1].request_id = Some("lost".into());
    p.shots[1].unconfirmed = true;
    p.shots[1].error = Some("sensitive diagnostic".into());
    p.shots[2].status = ShotStatus::Queued;
    p.shots[2].drawing = Some("not-sent".into());
    p.shots[2].draw_error = Some("temporary".into());
    p.shots[2].draw_download = Some(DrawDownload {
        request_id: "not-sent".into(),
        offered: true,
        ..Default::default()
    });
    let raw = serde_json::to_value(&p).unwrap();
    assert_eq!(raw["shots"][0]["unrecorded"], true);
    assert!(raw["shots"][0].get("unconfirmed").is_none());
    assert_eq!(raw["shots"][1]["unconfirmed"], true);
    for shot in raw["shots"].as_array().unwrap() {
        for field in [
            "status",
            "stage",
            "progress",
            "delayed",
            "error",
            "drawing",
            "drawError",
            "drawDownload",
        ] {
            assert!(shot.get(field).is_none(), "{field}");
        }
    }
    let p = restored(&p);
    assert!(p.shots[0].unrecorded && !p.shots[0].unconfirmed);
    assert_eq!(p.shots[0].status, ShotStatus::Generating);
    assert!(p.shots[0].clip.is_some());
    assert!(p.shots[1].unconfirmed && !p.shots[1].unrecorded);
    assert_eq!(p.shots[1].status, ShotStatus::Failed);
    assert_eq!(p.shots[1].error.as_deref(), Some(UNCONFIRMED_MESSAGE));
    assert_eq!(p.shots[2].status, ShotStatus::Idle);
    assert_eq!(restored(&p), p);
}
