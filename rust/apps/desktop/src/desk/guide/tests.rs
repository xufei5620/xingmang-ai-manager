use super::{catalog::catalog, model::*};

#[test]
fn only_forward_scroll_advances_progress_and_search_seeks_are_not_reading() {
    use Movement::*;
    let first = Position {
        top: 0.,
        height: 640.,
        extent: 840.,
    };
    let middle = Position { top: 450., ..first };
    let end = Position { top: 840., ..first };
    let steps = [-260., 54., 301., 660.];
    assert_eq!(
        first.movement(None, Some(3), &[160., 450., 830., 1130.]),
        Some(Seek(840.))
    );
    assert_eq!(end.movement(None, None, &steps), None);
    assert_eq!(
        middle.movement(Some(first), None, &steps),
        Some(Read {
            step: 1,
            completed: Some(1)
        })
    );
    assert_eq!(
        middle.movement(Some(end), None, &steps),
        Some(Read {
            step: 1,
            completed: None
        })
    );
    assert_eq!(
        end.movement(Some(middle), None, &[-650., -336., -89., 270.]),
        Some(Read {
            step: 3,
            completed: Some(4)
        })
    );
    let resized = Position {
        height: 420.,
        ..end
    };
    assert_eq!(resized.movement(Some(middle), None, &steps), None);
}

#[test]
fn catalog_preserves_platform_and_account_boundaries() {
    for linux in [false, true] {
        for legacy in [false, true] {
            let list = Directory::new(catalog(linux, legacy));
            let steps = list
                .topics
                .iter()
                .map(|topic| topic.steps.len())
                .sum::<usize>();
            assert_eq!(
                list.counts,
                if linux {
                    [17, 3, 8, 2, 4]
                } else {
                    [22, 6, 10, 2, 4]
                }
            );
            assert_eq!(steps, if linux { 66 } else { 89 });
            let mut ids = std::collections::BTreeSet::new();
            for topic in &list.topics {
                assert!(ids.insert(topic.id));
                assert!(!topic.steps.is_empty() && topic.minutes > 0);
                let text = topic.search_text();
                assert!(!text.contains("gemini cli") && !text.contains("opencode"));
                if linux {
                    assert!(
                        !text.contains("桌面端") && !text.contains("mac 上"),
                        "{}",
                        topic.id
                    );
                }
                if legacy {
                    assert!(
                        !text.contains("星芒账号") && !text.contains("注册入口"),
                        "{}",
                        topic.id
                    );
                }
            }
            let start = &list.topics[0];
            assert_eq!(
                start.steps[0].title,
                if legacy {
                    "登录历史账号"
                } else {
                    "登录星芒账号"
                }
            );
            assert_eq!(
                start.steps[1].title,
                if linux {
                    "安装 Codex CLI"
                } else {
                    "安装 Codex 桌面端"
                }
            );
            if linux {
                let cli = list.topics.iter().find(|t| t.id == "cli").unwrap();
                assert_eq!(cli.steps[0].example, Some("sudo apt install -y git"));
            }
        }
    }
}

#[test]
fn article_actions_point_to_available_native_destinations() {
    use Destination::*;
    for linux in [true, false] {
        let topics = catalog(linux, true);
        let actions = |id| {
            topics
                .iter()
                .find(|t| t.id == id)
                .unwrap()
                .steps
                .iter()
                .map(|s| s.destination)
                .collect::<Vec<_>>()
        };
        assert_eq!(actions("safety"), [Backups, Version, Privacy]);
        assert_eq!(actions("chat"), [Chat; 4]);
        assert_eq!(actions("phone-remote"), [Remote; 4]);
        assert_eq!(actions("account"), [Account, Keys, Home, Usage]);
        assert_eq!(actions("trouble").last(), Some(&Support));
        assert_eq!(
            Category::ALL.map(Category::label),
            ["全部", "入门", "工具", "账号与费用", "出问题时"]
        );
    }
}

#[test]
fn a_note_search_in_the_full_catalog_and_clear_match_the_native_probe() {
    for linux in [false, true] {
        for legacy in [false, true] {
            let mut list = Directory::new(catalog(linux, legacy));
            list.filter(Category::All, "Quota exceeded");
            assert_eq!(list.words, ["quota", "exceeded"]);
            let [index] = list.visible[..] else {
                panic!("expected a single topic")
            };
            let topic = &list.topics[index];
            assert_eq!(topic.id, "messages");
            assert_eq!(topic.first_hit(&list.words), Some(2));
            assert!(contains_word(topic.steps[2].extra[1].0, &list.words));
            list.filter(Category::All, "");
            assert_eq!(list.visible.len(), list.topics.len());
            assert!(list.words.is_empty());
        }
    }
}

#[test]
fn searches_include_notes_and_examples_and_keep_neighbors_inside_the_filter() {
    let mut list = Directory::new(catalog(false, false));
    list.filter(Category::Trouble, "  Quota  EXCEEDED  ");
    assert_eq!(list.visible.len(), 1);
    let message = list.visible[0];
    assert_eq!(list.topics[message].id, "messages");
    assert_eq!(list.topics[message].first_hit(&list.words), Some(2));
    assert_eq!(list.neighbors(message), (None, None));
    list.filter(Category::Start, "橘猫 水彩");
    assert_eq!(list.topics[list.visible[0]].id, "chat");
    list.filter(Category::Tools, "橘猫 水彩");
    assert_eq!(list.counts, [1, 1, 0, 0, 0]);
    assert!(list.visible.is_empty());
    list.filter(Category::Account, "");
    let [first, second] = list.visible[..] else {
        panic!("two account tutorials")
    };
    assert_eq!(list.neighbors(first), (None, Some(second)));
    assert_eq!(list.neighbors(second), (Some(first), None));
    assert_eq!(search_words(&"题".repeat(210))[0].chars().count(), 200);
}

#[test]
fn highlights_use_original_utf8_boundaries_and_merge_overlap() {
    let text = "İ 安装报错怎么办？🐱 Mac 上装 Python，再用 brew install python";
    let ranges = hits(text, &search_words("i 安装 装报错 BREW python 🐱"));
    let matched = ranges.into_iter().map(|r| &text[r]).collect::<Vec<_>>();
    assert_eq!(
        matched,
        ["İ", "安装报错", "🐱", "Python", "brew", "i", "python"]
    );
}

#[test]
fn restore_merges_only_known_steps_and_never_moves_live_progress_back() {
    let topics = catalog(false, false);
    let mut p = Progress::default();
    let topic = &topics[0];
    assert_eq!(p.card(topic).action, "开始");
    assert!(p.advance(topic, 2));
    assert!(!p.advance(topic, 1));
    assert_eq!(p.card(topic).resume, 2);
    assert_eq!(p.card(topic).action, "继续");
    assert_eq!(p.card(topic).text, "已完成 2 / 4 步");
    for invalid in [b"[]".as_slice(), b"null", b"{", &[b' '; 4001]] {
        assert!(!p.restore(invalid, &topics));
    }
    assert!(p.restore(
        br#"{"start":1,"install":999,"config":-1,"bad":2,"chat":1.5,"launch":"2"}"#,
        &topics
    ));
    assert_eq!(p.encode(), br#"{"install":4,"start":2}"#);
    let mut reopened = Progress::default();
    assert!(reopened.restore(&p.encode(), &topics));
    assert_eq!(reopened.card(topic).resume, 2);
    assert!(reopened.advance(topic, usize::MAX));
    assert_eq!(reopened.card(topic).resume, 0);
    assert_eq!(reopened.card(topic).action, "再看一遍");
    assert!(!reopened.advance(topic, 2));
}
