//! 助手自己再核一遍的那些规矩。名单、词表和写法都来自 `rules/rules.json`，那份由 TypeScript 生成；
//! 这里只有“怎么用它们”，跟 `electron/desktop-control/` 里同名的几个文件一一对应，用 `rules/examples.json` 逐条比过。

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use serde::Deserialize;

use crate::pattern::Pattern;
use dialog::{Words, matches, risk_of_all};

pub mod dialog;

use crate::protocol::{Confirmation, Control, Failure, Observation, Role, Session, Target, Window};

#[derive(Deserialize)]
struct Source {
    programs: Programs,
    screens: Screens,
    commands: Commands,
    dialogs: dialog::Source,
    risks: Risks,
    formulas: Formulas,
    keys: HashMap<String, KeyEffect>,
    text: Text,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Programs {
    names: HashMap<String, Vec<String>>,
    publisher_words: Vec<GroupWords>,
    window_classes: HashMap<String, String>,
    web_page_class: String,
    embedded_page_class: String,
    file_picker_class: String,
    allowed_windows_folder_names: HashSet<String>,
    name_suffix: String,
    installer_name: String,
}

#[derive(Deserialize)]
struct GroupWords {
    group: String,
    words: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Screens {
    chinese: Vec<KindWords>,
    english: Vec<KindPattern>,
    word_breaks: String,
}

#[derive(Deserialize)]
struct KindWords {
    words: Vec<String>,
}

#[derive(Deserialize)]
struct KindPattern {
    pattern: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Commands {
    chinese: Vec<RiskWords>,
    whole_name: HashSet<String>,
    english: Vec<RiskPattern>,
    status_leads: Vec<String>,
    status_tail: String,
    payment_status_leads: Vec<String>,
    payment_status_tails: Vec<String>,
    payment_place: [String; 2],
    harmless: HashSet<String>,
    shortcut_hint: String,
    leading_marks: String,
    trailing_marks: String,
    pay_amount: String,
    harmless_leads: String,
    joined_command: String,
    cancel_names: String,
    close_names: String,
    leave_ways: Vec<Way>,
    cross_names: String,
    decline_names: String,
    save_names: String,
    keep_words: String,
    reversed_words: String,
    cancel_words: String,
    save_words: String,
    refusing_save: String,
    along_words: String,
    removing_words: String,
    way_fields: String,
    question_words: String,
    overwrite_words: String,
}

/// 叫这个的是离开，`words` 是它自己的字。
#[derive(Deserialize)]
struct Way {
    names: String,
    words: String,
}

#[derive(Deserialize)]
struct RiskWords {
    risk: Word,
    words: Vec<String>,
}

#[derive(Deserialize)]
struct RiskPattern {
    risk: Word,
    pattern: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Risks {
    passive_roles: HashSet<Role>,
    nameless_roles: HashSet<Role>,
    opaque_roles: HashSet<Role>,
    command_roles: HashSet<Role>,
    row_roles: HashSet<Role>,
    typable_roles: HashSet<Role>,
    button_roles: HashSet<Role>,
    double_click_roles: HashSet<Role>,
    longest_command_name: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Formulas {
    local_functions: HashSet<String>,
    tokens: Vec<(String, String)>,
    numbers_only: String,
    divider: String,
    start: String,
    reaches_outside: String,
    reaching_call: String,
    buried_command: String,
    symbols_only: String,
}

#[derive(Deserialize)]
struct Text {
    traditional: String,
    simplified: String,
    compatibility: HashMap<String, String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Word {
    Payment,
    Delete,
    Submit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum KeyEffect {
    Move,
    Edit,
    Press,
    Submit,
    Delete,
}

/// 写法坏了、规矩文件坏了，助手一开始就起不来，不会带着半套规矩动手。用例先跑过一遍。
fn pattern(source: &str) -> Pattern {
    Pattern::new(source).unwrap_or_else(|error| panic!("规矩里的写法不对：{error}"))
}

struct Rules {
    source: Source,
    blocked_names: HashMap<String, String>,
    simplified: HashMap<char, char>,
    compatibility: HashMap<char, String>,
    web_page_class: Pattern,
    embedded_page_class: Pattern,
    file_picker_class: Pattern,
    name_suffix: Pattern,
    installer_name: Pattern,
    screens: Vec<Pattern>,
    word_breaks: Pattern,
    commands: Vec<(Word, Pattern)>,
    shortcut_hint: Pattern,
    leading_marks: Pattern,
    trailing_marks: Pattern,
    pay_amount: Pattern,
    harmless_leads: Pattern,
    joined_command: Pattern,
    cancel_names: Pattern,
    close_names: Pattern,
    leave_ways: Vec<(Pattern, Pattern)>,
    cross_names: Pattern,
    decline_names: Pattern,
    save_names: Pattern,
    keep_words: Pattern,
    reversed_words: Pattern,
    cancel_words: Pattern,
    save_words: Pattern,
    refusing_save: Pattern,
    along_words: Pattern,
    removing_words: Pattern,
    way_fields: Pattern,
    question_words: Pattern,
    overwrite_words: Pattern,
    dialogs: dialog::Patterns,
    tokens: Vec<(String, Pattern)>,
    numbers_only: Pattern,
    divider: Pattern,
    formula_start: Pattern,
    reaches_outside: Pattern,
    reaching_call: Pattern,
    buried_command: Pattern,
    symbols_only: Pattern,
    store_folder: Pattern,
    version_folder: Pattern,
}

static RULES: LazyLock<Rules> = LazyLock::new(|| {
    let source: Source = serde_json::from_str(include_str!("../rules/rules.json")).unwrap_or_else(|error| panic!("规矩文件读不出来：{error}"));
    let commands = &source.commands;
    let formulas = &source.formulas;
    Rules {
        blocked_names: source.programs.names.iter().flat_map(|(group, names)| names.iter().map(|name| (name.clone(), group.clone()))).collect(),
        simplified: source.text.traditional.chars().zip(source.text.simplified.chars()).collect(),
        compatibility: source.text.compatibility.iter().filter_map(|(from, to)| Some((from.chars().next()?, to.clone()))).collect(),
        web_page_class: pattern(&source.programs.web_page_class),
        embedded_page_class: pattern(&source.programs.embedded_page_class),
        file_picker_class: pattern(&source.programs.file_picker_class),
        name_suffix: pattern(&source.programs.name_suffix),
        installer_name: pattern(&source.programs.installer_name),
        screens: source.screens.english.iter().map(|entry| pattern(&entry.pattern)).collect(),
        word_breaks: pattern(&source.screens.word_breaks),
        commands: commands.english.iter().map(|entry| (entry.risk, pattern(&entry.pattern))).collect(),
        shortcut_hint: pattern(&commands.shortcut_hint),
        leading_marks: pattern(&commands.leading_marks),
        trailing_marks: pattern(&commands.trailing_marks),
        pay_amount: pattern(&commands.pay_amount),
        harmless_leads: pattern(&commands.harmless_leads),
        joined_command: pattern(&commands.joined_command),
        cancel_names: pattern(&commands.cancel_names),
        close_names: pattern(&commands.close_names),
        leave_ways: commands.leave_ways.iter().map(|way| (pattern(&way.names), pattern(&way.words))).collect(),
        cross_names: pattern(&commands.cross_names),
        decline_names: pattern(&commands.decline_names),
        save_names: pattern(&commands.save_names),
        keep_words: pattern(&commands.keep_words),
        reversed_words: pattern(&commands.reversed_words),
        cancel_words: pattern(&commands.cancel_words),
        save_words: pattern(&commands.save_words),
        refusing_save: pattern(&commands.refusing_save),
        along_words: pattern(&commands.along_words),
        removing_words: pattern(&commands.removing_words),
        way_fields: pattern(&commands.way_fields),
        question_words: pattern(&commands.question_words),
        overwrite_words: pattern(&commands.overwrite_words),
        dialogs: dialog::Patterns::of(&source.dialogs),
        tokens: formulas.tokens.iter().map(|(kind, source)| (kind.clone(), pattern(source))).collect(),
        numbers_only: pattern(&formulas.numbers_only),
        divider: pattern(&formulas.divider),
        formula_start: pattern(&formulas.start),
        reaches_outside: pattern(&formulas.reaches_outside),
        reaching_call: pattern(&formulas.reaching_call),
        buried_command: pattern(&formulas.buried_command),
        symbols_only: pattern(&formulas.symbols_only),
        store_folder: pattern(r"(\\windowsapps\\[a-z0-9.-]+)_\d+(?:\.\d+){1,3}_[a-z0-9]*_[a-z0-9~.-]*_([a-z0-9]+)\\"),
        version_folder: pattern(r"\\app-\d+(?:\.\d+){1,3}\\"),
        source,
    }
});

/// 一开始就把规矩读好，读不好当场退，不留到动手的时候。
pub fn prepare() {
    LazyLock::force(&RULES);
}

// ---- 字怎么比（screen-text.ts） ----

/// 看不见的、改变文字方向的，和几个看着像空格的字母。
fn is_invisible(value: char) -> bool {
    matches!(value as u32,
        0xad | 0x34f | 0x600..=0x605 | 0x61c | 0x6dd | 0x70f | 0x890..=0x891 | 0x8e2 | 0x115f..=0x1160 | 0x17b4..=0x17b5 | 0x180e | 0x200b..=0x200f | 0x202a..=0x202e | 0x2060..=0x206f | 0x3164
        | 0xe000..=0xf8ff | 0xfdd0..=0xfdef | 0xfeff | 0xffa0 | 0xfff9..=0xfffb | 0xfffe..=0xffff | 0x110bd | 0x110cd | 0x13430..=0x1343f | 0x1bca0..=0x1bca3 | 0x1d173..=0x1d17a | 0xe0000..=0xe00ff | 0xf0000..=0x10ffff)
}

pub fn normalize(value: &str) -> String {
    let mut result = String::with_capacity(value.len());
    let mut spaced = true;
    let mut push = |character: char| {
        let character = RULES.simplified.get(&character).copied().unwrap_or(character);
        if is_invisible(character) {
            return;
        }
        if character.is_control() || character.is_whitespace() {
            if !spaced {
                result.push(' ');
            }
            spaced = true;
        } else {
            result.push(character);
            spaced = false;
        }
    };
    for character in value.chars() {
        match RULES.compatibility.get(&character) {
            Some(plain) => plain.chars().for_each(&mut push),
            None => push(character),
        }
    }
    result.trim_end().to_lowercase()
}

pub fn compact(value: &str) -> String {
    normalize(value).chars().filter(|character| !character.is_whitespace()).collect()
}

// ---- 画面（sensitive-screens.ts） ----

pub fn is_sensitive_title(value: &str) -> bool {
    let text = compact(value);
    if RULES.source.screens.chinese.iter().any(|entry| entry.words.iter().any(|word| text.contains(word.as_str()))) {
        return true;
    }
    let spaced = RULES.word_breaks.replace_all(&normalize(value), " ");
    RULES.screens.iter().any(|words| words.is_match(&spaced))
}

// ---- 软件（blocked-programs.ts、program-identity.ts） ----

pub fn normalize_program_path(value: &str) -> Option<String> {
    let path = value.replace('/', "\\");
    let path = path.strip_prefix(r"\\?\").filter(|rest| rest.as_bytes().get(1) == Some(&b':')).unwrap_or(&path);
    let bytes = path.as_bytes();
    let rooted = bytes.len() > 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\' && bytes[3] != b'\\';
    let odd = path.chars().any(|character| "<>\"|?*".contains(character) || (character as u32) < 0x20) || path[2.min(path.len())..].contains(':');
    if !rooted || odd {
        return None;
    }
    let parts_are_plain = path.split('\\').skip(1).all(|part| !part.is_empty() && !part.ends_with(['.', ' ']));
    parts_are_plain.then(|| path.to_lowercase())
}

fn program_name(value: Option<&str>) -> String {
    let Some(value) = value.filter(|value| !value.is_empty()) else { return String::new() };
    let text = normalize(value);
    let name = text.rsplit(['\\', '/']).next().unwrap_or_default();
    let bare = [".exe", ".com", ".scr", ".dll", ".mui"].iter().find_map(|ending| name.strip_suffix(ending)).unwrap_or(name);
    bare.strip_suffix(".exe").unwrap_or(bare).to_string()
}

/// 名字后面的版本号、位数一层一层去掉，每一层都比一遍。
fn blocked_name(value: &str) -> Option<&str> {
    let mut name = value.to_string();
    loop {
        if let Some(group) = RULES.blocked_names.get(&name) {
            return Some(group);
        }
        let shorter = RULES.name_suffix.replace_first(&name, |_, _| String::new());
        if shorter.is_empty() || shorter == name {
            return None;
        }
        name = shorter;
    }
}

/// 永远不许碰的软件。`host_directory` 是星芒自己装在哪。给 `None` 才接着往下看。
pub fn blocked_program(window: &Window, host_directory: Option<&str>) -> Option<&'static str> {
    let programs = &RULES.source.programs;
    let path = normalize_program_path(&window.executable_path);
    let own = host_directory.and_then(|directory| normalize_program_path(directory.trim_end_matches(['\\', '/'])));
    if let (Some(path), Some(own)) = (&path, &own)
        && path.strip_prefix(own.as_str()).is_some_and(|rest| rest.starts_with('\\'))
    {
        return Some("self");
    }
    let class = window.window_class.to_lowercase();
    if let Some(group) = programs.window_classes.get(&class) {
        return Some(group);
    }
    let Some(path) = path else { return Some("unknown") };
    let name = program_name(Some(&path));
    let names = [name.clone(), program_name(window.original_name.as_deref()), program_name(window.product_name.as_deref()), program_name(window.description.as_deref())];
    if let Some(group) = names.iter().find_map(|name| blocked_name(name)) {
        // 借的是全局那份名单里的，不是上面这几个临时的名字。
        return RULES.source.programs.names.get_key_value(group).map(|(group, _)| group.as_str());
    }
    if RULES.installer_name.is_match(&name) || (path[1..].starts_with(r":\windows\") && !programs.allowed_windows_folder_names.contains(&name)) {
        return Some("security");
    }
    let words: Vec<String> =
        [&window.original_name, &window.product_name, &window.description, &window.company_name, &window.signer].iter().map(|value| value.as_deref().map(compact).unwrap_or_default()).collect();
    let words = words.join("\n");
    if let Some(entry) = programs.publisher_words.iter().find(|entry| entry.words.iter().any(|word| words.contains(&compact(word)))) {
        return Some(&entry.group);
    }
    RULES.web_page_class.is_match(&class).then_some("browser")
}

pub fn is_embedded_page(class: &str) -> bool {
    RULES.embedded_page_class.is_match(&class.to_lowercase())
}

pub fn is_file_picker(class: &str) -> bool {
    RULES.file_picker_class.is_match(&class.to_lowercase())
}

#[derive(Debug, PartialEq, Eq)]
pub struct Identity {
    pub program: String,
    pub signer: Option<String>,
    pub digest: Option<String>,
}

pub fn identify(path: &str, signer: Option<&str>, trusted: bool, digest: Option<&str>) -> Option<Identity> {
    let signer = signer.map(str::trim).filter(|signer| trusted && !signer.is_empty()).map(str::to_string);
    let program = normalize_program_path(path)?;
    if signer.is_some() {
        let program = RULES.store_folder.replace_first(&program, |text, found| {
            let part = |index: usize| found[index].map(|(start, end)| text[start..end].iter().collect::<String>()).unwrap_or_default();
            format!("{}_{}\\", part(1), part(2))
        });
        let program = RULES.version_folder.replace_first(&program, |_, _| r"\app\".to_string());
        return Some(Identity { program, signer, digest: None });
    }
    let digest = digest.filter(|digest| digest.len() == 64 && digest.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')))?;
    Some(Identity { program, signer: None, digest: Some(digest.to_string()) })
}

// ---- 每一步之前（target-check.ts） ----

/// 看：读控件、截图。点：`pointed` 是有没有指定位置。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Aim {
    Look,
    Input { pointed: bool },
}

/// 不用读窗口里面就能核的那几样。这几样没过，里面的字一个也不读。
pub fn check_outside(target: &Target, session: Session, window: &Window, popup: Option<&Window>, host_directory: Option<&str>) -> Result<(), Failure> {
    if session != Session::Unlocked {
        return Err(Failure::BlockedSession);
    }
    if window.window_id != target.window_id || window.process_id != target.process_id {
        return Err(Failure::TargetGone);
    }
    if window.process_started_at != target.process_started_at {
        return Err(Failure::TargetChanged);
    }
    for shown in std::iter::once(window).chain(popup) {
        if blocked_program(shown, host_directory).is_some() {
            return Err(Failure::BlockedApp);
        }
        if is_sensitive_title(&shown.title) {
            return Err(Failure::BlockedTitle);
        }
    }
    if popup.is_some_and(|popup| popup.process_id != target.process_id) {
        return Err(Failure::TargetCovered);
    }
    if window.elevated != Some(false) || popup.is_some_and(|popup| popup.elevated != Some(false)) {
        return Err(Failure::BlockedElevated);
    }
    let identity = identify(&window.executable_path, window.signer.as_deref(), window.signature_trusted, window.digest.as_deref());
    if !identity.is_some_and(|found| found.program == target.program && found.signer == target.signer && found.digest == target.digest) {
        return Err(Failure::TargetChanged);
    }
    Ok(())
}

pub fn check_target(target: &Target, seen: &Observation, aim: Aim, host_directory: Option<&str>) -> Result<(), Failure> {
    check_outside(target, seen.session, &seen.window, seen.popup.as_ref(), host_directory)?;
    // 第一版见到网页就停，不分是哪一页；放开网页时这里要跟着改。
    if seen.web_address.is_some() {
        return Err(Failure::BlockedApp);
    }
    if seen.password_visible != Some(false) {
        return Err(Failure::BlockedPassword);
    }
    if seen.file_dialog {
        return Err(Failure::FileDialog);
    }
    let is_target = |owner: &Option<crate::protocol::Owner>| owner.as_ref().is_some_and(|owner| owner.window_id == target.window_id && owner.process_id == target.process_id);
    if seen.minimized || !is_target(&seen.foreground) {
        return Err(Failure::TargetNotForeground);
    }
    if aim == (Aim::Input { pointed: true }) && !is_target(&seen.owner) {
        return Err(if seen.owner.is_some() { Failure::TargetCovered } else { Failure::OutsideWindow });
    }
    Ok(())
}

// ---- 按钮上的字（command-words.ts） ----

fn command_name(value: &str) -> String {
    let text = RULES.shortcut_hint.replace_all(&normalize(value), " ").replace('&', "");
    let text = RULES.leading_marks.replace_first(&text, |_, _| String::new());
    RULES.trailing_marks.replace_first(&text, |_, _| String::new())
}

pub fn find_risk_word(value: &str) -> Option<Word> {
    let commands = &RULES.source.commands;
    let name = command_name(value);
    let text = compact(&name);
    if text.is_empty() {
        return None;
    }
    if RULES.pay_amount.is_match(&text) {
        return Some(Word::Payment);
    }
    let matches = |word: &String| if commands.whole_name.contains(word) { text == *word } else { text.contains(word.as_str()) };
    let chinese = commands.chinese.iter().find(|entry| entry.words.iter().any(matches)).map(|entry| entry.risk);
    let english = RULES.commands.iter().find(|(_, words)| words.is_match(&name)).map(|(risk, _)| *risk);
    // 中文英文都写着的，算最重的：“确定要删除吗？Pay now”。
    [Word::Payment, Word::Delete, Word::Submit].into_iter().find(|risk| chinese == Some(*risk) || english == Some(*risk))
}

/// 只说办到哪一步了：“已付款”“未审核”“付款状态”“付款中”。付款类的只用来决定怎么退回去，两样都不点；别的用来决定问客户的时候当不当它是那件事。
pub fn is_status_text(value: &str) -> bool {
    let commands = &RULES.source.commands;
    let name = command_name(value);
    if RULES.commands.iter().any(|(_, words)| words.is_match(&name)) {
        return false;
    }
    let [place, instead] = &commands.payment_place;
    let told = compact(&name).replace(place, instead);
    let mut rest = told.clone();
    for entry in &commands.chinese {
        for word in entry.words.iter().filter(|word| told.contains(word.as_str())) {
            let paying = entry.risk == Word::Payment && !commands.whole_name.contains(word);
            let (leads, tails): (&[String], &[String]) = if paying { (&commands.payment_status_leads, &commands.payment_status_tails) } else { (&[], &[]) };
            for lead in commands.status_leads.iter().chain(leads) {
                rest = rest.replace(&format!("{lead}{word}"), "|");
            }
            for tail in std::iter::once(&commands.status_tail).chain(tails) {
                rest = rest.replace(&format!("{word}{tail}"), "|");
            }
        }
    }
    rest != told && find_risk_word(&rest).is_none()
}

pub fn is_harmless_command(value: &str) -> bool {
    let harmless = &RULES.source.commands.harmless;
    let name = command_name(value);
    let text = compact(&name);
    if harmless.contains(&name) || harmless.contains(&text) {
        return true;
    }
    split_lead(&text).is_some_and(|(_, thing)| !RULES.joined_command.is_match(&thing) && find_risk_word(value).is_none())
}

/// “新增客户”拆成“新增”和“客户”。不是这个写法的给 `None`。
fn split_lead(text: &str) -> Option<(String, String)> {
    let characters: Vec<char> = text.chars().collect();
    let (start, end) = RULES.harmless_leads.find(&characters, 0)?[1]?;
    Some((characters[..start].iter().collect(), characters[start..end].iter().collect()))
}

/// 一段字只写着“取消”“刷新”“确定”，那是拿它当按钮，不是弹窗在说话。写着付款、删除的不算：宁可当成在说。
pub fn is_only_a_button(value: &str) -> bool {
    let name = command_name(value);
    let known = RULES.source.commands.harmless.contains(&name) || RULES.source.commands.harmless.contains(&compact(&name));
    let submits = is_button_word(value) && find_risk_word(value) == Some(Word::Submit);
    !compact(value).contains(['?', '!']) && (known || submits || read_retreat(value, None, None, false, false).is_some())
}

/// 整个就是一个按钮上常写的词，“取消”“确定”“保存”“新增客户”。软件拿一段字当按钮时，读到这几个字不算读到了弹窗在说什么。
pub fn is_button_word(value: &str) -> bool {
    let name: Vec<char> = command_name(value).chars().collect();
    let text = compact(value);
    is_harmless_command(value)
        || read_retreat(value, None, None, false, false).is_some()
        || RULES.source.commands.chinese.iter().any(|entry| entry.words.contains(&text))
        || RULES.commands.iter().any(|(_, words)| words.find(&name, 0).and_then(|found| found[0]) == Some((0, name.len())))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Retreat {
    Safe,
    LosesWork,
    Submits,
    Pays,
    Unclear,
}

/// 不用问的那些，弹窗里问着话，或者说的就是它办的这件事（“修改后不能恢复”），按下去就是答应，照样要问。
/// “新增客户”这样后面带着东西的，弹窗里只提到“新增”也算。
///
/// 要弹窗自己说的才算。“库存查询”是这个窗口的名字，不是在问要不要“查询”；表单里的一格、列表里的一行也不是在问。
/// 弹窗自己一句话都没说、连一格的名字都没有的，问话可能就写在列表的一行里，那一行在问也算。
pub fn may_answer_dialog(value: &str, words: Option<&Words>) -> bool {
    let Some(words) = words.filter(|_| is_harmless_command(value)) else { return false };
    let name = compact(&command_name(value));
    let lead = if RULES.source.commands.harmless.contains(&name) { None } else { split_lead(&name) };
    let verb = lead.map_or(name, |(lead, _)| lead);
    let asks = |mut texts: Box<dyn Iterator<Item = &String> + '_>| texts.any(|text| asks_something(text));
    asks(Box::new(words.own()))
        || words.said.iter().chain(&words.shown).chain(&words.choices).any(|sentence| compact(sentence).contains(&verb))
        || (words.said.is_empty() && words.fields.is_empty() && asks(Box::new(words.choices.iter().chain(&words.data))))
}

fn asks_something(text: &str) -> bool {
    matches(&RULES.question_words, text)
}

/// 是不是就叫“关闭”。
pub fn is_named_close(value: &str) -> bool {
    let name = command_name(value);
    RULES.close_names.is_match(&name) || RULES.close_names.is_match(&compact(&name))
}

/// `in_dialog` 是它就在这个弹窗里，`title_bar` 是它就是标题栏上系统自己的那个关闭按钮。“取消”“关闭”只有在弹窗里、弹窗写着的话里又没有要先问的词，才算退一步。
/// “返回”“稍后”一样，只是没有弹窗的时候不算：主窗口上的“返回”是回到上一页。
///
/// “×”单子的一行里、卡片上也有，只有在弹窗里的，和标题栏上系统自己的那个，才是退一步。
///
/// `dialog_risk` 是弹窗自己问的是删除还是付款，列表里有“已付款”的不算，不然“否”就当成退一步了。
pub fn read_retreat(value: &str, dialog: Option<&Words>, dialog_risk: Option<Word>, in_dialog: bool, title_bar: bool) -> Option<Retreat> {
    let name = command_name(value);
    let text = compact(&name);
    let mentions = |words: &Pattern| dialog.is_some_and(|dialog| matches(words, &dialog.whole));
    let asks_for = |words: &Pattern| dialog.is_some_and(|dialog| matches(words, &dialog.unsettled));
    let keeps = || dialog.is_some_and(|dialog| matches(&RULES.keep_words, &dialog.unlabelled));
    let named = |names: &Pattern| names.is_match(&name) || names.is_match(&text);
    let either = |risky: bool, otherwise: Retreat, when: Retreat| Some(if risky { when } else { otherwise });
    // 列表里、表单里有“已付款”“付款方式”的，不算弹窗说到了要先问的事。
    let calm = in_dialog && dialog.is_some_and(|dialog| !dialog.whole.is_empty() && risk_of_all(dialog.own().chain(&dialog.shown)).is_none());
    if named(&RULES.cancel_names) {
        return either(!calm || asks_for(&RULES.cancel_words), Retreat::Safe, Retreat::Unclear);
    }
    if named(&RULES.save_names) {
        return Some(dialog.map_or(Retreat::Safe, |dialog| read_saving(dialog, mentions(&RULES.overwrite_words))));
    }
    if named(&RULES.cross_names) {
        let safe = if in_dialog || title_bar { Retreat::Safe } else { Retreat::Unclear };
        return either(keeps(), safe, Retreat::LosesWork);
    }
    if let Some((_, words)) = RULES.leave_ways.iter().find(|(names, _)| named(names)) {
        if keeps() {
            return Some(Retreat::LosesWork);
        }
        if dialog.is_none() && !named(&RULES.close_names) {
            return Some(Retreat::Safe);
        }
        return either(!calm || asks_for(words), Retreat::Safe, Retreat::Unclear);
    }
    if !named(&RULES.decline_names) {
        return None;
    }
    if mentions(&RULES.keep_words) {
        return Some(Retreat::LosesWork);
    }
    either(dialog_risk.is_some() && !mentions(&RULES.reversed_words), Retreat::Unclear, Retreat::Safe)
}

/// 勾选框上写着的，勾着的话，按“保存”会连着办什么。“转账”“微信支付”摆在“付款方式”下面，是在挑怎么付，不算；
/// “停用”“作废”单独写着的，多半是这张单子的一种状态，也不算。
fn find_alongside(dialog: &Words) -> Option<Word> {
    let way = dialog.fields.iter().any(|field| matches(&RULES.way_fields, field));
    let done: Vec<Word> = dialog
        .choices
        .iter()
        .filter(|choice| !is_status_text(choice))
        .filter_map(|choice| {
            let along = matches(&RULES.along_words, choice);
            find_risk_word(choice).filter(|risk| match risk {
                Word::Payment => !way || along,
                Word::Delete => along || matches(&RULES.removing_words, choice),
                Word::Submit => false,
            })
        })
        .collect();
    [Word::Delete, Word::Payment].into_iter().find(|risk| done.contains(risk))
}

/// “保存”以后会怎样，弹窗里可能写着。表单里本来就有“付款方式”这一格，不算。
///
/// 弹窗在问话、或者提到保存，它自己说的话、标题、勾选框又写着付款的，按下去就可能把钱付出去，请客户自己点。不看是不是写在同一句里：付款跟问话常常各写一句。
/// 标题只是单子的名字的、写在列表里的，说不清，先问；没有问话，弹窗自己却在说付款、删除的，也先问。
/// 勾选框上写着“同时付款”“同时删除原文件”的，没有问话也先问：勾没勾着这里看不出来。
fn read_saving(dialog: &Words, overwrites: bool) -> Retreat {
    let speaks = |text: &str| asks_something(text) || matches(&RULES.save_words, text);
    // “不保存会丢失”说的是不按它会怎样。
    let follows = |texts: &[&String]| {
        let kept: Vec<String> = texts.iter().map(|text| RULES.refusing_save.replace_all(text, " | ")).collect();
        risk_of_all(kept.iter())
    };
    let told: Vec<&String> = dialog.own().chain(&dialog.shown).chain(&dialog.choices).collect();
    // “付款单”是单子的名字，“保存付款单”不是。
    let paying = &told[usize::from(dialog.is_paper && !speaks(&dialog.title))..];
    let pays = |texts: &[&String]| follows(texts) == Some(Word::Payment);
    if speaks(&told.iter().map(|text| text.as_str()).collect::<Vec<_>>().join(" ")) && (paying.iter().any(|text| pays(&[text])) || pays(paying)) {
        return Retreat::Pays;
    }
    let speaking = told.iter().any(|text| speaks(text));
    let alongside = find_alongside(dialog);
    match if speaking { follows(&told) } else { None } {
        Some(Word::Delete) => Retreat::LosesWork,
        _ if overwrites || alongside == Some(Word::Delete) => Retreat::LosesWork,
        Some(Word::Payment) => Retreat::Unclear,
        _ if alongside.is_some() => Retreat::Unclear,
        Some(Word::Submit) => Retreat::Submits,
        None if !speaking && dialog.spoken_risk().is_some() => Retreat::Unclear,
        None if dialog.data.iter().any(|line| (speaking || speaks(line)) && matches!(follows(&[line]), Some(Word::Payment | Word::Delete))) => Retreat::Unclear,
        None => Retreat::Safe,
    }
}

// ---- 公式（formulas.ts） ----

fn is_local_formula(line: &str) -> bool {
    let text: Vec<char> = line.chars().collect();
    let (mut depth, mut complete, mut at) = (0_i32, false, 0);
    while at < text.len() {
        let Some((kind, end)) = RULES.tokens.iter().find_map(|(kind, token)| Some((kind.as_str(), token.match_at(&text, at)?[0]?.1))) else { return false };
        let token: String = text[at..end].iter().collect();
        at = end;
        match kind {
            "space" => {}
            "call" => {
                if !RULES.source.formulas.local_functions.contains(token.trim_end_matches('(').trim_end()) {
                    return false;
                }
                depth += 1;
                complete = false;
            }
            "close" => {
                depth -= 1;
                if depth < 0 {
                    return false;
                }
                complete = true;
            }
            "operator" => {
                depth += i32::from(token == "(");
                complete = false;
            }
            _ => complete = true,
        }
    }
    complete && depth == 0
}

fn looks_like_formula(line: &str) -> bool {
    RULES.formula_start.is_match(line) && !RULES.numbers_only.is_match(line) && !RULES.divider.is_match(line)
}

fn is_harmless_line(line: &str) -> bool {
    if !looks_like_formula(line) || is_local_formula(line) {
        return true;
    }
    !line.starts_with('=') && line.chars().any(|character| !"+-@".contains(character) && !character.is_whitespace()) && !RULES.reaches_outside.is_match(line)
}

fn hides_formula(line: &str) -> bool {
    if RULES.buried_command.is_match(line) {
        return true;
    }
    if looks_like_formula(line) && is_local_formula(line) {
        return false;
    }
    line.split([',', ';', '"']).skip(1).map(str::trim).any(|cell| !RULES.symbols_only.is_match(cell) && !is_harmless_line(cell))
}

pub fn may_reach_outside(text: &str, existing: Option<&str>, replace: bool) -> bool {
    let written: Vec<&str> = text.split('\n').collect();
    let mut lines: Vec<String> = written.iter().map(|line| normalize(line)).collect();
    if let Some(existing) = existing.filter(|existing| !replace && !existing.is_empty()) {
        lines.push(normalize(&format!("{}{}", existing.rsplit('\n').next().unwrap_or_default(), written[0])));
    }
    if lines.iter().any(|line| !is_harmless_line(line) || RULES.reaching_call.is_match(line) || hides_formula(line)) {
        return true;
    }
    if replace {
        return false;
    }
    let starts = looks_like_formula(&lines[0]);
    match existing.map(normalize) {
        None => starts,
        Some(before) => looks_like_formula(&before) || (!before.is_empty() && starts),
    }
}

// ---- 这一下要不要客户点头（risky-actions.ts） ----

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Risk {
    Plain,
    Confirm(Confirmation),
    Payment,
    Password,
}

/// 读到的弹窗。
#[derive(Debug, Clone, Copy, Default)]
pub struct Dialog<'a> {
    /// 写着什么，按谁说的分开了。没有弹窗给 `None`。
    pub words: Option<&'a Words>,
    /// 没读全，见 `Observation`。
    pub unread: bool,
    /// 要按的那个就在这个弹窗里，见 `Observation`。
    pub inside: bool,
    /// 要按的是窗口标题栏上系统自己的那个关闭按钮，见 `Observation`。
    pub title_bar: bool,
}

pub enum Act<'a> {
    /// `around` 是外面那个按钮，`around_unread` 是往外没看全，见 `Observation`。
    Click {
        control: Option<&'a Control>,
        around: Option<&'a Control>,
        around_unread: bool,
        count: u8,
        dialog: Dialog<'a>,
    },
    Key {
        effect: KeyEffect,
        focused: Option<&'a Control>,
        dialog: Dialog<'a>,
    },
    Type {
        control: Option<&'a Control>,
        text: &'a str,
        replace: bool,
    },
}

const UNRECOGNIZED: Risk = Risk::Confirm(Confirmation::Unrecognized);

fn risk_of(word: Word) -> Risk {
    match word {
        Word::Payment => Risk::Payment,
        Word::Delete => Risk::Confirm(Confirmation::Delete),
        Word::Submit => Risk::Confirm(Confirmation::Submit),
    }
}

/// 弹窗没读全的，不知道它在问什么，上面平常不用问的按钮也照认不出的问。本来就要问的照旧。
fn classify_press(control: Option<&Control>, dialog: Dialog) -> Risk {
    let roles = &RULES.source.risks;
    let Some(control) = control else { return UNRECOGNIZED };
    if control.role == Role::Password {
        return Risk::Password;
    }
    let risk = classify_named(control, dialog);
    if dialog.unread && roles.command_roles.contains(&control.role) && risk == Risk::Plain {
        return UNRECOGNIZED;
    }
    if risk == Risk::Plain && roles.opaque_roles.contains(&control.role) { UNRECOGNIZED } else { risk }
}

fn classify_named(control: &Control, dialog: Dialog) -> Risk {
    let roles = &RULES.source.risks;
    let name = compact(&control.name);
    if name.is_empty() {
        return if roles.nameless_roles.contains(&control.role) { Risk::Plain } else { UNRECOGNIZED };
    }
    if roles.passive_roles.contains(&control.role) {
        return Risk::Plain;
    }
    let own = find_risk_word(&control.name);
    if own != Some(Word::Payment) && roles.row_roles.contains(&control.role) && name.chars().count() > roles.longest_command_name {
        return Risk::Plain;
    }
    // “待审核”“待发货”多半是左边的分类、一格里的字，说不上点它就是去审核。弹窗里问着什么照样算；付款的不管怎么写都不替客户点。
    let stands = own.is_some() && tells_how_it_stands(control);
    if let Some(word) = own.filter(|word| *word == Word::Payment || (*word == Word::Delete && !stands)) {
        return risk_of(word);
    }
    match read_retreat(&control.name, dialog.words, dialog.words.and_then(Words::spoken_risk), dialog.inside, dialog.title_bar) {
        Some(Retreat::Safe) => return Risk::Plain,
        Some(Retreat::LosesWork) => return risk_of(Word::Delete),
        Some(Retreat::Submits) => return risk_of(Word::Submit),
        Some(Retreat::Pays) => return Risk::Payment,
        Some(Retreat::Unclear) => return UNRECOGNIZED,
        None => {}
    }
    let ordinary = is_harmless_command(&control.name);
    let harmless = ordinary && !may_answer_dialog(&control.name, dialog.words);
    // 勾一下、选一行，跟查询、翻页一样，不会答应什么。
    let selects = !roles.command_roles.contains(&control.role) && !roles.opaque_roles.contains(&control.role);
    let asked = dialog.words.and_then(|words| {
        if harmless || selects {
            words.spoken_risk()
        } else if ordinary {
            words.answered_risk()
        } else {
            words.agreed_risk()
        }
    });
    if let Some(word) = asked.or(own.filter(|_| !stands)) {
        return risk_of(word);
    }
    if stands {
        return UNRECOGNIZED;
    }
    if roles.command_roles.contains(&control.role) && !harmless { UNRECOGNIZED } else { Risk::Plain }
}

/// 一行、一格、一段字，只说办到哪一步。按钮不算，按钮上写什么都是那个按钮。
fn tells_how_it_stands(control: &Control) -> bool {
    (control.role == Role::Text || RULES.source.risks.row_roles.contains(&control.role)) && is_status_text(&control.name)
}

/// 要点的东西里面、正好落在上面的那个写着办什么事。“待审核”在这里照样算审核：点的是外面那个，没有人为它点过头。
pub fn classify_inside(control: &Control) -> Risk {
    match (classify_press(Some(control), Dialog::default()), find_risk_word(&control.name)) {
        (UNRECOGNIZED, Some(word)) if tells_how_it_stands(control) => risk_of(word),
        (risk, _) => risk,
    }
}

/// 付款最重，其次删除、提交，再其次是说不准的。
fn weigh(risk: Risk) -> u8 {
    match risk {
        Risk::Payment | Risk::Password => 4,
        Risk::Confirm(Confirmation::Delete) => 3,
        Risk::Confirm(Confirmation::Submit) => 2,
        Risk::Confirm(Confirmation::Unrecognized) => 1,
        Risk::Plain => 0,
    }
}

/// 真的按钮，看种类就知道。
pub fn is_button(role: Role) -> bool {
    RULES.source.risks.button_roles.contains(&role)
}

/// 没名字的说不出它办什么事。
pub fn is_named_button(role: Role, name: &str) -> bool {
    is_button(role) && !compact(name).is_empty()
}

/// 外面的框框、自己画的块，名字没说办什么事（“Panel1”）的，不拿弹窗的话去判它：里面写着“取消”的那段字才是按钮，
/// 已经连着弹窗判过了。里面那个读不出名字的，没有别的可看，还是照弹窗判。图也一样：图标的名字客户看不见。
///
/// 外面那段字写着“待审核”，自己被点到时说不上是去审核；里面画着别的（“新增”“×”），点到那个时要照审核算，每次都问。
///
/// 外面是真的按钮、又不认得要办什么事的（“取消订单”），点它自己要问，点它上面的“取消”“刷新”也一样要问。
/// 没名字的按钮、不认得的框框没有什么可说的，不算，不然每一段字都要问。框框自己写着“取消”“关闭”、又说不清是不是退一步的，也要问。
fn classify_around(around: &Control, control: Option<&Control>, dialog: Dialog) -> Risk {
    // 在标题栏上的只是要点的那一个。
    let dialog = Dialog { title_bar: false, ..dialog };
    let retreat = read_retreat(&around.name, dialog.words, None, dialog.inside, dialog.title_bar);
    let opaque = &RULES.source.risks.opaque_roles;
    let spoken = control.is_some_and(|control| (control.role == Role::Text || opaque.contains(&control.role)) && !compact(&control.name).is_empty());
    if spoken && opaque.contains(&around.role) && find_risk_word(&around.name).is_none() && retreat.is_none() {
        return Risk::Plain;
    }
    let risk = classify_press(Some(around), dialog);
    if risk != UNRECOGNIZED {
        return risk;
    }
    // 一段“待审核”外面再包着一段同样的字，还是同一个，照它自己判过的算。
    let is_same = control.is_some_and(|control| tells_how_it_stands(control) && compact(&control.name) == compact(&around.name));
    match find_risk_word(&around.name).filter(|_| !is_same) {
        Some(word) => risk_of(word),
        None if is_named_button(around.role, &around.name) || retreat == Some(Retreat::Unclear) => risk,
        None => Risk::Plain,
    }
}

pub fn weigh_around(around: &Control, control: Option<&Control>, dialog: Dialog) -> u8 {
    weigh(classify_around(around, control, dialog))
}

/// 点在按钮上的字、图上，办的是外面那个按钮的事：外面那个更重，就照它算。往外看到一半对方不回话的，不知道外面是什么按钮，照不认得的算。
fn classify_both(control: Option<&Control>, around: Option<&Control>, around_unread: bool, dialog: Dialog) -> Risk {
    let own = classify_press(control, dialog);
    let outer = around.map_or(Risk::Plain, |around| classify_around(around, control, dialog));
    let risk = if weigh(outer) > weigh(own) { outer } else { own };
    if around_unread && risk == Risk::Plain { UNRECOGNIZED } else { risk }
}

pub fn classify(act: &Act) -> Risk {
    let roles = &RULES.source.risks;
    match act {
        Act::Click { control, around, around_unread, count, dialog } => {
            let risk = classify_both(*control, *around, *around_unread, *dialog);
            let selects_only = control.is_some_and(|control| roles.double_click_roles.contains(&control.role));
            if risk == Risk::Plain && *count == 2 && !selects_only { UNRECOGNIZED } else { risk }
        }
        Act::Type { control, text, replace } => {
            let Some(control) = control else { return UNRECOGNIZED };
            if control.role == Role::Password {
                return Risk::Password;
            }
            if !roles.typable_roles.contains(&control.role) {
                return UNRECOGNIZED;
            }
            if may_reach_outside(text, control.value.as_deref(), *replace) { risk_of(Word::Submit) } else { Risk::Plain }
        }
        Act::Key { effect, focused, dialog } => {
            if focused.is_some_and(|control| control.role == Role::Password) {
                return Risk::Password;
            }
            let writing = focused.is_some_and(|control| matches!(control.role, Role::Edit | Role::Document | Role::ComboBox));
            match effect {
                KeyEffect::Move => Risk::Plain,
                KeyEffect::Edit => {
                    if focused.is_some() {
                        Risk::Plain
                    } else {
                        UNRECOGNIZED
                    }
                }
                KeyEffect::Delete => {
                    if writing {
                        Risk::Plain
                    } else {
                        risk_of(Word::Delete)
                    }
                }
                KeyEffect::Press => {
                    if writing {
                        Risk::Plain
                    } else {
                        classify_press(*focused, *dialog)
                    }
                }
                KeyEffect::Submit => {
                    if let Some(word) = dialog.words.and_then(Words::agreed_risk) {
                        return risk_of(word);
                    }
                    let pressed = if writing { Risk::Plain } else { focused.map_or(Risk::Plain, |control| classify_press(Some(control), Dialog::default())) };
                    if pressed == Risk::Plain { risk_of(Word::Submit) } else { pressed }
                }
            }
        }
    }
}

/// 客户点过头的和现在看到的要是同一种。
pub fn check_confirmation(risk: Risk, confirmed: Option<Confirmation>) -> Result<(), Failure> {
    match risk {
        Risk::Payment => Err(Failure::BlockedPayment),
        Risk::Password => Err(Failure::BlockedPassword),
        Risk::Plain => Ok(()),
        Risk::Confirm(_) if confirmed.is_none() => Err(Failure::NeedsConfirmation),
        Risk::Confirm(kind) => {
            if confirmed == Some(kind) {
                Ok(())
            } else {
                Err(Failure::ControlChanged)
            }
        }
    }
}

/// 不在放行表里的一律 `None`。
pub fn key_effect(keys: &str) -> Option<KeyEffect> {
    RULES.source.keys.get(keys).copied()
}

pub fn allowed_keys() -> impl Iterator<Item = &'static str> {
    RULES.source.keys.keys().map(String::as_str)
}
