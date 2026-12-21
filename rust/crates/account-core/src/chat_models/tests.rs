use super::*;
use crate::Realm;

fn account(realm: Realm) -> AccountId {
    AccountId::new(realm, 7).unwrap()
}
fn xm() -> ChatModels {
    ChatModels::new(account(Realm::Xingmang))
}
fn ids(raw: &[&str]) -> Vec<String> {
    raw.iter().map(|s| s.to_string()).collect()
}
fn groups(names: &[&str]) -> Vec<Group> {
    names.iter().map(|&name| Group::new(name)).collect()
}
fn begin(state: &mut ChatModels, refresh: Refresh, groups: Vec<Group>) -> Vec<ModelRequest> {
    let request = state.begin_refresh(refresh).unwrap();
    assert_eq!(request.account(), state.account);
    assert!(state.complete_groups(request, Ok(groups)));
    state.take_requests()
}
fn done(state: &mut ChatModels, read: &ModelRequest, models: &[&str]) {
    assert!(state.complete_models(read, Ok((read.group(), ids(models)))));
}
fn ready(state: &mut ChatModels, data: &[(&str, &[&str])]) {
    let groups = data.iter().map(|(name, _)| Group::new(*name)).collect();
    let mut requests = begin(state, Refresh::Background, groups);
    while let Some(read) = requests.pop() {
        let (_, models) = data.iter().find(|(name, _)| *name == read.group()).unwrap();
        done(state, &read, models);
        requests.extend(state.take_requests());
    }
}
fn selected(state: &ChatModels, mode: Mode) -> Selection {
    let mut s = Selection::new(state.account, mode);
    state.catalog(mode).settle(&mut s, false);
    s
}

#[test]
fn matching_a_family_uses_the_same_visibility_and_name_rules_as_the_menu() {
    use ImageFamily::*;
    for (name, family) in [
        ("gpt-image-2", Gpt),
        ("gemini-3.1-flash-image", Gemini),
        ("Gemini-Nano-Banana-Pro", Gemini),
        ("jimeng_high_aes_general_v21_L", Jimeng),
        ("grok-imagine-image-2.0", Grok),
        ("gpt-image-wrapper/flux-1", Other),
        ("gemini-flux-images", Other),
    ] {
        assert_eq!(image_family(name), Some(family), "{name}");
        assert_eq!(model_mode(name), Some(Mode::Image));
    }
    for name in [
        "gpt-image-2-2026-04-21",
        "flux-video",
        "grok-imagine-video-1.5",
        "gpt-5.6-sol",
        "qwen-image-edit",
    ] {
        assert_eq!(image_family(name), None, "{name}");
        assert_ne!(model_mode(name), Some(Mode::Image));
    }
}

#[test]
fn limits_reads_to_three_including_queued_and_superseded_groups() {
    let mut state = xm();
    let request = state.begin_refresh(Refresh::Background).unwrap();
    assert!(state.begin_refresh(Refresh::Background).is_none());
    let names = ["a", "b", "c", "d", "e"];
    assert!(state.complete_groups(request, Ok(groups(&names))));
    assert!(!state.complete_groups(request, Ok(vec![])));
    let first = state.take_requests();
    assert_eq!(first.len(), 3);
    assert_eq!(state.progress().pending, 5);
    assert!(state.take_requests().is_empty());
    done(&mut state, &first[2], &["stale"]);
    let fourth = state.take_requests().pop().unwrap();
    assert_eq!(fourth.group(), "d");
    assert!(begin(&mut state, Refresh::Manual, groups(&names)).is_empty());
    assert!(state.begin_refresh(Refresh::Manual).is_none());
    assert!(!state.complete_models(&fourth, Ok(("d", ids(&["old"])))));
    let replacement = state.take_requests();
    assert_eq!(replacement.len(), 1);
    assert_eq!(replacement[0].group(), "c");
    assert!(state.take_requests().is_empty());
    assert!(!state.complete_models(&first[0], Err(Failure::Offline)));
    assert_eq!(state.take_requests().len(), 1);
    assert_eq!(state.progress().failed, 0);
}

#[test]
fn rejects_previous_accounts_reopened_windows_and_removed_then_regranted_groups() {
    let mut prior = xm();
    let old = begin(&mut prior, Refresh::Background, groups(&["GPT"]))
        .pop()
        .unwrap();
    for mut current in [
        xm(),
        ChatModels::new(account(Realm::Legacy)),
        ChatModels::new(AccountId::new(Realm::Xingmang, 8).unwrap()),
    ] {
        let new = current.begin_refresh(Refresh::Background).unwrap();
        assert!(!prior.complete_groups(new, Ok(vec![])));
        assert!(current.complete_groups(new, Ok(groups(&["GPT"]))));
        let active = current.take_requests().pop().unwrap();
        assert!(!current.complete_models(&old, Ok(("GPT", ids(&["wrong"])))));
        done(&mut current, &active, &["ok"]);
        assert!(!current.complete_models(&active, Err(Failure::Timeout)));
        let mut s = selected(&current, Mode::Text);
        if current.account != prior.account {
            assert_eq!(prior.target(&s), Err(Blocked::WrongAccount));
            assert!(!prior.catalog(Mode::Text).select(&mut s, "ok"));
        }
        assert_eq!(current.target(&s).unwrap().model, "ok");
    }
    assert!(begin(&mut prior, Refresh::Background, vec![]).is_empty());
    assert!(begin(&mut prior, Refresh::Background, groups(&["GPT"])).is_empty());
    assert!(!prior.complete_models(&old, Ok(("GPT", ids(&["old"])))));
    assert_eq!(prior.take_requests().len(), 1);
    assert!(prior.catalog(Mode::Text).menu().is_empty());
}

#[test]
fn site_defaults_survive_out_of_order_completion_but_not_an_explicit_pick() {
    for (realm, default) in [(Realm::Xingmang, "GPT"), (Realm::Legacy, "Codex_pro")] {
        let mut state = ChatModels::new(account(realm));
        let reads = begin(
            &mut state,
            Refresh::Background,
            groups(&["common", "GPT", "Codex_pro"]),
        );
        done(&mut state, &reads[0], &["gpt-5.6-sol", "another"]);
        let mut auto = selected(&state, Mode::Text);
        let mut picked = auto.clone();
        assert_eq!(auto.model(), "gpt-5.6-sol");
        assert!(state.catalog(Mode::Text).select(&mut picked, "another"));
        for read in reads.iter().skip(1).rev() {
            done(&mut state, read, &["gpt-5.6-sol", "another"]);
            let catalog = state.catalog(Mode::Text);
            catalog.settle(&mut auto, false);
            catalog.settle(&mut picked, false);
        }
        assert_eq!(auto.group(), default);
        assert_eq!((picked.group(), picked.model()), ("common", "another"));
        assert_eq!(state.target(&auto).unwrap().account, account(realm));
    }
}

#[test]
fn billing_uses_current_then_recommendation_then_finite_rate_then_directory_order() {
    let mut state = xm();
    let mut groups = groups(&["first", "second", "bad", "GPT", "renamed", "other"]);
    for (group, ratio) in groups.iter_mut().zip([0.5, 0.5, f64::NAN, 0., 2., -1.]) {
        group.ratio = Some(ratio);
    }
    groups[4].recommended = true;
    let mut reads = begin(&mut state, Refresh::Background, groups);
    while let Some(read) = reads.pop() {
        let models: &[&str] = match read.group() {
            "renamed" => &["x"],
            "GPT" => &["x", "y"],
            _ => &["x", "y", "z"],
        };
        done(&mut state, &read, models);
        reads.extend(state.take_requests());
    }
    let catalog = state.catalog(Mode::Text);
    for (current, model, group) in [
        ("", "x", "renamed"),
        ("second", "x", "second"),
        ("", "y", "GPT"),
        ("", "z", "first"),
        ("other", "z", "other"),
    ] {
        let mut s = Selection::restore(state.account, Mode::Text, current, model).unwrap();
        catalog.settle(&mut s, false);
        assert_eq!(s.group(), group);
    }
}

#[test]
fn restoration_waits_for_its_group_and_only_falls_back_after_every_read() {
    let mut state = xm();
    let reads = begin(
        &mut state,
        Refresh::Background,
        groups(&["first", "slow", "last"]),
    );
    let mut saved = Selection::restore(state.account, Mode::Text, "slow", "saved").unwrap();
    let mut missing = Selection::restore(state.account, Mode::Text, "slow", "old").unwrap();
    done(&mut state, &reads[0], &["a", "saved", "gpt-5.8-sol"]);
    let first = state.catalog(Mode::Text);
    first.settle(&mut saved, false);
    assert_eq!(saved.group(), "slow");
    assert_eq!(state.target(&saved), Err(Blocked::Loading));
    assert_eq!(selected(&state, Mode::Text).model(), "");
    done(&mut state, &reads[1], &["saved", "gpt-6.2-sol"]);
    state.catalog(Mode::Text).settle(&mut missing, false);
    assert_eq!(missing.model(), "old");
    done(
        &mut state,
        &reads[2],
        &["gpt-6.10-sol", "gpt-6.11-sol-fast", "gpt-7"],
    );
    let catalog = state.catalog(Mode::Text);
    catalog.settle(&mut missing, true);
    assert_eq!(missing.model(), "old");
    catalog.settle(&mut missing, false);
    assert_eq!(missing.model(), "gpt-6.10-sol");
    catalog.settle(&mut saved, false);
    assert_eq!(state.target(&saved).unwrap().group, "slow");
}

#[test]
fn background_additions_and_manual_refresh_keep_the_menu_but_recheck_turns() {
    let mut state = xm();
    ready(&mut state, &[("a", &["old"]), ("b", &["other"])]);
    let mut s = selected(&state, Mode::Text);
    let reads = begin(&mut state, Refresh::Background, groups(&["a", "b", "c"]));
    assert_eq!(reads.len(), 1);
    assert_eq!(reads[0].group(), "c");
    done(&mut state, &reads[0], &["third"]);
    let request = state.begin_refresh(Refresh::Background).unwrap();
    assert!(state.begin_refresh(Refresh::Manual).is_none());
    assert!(state.complete_groups(request, Ok(groups(&["a", "b", "c"]))));
    let refresh = state.take_requests();
    assert_eq!(refresh.len(), 3);
    assert_eq!(state.catalog(Mode::Text).menu()[0].items.len(), 3);
    assert_eq!(state.target(&s), Err(Blocked::Loading));
    for read in refresh {
        done(&mut state, &read, &["new"]);
        state.catalog(Mode::Text).settle(&mut s, false);
    }
    assert_eq!(s.label(), "old");
    let retry = s.clone();
    assert_eq!(state.target(&s), Err(Blocked::Unavailable));
    let menu = state.catalog(Mode::Text);
    assert!(!menu.select(&mut s, "old"));
    assert!(menu.select(&mut s, "new"));
    assert_eq!(state.target(&s).unwrap().model, "new");
    assert_eq!(state.target(&retry), Err(Blocked::Unavailable));
}

#[test]
fn removed_group_reports_a_billing_change_once_or_keeps_the_missing_model_named() {
    let mut state = xm();
    ready(
        &mut state,
        &[("old", &["only", "shared"]), ("GPT", &["shared"])],
    );
    let mut lost = selected(&state, Mode::Text);
    let mut moved = lost.clone();
    assert!(state.catalog(Mode::Text).select(&mut moved, "shared"));
    assert!(begin(&mut state, Refresh::Background, groups(&["GPT"])).is_empty());
    let catalog = state.catalog(Mode::Text);
    let notice = catalog.settle(&mut moved, false).unwrap();
    assert_eq!(
        notice.message(),
        "原分组「old」已不可用，已切换为「GPT」，此后按「GPT」分组计费。"
    );
    assert!(catalog.settle(&mut moved, false).is_none());
    assert_eq!(state.target(&moved).unwrap().group, "GPT");
    assert!(catalog.settle(&mut lost, false).is_none());
    assert_eq!(lost.label(), "only");
    assert_eq!(state.target(&lost), Err(Blocked::Unavailable));
}

#[test]
fn partial_and_total_failures_are_retryable_without_reusing_failed_models() {
    let mut state = xm();
    let reads = begin(&mut state, Refresh::Background, groups(&["a", "b"]));
    assert!(state.complete_models(&reads[0], Err(Failure::Timeout)));
    assert_eq!(state.progress().hint(), None);
    done(&mut state, &reads[1], &["good"]);
    assert!(state.progress().hint().unwrap().starts_with("部分分组"));
    let mut s = selected(&state, Mode::Text);
    assert_eq!(state.target(&s).unwrap().model, "good");
    assert!(begin(&mut state, Refresh::Background, groups(&["a", "b"])).is_empty());
    for read in begin(&mut state, Refresh::Manual, groups(&["a", "b"])) {
        assert!(state.complete_models(&read, Ok(("wrong", ids(&["wrong"])))));
    }
    assert!(state.catalog(Mode::Text).menu().is_empty());
    assert_eq!(
        state.progress().hint(),
        Some("未获取到模型，请点击「刷新模型」")
    );
    assert_eq!(state.target(&s), Err(Blocked::ReadFailed));
    for read in begin(&mut state, Refresh::Manual, groups(&["a", "b"])) {
        done(&mut state, &read, &["good"]);
    }
    state.catalog(Mode::Text).settle(&mut s, false);
    assert_eq!(state.progress().hint(), None);
    assert_eq!(state.target(&s).unwrap().model, "good");
}

#[test]
fn group_list_errors_keep_last_good_state_and_empty_success_removes_it() {
    let mut state = xm();
    ready(&mut state, &[("GPT", &["a"])]);
    let s = selected(&state, Mode::Text);
    for result in [
        Err(Failure::Offline),
        Ok(groups(&["a", " a "])),
        Ok(groups(&["bad\0name"])),
    ] {
        let req = state.begin_refresh(Refresh::Background).unwrap();
        assert!(state.complete_groups(req, result));
        assert!(state.progress().group_error.is_some());
        assert!(state.target(&s).is_ok());
    }
    assert!(begin(&mut state, Refresh::Background, vec![]).is_empty());
    assert_eq!(state.target(&s), Err(Blocked::Unavailable));
    assert_eq!(
        begin(&mut state, Refresh::Background, groups(&["GPT"])).len(),
        1
    );
}

#[test]
fn one_ordered_vendor_menu_excludes_duplicates_hidden_and_unrecognized_video_models() {
    let mut state = xm();
    ready(
        &mut state,
        &[
            (
                "a",
                &[
                    "other",
                    "kimi-k2",
                    "claude-test",
                    "o3-mini",
                    "qwen3",
                    "glm",
                    "gpt-5.6-sol",
                    "MiniMax-M2",
                    "grok-4",
                    "deepseek",
                    "gemini-pro",
                    "jimeng-4.0",
                    "veo3",
                    "minimax-h3-pro",
                    "sora-2",
                    "video",
                    "bad\0id",
                ],
            ),
            (
                "b",
                &[
                    "other",
                    " o3-mini ",
                    "o3-mini",
                    "gpt-image-2-2026-04-21",
                    "gpt-image-2",
                ],
            ),
        ],
    );
    let menu = state.catalog(Mode::Text).menu();
    assert_eq!(
        menu.iter()
            .map(|section| section.vendor)
            .collect::<Vec<_>>(),
        [
            "OpenAI",
            "Claude",
            "Gemini",
            "Grok",
            "DeepSeek",
            "通义千问",
            "智谱 GLM",
            "Kimi",
            "MiniMax",
            "即梦",
            "其他"
        ]
    );
    assert_eq!(
        menu[0]
            .items
            .iter()
            .map(|item| item.model)
            .collect::<Vec<_>>(),
        ["o3-mini", "gpt-5.6-sol"]
    );
    assert_eq!(menu.last().unwrap().items.len(), 1);
    assert_eq!(state.catalog(Mode::Image).menu()[0].items.len(), 1);
    assert!(state.catalog(Mode::Video).menu().is_empty());
}

#[test]
fn media_prefers_image_groups_and_merges_official_preview_and_short_aliases() {
    let mut state = xm();
    let mut meta = groups(&["GPT", "画图", "图片模型"]);
    meta[1].image = true;
    let reads = begin(&mut state, Refresh::Background, meta);
    done(
        &mut state,
        &reads[0],
        &[
            "text",
            "gemini-3-pro-image",
            "gpt-image-2",
            "grok-imagine-video-1.5",
        ],
    );
    done(
        &mut state,
        &reads[1],
        &[
            "not-text",
            "nano-banana-pro",
            "gemini-3-pro-image-preview",
            "gemini-3.1-flash-image",
            "gpt-image-2",
            "gpt-image-2.5-flare",
            "grok-imagine-video-1.5",
        ],
    );
    done(
        &mut state,
        &reads[2],
        &[
            "gpt-image-2.6-flare",
            "gpt-image-2",
            "nano-banana-3",
            "minimax-h3-base",
        ],
    );
    let mut s = selected(&state, Mode::Text);
    assert_eq!(state.catalog(Mode::Text).menu()[0].items.len(), 1);
    let image = state.catalog(Mode::Image);
    assert!(image.select_mode(&mut s));
    assert_eq!((s.model(), s.group()), ("gpt-image-2.6-flare", "图片模型"));
    assert!(image.select(&mut s, "gpt-image-2"));
    assert_eq!(s.group(), "图片模型");
    let mut old =
        Selection::restore(state.account, Mode::Image, "GPT", "gemini-3-pro-image").unwrap();
    image.settle(&mut old, false);
    assert_eq!((old.group(), old.model()), ("画图", "nano-banana-pro"));
    assert_eq!(old.label(), "Nano Banana Pro");
    let menu = image.menu();
    assert_eq!(
        menu[1].items.iter().map(|i| i.label).collect::<Vec<_>>(),
        ["Nano Banana 3", "Nano Banana 2", "Nano Banana Pro"]
    );
    assert!(state.catalog(Mode::Video).select_mode(&mut s));
    assert_eq!((s.model(), s.group()), ("grok-imagine-video-1.5", "画图"));
    let mut legacy = ChatModels::new(account(Realm::Legacy));
    ready(&mut legacy, &[("GPT", &["grok-imagine-video-1.5"])]);
    assert!(legacy.catalog(Mode::Video).menu().is_empty());
}

#[test]
fn model_protocol_keeps_supported_families_and_applies_utf16_limits() {
    let mut state = xm();
    let raw = [
        "gpt-image-3",
        "jimeng_x",
        "grok-imagine-image-pro",
        "gemini-3.1-pro-image",
        "gemini-nano-banana-2.1",
        "dall-e-3",
        "imagen-4",
        "vendor/qwen-image",
        "z-image-turbo",
        "wanx2.1-t2i",
        "flux.1",
        "x-seedream4",
        "minimax-h3-fast",
        "grok-imagine-video-2",
        "seedance-1",
        "vendor/i2v",
        "vendor/sora2",
        "sora_image",
        "qwen-image-edit",
        "x",
    ];
    ready(&mut state, &[("GPT", &raw)]);
    let count = |mode| {
        state
            .catalog(mode)
            .menu()
            .iter()
            .map(|s| s.items.len())
            .sum::<usize>()
    };
    assert_eq!(count(Mode::Image), 12);
    assert_eq!(count(Mode::Video), 2);
    assert_eq!(count(Mode::Text), 3);
    assert!(identifier(&"🖼".repeat(64)).is_some());
    assert!(identifier(&"🖼".repeat(65)).is_none());
}

#[test]
fn reads_legacy_multiplier_text_without_treating_invalid_values_as_free() {
    for (input, expected) in [
        ("  +.5x", 0.5),
        ("2.25 倍", 2.25),
        ("1.2e-1", 0.12),
        ("1e?", 1.0),
        ("0", 0.0),
    ] {
        assert_eq!(Group::parse_ratio(input), Some(expected));
    }
    for invalid in ["", "n/a", "-0.1", "1e999", "NaN", "Infinity", "x1", "倍"] {
        assert_eq!(Group::parse_ratio(invalid), None);
    }
}

#[test]
fn a_cached_menu_cannot_confirm_a_new_billing_group_before_its_read_finishes() {
    let mut state = xm();
    ready(&mut state, &[("a", &["m"]), ("b", &["m"])]);
    let mut s = selected(&state, Mode::Text);
    assert_eq!(s.group(), "a");
    let reads = begin(&mut state, Refresh::Manual, groups(&["b"]));
    let cached = state.catalog(Mode::Text);
    assert_eq!(cached.menu()[0].items[0].model, "m");
    assert!(cached.settle(&mut s, false).is_none());
    assert_eq!(s.group(), "a");
    assert_eq!(state.target(&s), Err(Blocked::Loading));
    done(&mut state, &reads[0], &["m"]);
    assert_eq!(
        state.catalog(Mode::Text).settle(&mut s, false).unwrap().to,
        "b"
    );
}

#[test]
fn a_later_background_grant_does_not_replace_a_remembered_model_missing_at_first_load() {
    let mut state = xm();
    let mut saved = Selection::restore(state.account, Mode::Text, "lost", "remembered").unwrap();
    assert!(begin(&mut state, Refresh::Background, vec![]).is_empty());
    state.catalog(Mode::Text).settle(&mut saved, false);
    let read = begin(&mut state, Refresh::Background, groups(&["new"]))
        .pop()
        .unwrap();
    done(&mut state, &read, &["new-model"]);
    state.catalog(Mode::Text).settle(&mut saved, false);
    assert_eq!(saved.model(), "remembered");
    assert_eq!(state.target(&saved), Err(Blocked::Unavailable));
    assert_eq!(selected(&state, Mode::Text).model(), "new-model");
}
