//! 每一条都跟 TypeScript 那边算出来的答案比：两边有一处判得不一样就红。

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::protocol::{self, Confirmation, Control, DialogLine, Failure, Observation, Operation, Role, Target, Window};
use crate::rules::{self, Act, Aim, Dialog, KeyEffect, Retreat, Risk, Word, dialog::Words};

fn read(source: &str) -> Value {
    serde_json::from_str(source).unwrap()
}

fn examples<T: DeserializeOwned>(name: &str) -> T {
    let mut all = read(include_str!("../rules/examples.json"));
    serde_json::from_value(all[name].take()).unwrap_or_else(|error| panic!("{name}: {error}"))
}

/// 一次把判得不一样的都列出来，不是改一条才看见下一条。
fn expect_none(what: &str, wrong: Vec<String>) {
    assert!(wrong.is_empty(), "{what}: {} answers differ\n{}", wrong.len(), wrong.iter().take(20).cloned().collect::<Vec<_>>().join("\n"));
}

#[test]
fn speaks_the_same_protocol() {
    let source = read(include_str!("../rules/rules.json"))["protocol"].take();
    let all = |name: &str| source[name].as_array().unwrap().clone();
    assert_eq!(source["version"], protocol::VERSION);
    assert_eq!(source["line"]["requestBytes"], protocol::REQUEST_BYTES);
    for (name, value) in [
        ("windows", protocol::MAX_WINDOWS),
        ("nodes", protocol::MAX_NODES),
        ("depth", protocol::MAX_DEPTH as usize),
        ("nameLength", protocol::NAME_LENGTH),
        ("rowLength", protocol::ROW_LENGTH),
        ("dialogLength", protocol::DIALOG_LENGTH),
        ("dialogLines", protocol::DIALOG_LINES),
        ("titleLength", protocol::TITLE_LENGTH),
        ("pathLength", protocol::PATH_LENGTH),
        ("imageBase64", protocol::IMAGE_BASE64),
        ("imageEdge", protocol::IMAGE_EDGE as usize),
    ] {
        assert_eq!(source["limits"][name], value, "{name}");
    }
    for role in all("roles") {
        let read: Role = serde_json::from_value(role.clone()).unwrap();
        assert_eq!(serde_json::to_value(read).unwrap(), role);
    }
    for failure in all("failures") {
        let read: Failure = serde_json::from_value(failure.clone()).unwrap();
        assert_eq!(serde_json::to_value(read).unwrap(), failure);
    }
    // The enum of failures ends with `Internal`: none may be missing over there.
    assert_eq!(all("failures").len(), Failure::Internal as usize + 1);
    assert_eq!(all("operations").len(), Operation::Abort as usize + 1);
    for operation in all("operations") {
        serde_json::from_value::<Operation>(operation).unwrap();
    }
}

#[test]
fn reads_text_the_same_way() {
    let rows: Vec<(String, String, String)> = examples("text");
    assert!(rows.len() > 100);
    expect_none(
        "text",
        rows.iter()
            .filter(|(value, normal, compact)| rules::normalize(value) != *normal || rules::compact(value) != *compact)
            .map(|(value, normal, _)| format!("{value:?} -> {:?}, expected {normal:?}", rules::normalize(value)))
            .collect(),
    );
}

#[test]
fn reads_buttons_the_same_way() {
    let rows: Vec<(String, Option<Word>, bool)> = examples("commands");
    assert!(rows.len() > 500);
    expect_none(
        "commands",
        rows.iter()
            .filter(|(value, risk, harmless)| rules::find_risk_word(value) != *risk || rules::is_harmless_command(value) != *harmless)
            .map(|row| format!("{row:?} -> {:?} {}", rules::find_risk_word(&row.0), rules::is_harmless_command(&row.0)))
            .collect(),
    );
    let rows: Vec<(String, bool)> = examples("statuses");
    assert!(rows.len() > 500);
    expect_none("statuses", rows.iter().filter(|(value, status)| rules::is_status_text(value) != *status).map(|row| format!("{row:?}")).collect());
    type Row = (String, Option<Vec<DialogLine>>, Option<Word>, bool, bool, Option<Retreat>);
    let rows: Vec<Row> = examples("retreats");
    expect_none(
        "retreats",
        rows.iter()
            .filter(|(name, dialog, risk, inside, title_bar, expected)| rules::read_retreat(name, dialog.as_deref().map(Words::of).as_ref(), *risk, *inside, *title_bar) != *expected)
            .map(|row| format!("{row:?}"))
            .collect(),
    );
}

#[test]
fn sorts_what_a_dialog_says_the_same_way() {
    let rows: Vec<(Vec<DialogLine>, Words)> = examples("dialogs");
    assert!(rows.len() > 300);
    expect_none("dialogs", rows.iter().filter(|(lines, words)| Words::of(lines) != *words).map(|(lines, words)| format!("{lines:?}\n  {:?}\n  expected {words:?}", Words::of(lines))).collect());
}

#[test]
fn reads_titles_the_same_way() {
    let rows: Vec<(String, Option<String>)> = examples("screens");
    expect_none("screens", rows.iter().filter(|(title, kind)| rules::is_sensitive_title(title) != kind.is_some()).map(|row| format!("{row:?}")).collect());
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Program {
    executable_path: String,
    original_name: Option<String>,
    product_name: Option<String>,
    description: Option<String>,
    company_name: Option<String>,
    signer: Option<String>,
    window_class: String,
}

#[test]
fn blocks_the_same_programs() {
    let rows: Vec<(Program, Option<String>)> = examples("programs");
    let own: String = examples("ownDirectory");
    assert!(rows.len() > 500);
    let seen: Observation = examples("seen");
    let blocked = |program: &Program| {
        let window = Window {
            executable_path: program.executable_path.clone(),
            original_name: program.original_name.clone(),
            product_name: program.product_name.clone(),
            description: program.description.clone(),
            company_name: program.company_name.clone(),
            signer: program.signer.clone(),
            window_class: program.window_class.clone(),
            ..seen.window.clone()
        };
        rules::blocked_program(&window, Some(&own))
    };
    expect_none(
        "programs",
        rows.iter().filter(|(program, group)| blocked(program) != group.as_deref()).map(|(program, group)| format!("{program:?}: {:?}, expected {group:?}", blocked(program))).collect(),
    );
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProgramFile {
    executable_path: String,
    signer: Option<String>,
    signature_trusted: bool,
    digest: Option<String>,
}

#[derive(Debug, PartialEq, Deserialize)]
struct Known {
    program: String,
    signer: Option<String>,
    digest: Option<String>,
}

#[test]
fn knows_a_program_by_the_same_things() {
    for (file, expected) in examples::<Vec<(ProgramFile, Option<Known>)>>("identities") {
        let found = rules::identify(&file.executable_path, file.signer.as_deref(), file.signature_trusted, file.digest.as_deref());
        assert_eq!(found.map(|found| Known { program: found.program, signer: found.signer, digest: found.digest }), expected, "{file:?}");
    }
}

#[test]
fn knows_what_is_only_the_word_on_a_button() {
    for word in ["取消", "确 定", "保存(S)", "关闭", "返回", "×", "否", "刷新", "新增客户", "提交", "删除", "付款", "OK", "Cancel", "Delete", "Pay", "Refresh"] {
        assert!(rules::is_button_word(word), "{word}");
    }
    // As soon as it says anything it is something the dialog says.
    for said in ["", " ", "换个颜色", "处理好了", "提交了 3 张", "确定要删除这 3 条记录吗？", "要保存吗", "保存成功", "张三", "8", "Deleted 3 rows", "Pay now or later?"]
    {
        assert!(!rules::is_button_word(said), "{said}");
    }
}

#[test]
fn asks_about_the_same_formulas() {
    let rows: Vec<(String, Option<String>, bool, bool)> = examples("formulas");
    expect_none("formulas", rows.iter().filter(|(text, existing, replace, asks)| rules::may_reach_outside(text, existing.as_deref(), *replace) != *asks).map(|row| format!("{row:?}")).collect());
}

#[derive(Debug, Deserialize)]
struct Shown {
    role: Role,
    name: String,
    value: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Asked {
    dialog: Option<Vec<DialogLine>>,
    #[serde(default)]
    dialog_unread: bool,
    #[serde(default)]
    in_dialog: bool,
    #[serde(default)]
    in_title_bar: bool,
}

impl Asked {
    fn words(&self) -> Option<Words> {
        self.dialog.as_deref().map(Words::of)
    }

    fn dialog<'a>(&self, words: Option<&'a Words>) -> Dialog<'a> {
        Dialog { words, unread: self.dialog_unread, inside: self.in_dialog, title_bar: self.in_title_bar }
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", rename_all_fields = "camelCase")]
enum Action {
    Click {
        count: u8,
        control: Option<Shown>,
        around: Option<Shown>,
        #[serde(default)]
        around_unread: bool,
        #[serde(flatten)]
        dialog: Asked,
    },
    Key {
        effect: KeyEffect,
        focused: Option<Shown>,
        #[serde(flatten)]
        dialog: Asked,
    },
    Type {
        control: Option<Shown>,
        text: String,
        replace: bool,
    },
}

fn control(shown: &Option<Shown>) -> Option<Control> {
    shown.as_ref().map(|shown| Control { reference: "e1".into(), depth: 1, role: shown.role, name: shown.name.clone(), value: shown.value.clone(), enabled: true, focused: false, bounds: None })
}

#[test]
fn judges_every_action_the_same_way() {
    let rows: Vec<(Action, Option<String>)> = examples("risks");
    assert!(rows.len() > 1_000);
    let judge = |action: &Action| {
        let risk = match action {
            Action::Click { count, control: shown, around, around_unread, dialog } => {
                let words = dialog.words();
                rules::classify(&Act::Click { control: control(shown).as_ref(), around: control(around).as_ref(), around_unread: *around_unread, count: *count, dialog: dialog.dialog(words.as_ref()) })
            }
            Action::Key { effect, focused, dialog } => rules::classify(&Act::Key { effect: *effect, focused: control(focused).as_ref(), dialog: dialog.dialog(dialog.words().as_ref()) }),
            Action::Type { control: shown, text, replace } => rules::classify(&Act::Type { control: control(shown).as_ref(), text, replace: *replace }),
        };
        match risk {
            Risk::Plain => None,
            Risk::Payment => Some("payment"),
            Risk::Password => Some("password"),
            Risk::Confirm(Confirmation::Submit) => Some("submit"),
            Risk::Confirm(Confirmation::Delete) => Some("delete"),
            Risk::Confirm(Confirmation::Unrecognized) => Some("unrecognized"),
        }
    };
    expect_none(
        "risks",
        rows.iter().filter(|(action, expected)| judge(action) != expected.as_deref()).map(|(action, expected)| format!("{action:?}: {:?}, expected {expected:?}", judge(action))).collect(),
    );
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Step {
    Look,
    Input { pointed: bool },
}

#[test]
fn stops_at_the_same_windows() {
    let target: Target = examples("target");
    let own: String = examples("ownDirectory");
    let base: Value = examples("seen");
    let rows: Vec<(String, Value, Step, Option<Failure>)> = examples("targets");
    assert!(rows.len() > 80);
    for (name, change, step, expected) in rows {
        let mut seen = base.clone();
        for (key, value) in change.as_object().unwrap() {
            seen[key] = value.clone();
        }
        let seen: Observation = serde_json::from_value(seen).unwrap();
        let aim = match step {
            Step::Look => Aim::Look,
            Step::Input { pointed } => Aim::Input { pointed },
        };
        assert_eq!(rules::check_target(&target, &seen, aim, Some(&own)).err(), expected, "{name}, {aim:?}");
    }
}

#[test]
fn wants_the_same_nod_that_was_given() {
    let risk = Risk::Confirm(Confirmation::Submit);
    assert_eq!(rules::check_confirmation(risk, None), Err(Failure::NeedsConfirmation));
    assert_eq!(rules::check_confirmation(risk, Some(Confirmation::Unrecognized)), Err(Failure::ControlChanged));
    assert_eq!(rules::check_confirmation(risk, Some(Confirmation::Submit)), Ok(()));
    // No nod opens these.
    assert_eq!(rules::check_confirmation(Risk::Payment, Some(Confirmation::Submit)), Err(Failure::BlockedPayment));
    assert_eq!(rules::check_confirmation(Risk::Password, Some(Confirmation::Submit)), Err(Failure::BlockedPassword));
}
