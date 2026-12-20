use super::*;
use serde_json::json;

fn merge(inventory: &mut Inventory, provider: &str, items: Value) -> Option<()> {
    let snapshot = json!({"provider": provider, "items": items});
    inventory.merge(&serde_json::to_vec(&snapshot).unwrap())
}

#[test]
fn bundled_recommendations_match_the_project_catalog_and_do_not_invent_installs() {
    let inventory = Inventory::catalog();
    let catalog: Value = serde_json::from_str(CATALOG).unwrap();
    assert!(!inventory.partial);
    assert!(inventory.loaded.is_empty());
    assert_eq!(
        inventory.entries.len(),
        catalog["items"].as_array().unwrap().len()
    );
    assert!(
        inventory
            .entries
            .iter()
            .all(|entry| entry.installs.is_empty())
    );
    let browser = inventory
        .entries
        .iter()
        .find(|e| e.id == "browser")
        .unwrap();
    assert!(browser.matches(
        Some(Family::Grok),
        &["mcp", "浏览器", "playwright", "browser"]
    ));
    assert!(!browser.matches(None, &["浏览器", "github"]));
    let plugin = inventory
        .entries
        .iter()
        .find(|e| e.name == "代码审查")
        .unwrap();
    assert!(plugin.matches(Some(Family::Claude), &["插件", "anthropic", "code-review"]));
    assert!(!plugin.matches(Some(Family::Gpt), &[]));
    assert_eq!(plugin.group, Group::Coding);
}

#[test]
fn installed_copies_merge_by_connection_or_exact_market_and_keep_each_scope() {
    let mut inventory = Inventory::catalog();
    merge(
        &mut inventory,
        "claude",
        json!([
            {"kind":"mcp","id":"browser","installed":true,"scope":"user"},
            {"kind":"mcp","id":"browser","installed":true,"scope":"project","health":"failed"},
            {"kind":"plugin","id":"sample@one","installed":true,"scope":"project"},
            {"kind":"plugin","id":"sample@two","installed":true,"scope":"user"},
            {"kind":"plugin","id":"embedded","installed":true,"scope":"builtin"}
        ]),
    )
    .unwrap();
    merge(
        &mut inventory,
        "codex",
        json!([
            {"kind":"mcp","id":"browser","installed":true,"scope":"user","enabled":false},
            {"kind":"plugin","id":"sample@one","installed":true}
        ]),
    )
    .unwrap();
    let installed: Vec<_> = inventory
        .entries
        .iter()
        .filter(|e| !e.installs.is_empty())
        .collect();
    assert_eq!(installed.len(), 3);
    assert_eq!(installed[0].name, "浏览器");
    assert_eq!(installed[0].installs.len(), 3);
    assert_eq!(installed[0].warning(), Some("连接失败"));
    assert!(installed[0].installs[2].disabled);
    assert_eq!(installed[1].installs.len(), 2);
    assert_eq!(installed[1].supported, [Family::Claude, Family::Gpt]);
    assert_eq!(installed[2].id, "sample@two");
}

#[test]
fn skills_merge_by_name_while_builtin_skills_remain_separate_and_codex_only() {
    let mut inventory = Inventory::catalog();
    merge(
        &mut inventory,
        "codex",
        json!([
            {"kind":"skill","name":"同名","installed":true,"scope":"builtin"},
            {"kind":"skill","name":"同名","installed":true,"scope":"user","id":"hidden/SKILL.md"},
            {"kind":"skill","name":"unused","installed":false}
        ]),
    )
    .unwrap();
    merge(
        &mut inventory,
        "grok",
        json!([
            {"kind":"skill","name":"同名","installed":true,"scope":"user"}
        ]),
    )
    .unwrap();
    let skills: Vec<_> = inventory
        .entries
        .iter()
        .filter(|e| e.kind == Kind::Skill)
        .collect();
    assert_eq!(skills.len(), 2);
    assert_eq!(skills[0].group, Group::Builtin);
    assert!(!skills[0].matches(Some(Family::Grok), &[]));
    assert_eq!(skills[1].installs.len(), 2);
    assert!(skills[1].matches(Some(Family::Claude), &["技能", "同名"]));
    assert!(!skills[1].matches(None, &["hidden"]));
}

#[test]
fn malformed_names_and_credential_fields_never_become_searchable_content() {
    assert!(name_part("task-scheduler"));
    assert!(!name_part("demo-sk-example"));
    let mut inventory = Inventory::catalog();
    merge(&mut inventory, "claude", json!([
        {"kind":"mcp","id":"notes","installed":true,"health":"needs-auth",
         "description":"sensitive-example","name":"sensitive-example","source":{"locator":"sensitive-example"}},
        {"kind":"skill","name":"sk-example","installed":true},
        {"kind":"plugin","id":"name@one@two","installed":true},
        {"kind":"skill","name":"x\u{202e}y","installed":true},
        {"kind":"mcp","id":"https://invalid.test","installed":true},
        {"kind":"mcp","id":"notes","provider":"grok","installed":true}
    ])).unwrap();
    assert!(inventory.partial);
    assert!(
        inventory
            .entries
            .iter()
            .all(|entry| !entry.matches(None, &["sensitive-example"]))
    );
    let last = inventory.entries.last().unwrap();
    assert_eq!(last.id, "notes");
    assert_eq!(last.installs.len(), 1);
    assert_eq!(last.warning(), Some("需要登录授权"));
}

#[test]
fn selection_is_limited_to_named_snapshots_and_valid_provider_shapes() {
    for file in [
        "auth.json",
        "config.toml",
        "settings.json",
        "extensions.json.bak",
    ] {
        assert!(!snapshot_path(Path::new(file)));
    }
    assert!(snapshot_path(Path::new("Claude.EXTENSIONS.JSON")));
    let mut inventory = Inventory::catalog();
    assert!(merge(&mut inventory, "retired", json!([])).is_none());
    assert!(merge(&mut inventory, "grok", json!([{"kind":"unknown"}])).is_none());
    assert!(merge(&mut inventory, "grok", json!([])).is_some());
    assert!(merge(&mut inventory, "grok", json!([])).is_none());
    assert_eq!(inventory.loaded, [Family::Grok]);
}

#[test]
fn bounded_file_reads_preserve_valid_siblings_and_sort_visible_skills() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("codex.extensions.json");
    let snapshot = json!({"provider":"codex","items":[
        {"kind":"skill","name":"zebra","installed":true},
        {"kind":"skill","name":"alpha","installed":true},
        {"kind":"plugin","id":"design@openai-api-curated","installed":false,"operations":{"install":true}}
    ]});
    std::fs::write(&path, serde_json::to_vec(&snapshot).unwrap()).unwrap();
    let inventory =
        read_files(&[path.clone(), dir.path().join("missing.extensions.json")]).unwrap();
    assert!(inventory.partial);
    assert_eq!(inventory.loaded, [Family::Gpt]);
    let skills: Vec<_> = inventory
        .entries
        .iter()
        .filter(|e| e.kind == Kind::Skill)
        .map(|e| e.name.as_str())
        .collect();
    assert_eq!(skills, ["alpha", "zebra"]);
    let official = inventory
        .entries
        .iter()
        .find(|e| e.group == Group::Gpt)
        .unwrap();
    assert!(official.installs.is_empty());
    std::fs::write(&path, vec![b' '; MAX_BYTES + 1]).unwrap();
    assert!(read_files(&[path]).is_err());
}
