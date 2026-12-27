//! 弹窗里写着的字，先分清是谁说的，再拿来判（dialog-words.ts）。
//!
//! 问客户的只有弹窗自己：标题、写着的话。列表里的一行、输入框里填着的、勾选框上的，是客户自己的数据、客户自己选的，什么词都可能有；“结算方式”“是否含税”是表单里的一格。
//!
//! 查询、翻页、取消照这个分法看。“确定”不一样：真会付款的窗口，付款两个字也常常只写在列表里、勾选框上，所以窗口里不管哪里写着都算，见 `may_pay`。

use serde::Deserialize;

use super::{RULES, Word, asks_something, command_name, compact, find_risk_word, is_status_text, normalize, pattern};
use crate::pattern::Pattern;
use crate::protocol::{DialogLine, LineSource};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Source {
    file_names: String,
    quoted_names: String,
    written_amount: String,
    owing_words: String,
    instant_ways: String,
    payment_terms: String,
    paid_names: String,
    speech_words: String,
    noun_endings: String,
    settled_endings: String,
    yes_no_field: String,
    field_tail: String,
    acting_words: String,
    paper_names: String,
    settled_line: String,
    filled_field: String,
    longest_field: usize,
}

pub(super) struct Patterns {
    file_names: Pattern,
    quoted_names: Pattern,
    written_amount: Pattern,
    owing_words: Pattern,
    instant_ways: Pattern,
    payment_terms: Pattern,
    paid_names: Pattern,
    speech_words: Pattern,
    noun_endings: Pattern,
    settled_endings: Pattern,
    yes_no_field: Pattern,
    field_tail: Pattern,
    acting_words: Pattern,
    paper_names: Pattern,
    settled_line: Pattern,
    filled_field: Pattern,
    longest_field: usize,
}

impl Patterns {
    pub(super) fn of(source: &Source) -> Patterns {
        Patterns {
            file_names: pattern(&source.file_names),
            quoted_names: pattern(&source.quoted_names),
            written_amount: pattern(&source.written_amount),
            owing_words: pattern(&source.owing_words),
            instant_ways: pattern(&source.instant_ways),
            payment_terms: pattern(&source.payment_terms),
            paid_names: pattern(&source.paid_names),
            speech_words: pattern(&source.speech_words),
            noun_endings: pattern(&source.noun_endings),
            settled_endings: pattern(&source.settled_endings),
            yes_no_field: pattern(&source.yes_no_field),
            field_tail: pattern(&source.field_tail),
            acting_words: pattern(&source.acting_words),
            paper_names: pattern(&source.paper_names),
            settled_line: pattern(&source.settled_line),
            filled_field: pattern(&source.filled_field),
            longest_field: source.longest_field,
        }
    }
}

/// 弹窗里写着的，按谁说的分开。
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Words {
    /// 标题，里面的文件名去掉了。
    pub title: String,
    /// 弹窗自己说的话，一句一个，里面的文件名去掉了。
    pub said: Vec<String>,
    /// 单独摆着的几个字：“已付款”，认不出是什么的一块上写着“付款”。说不上在问客户，可是按“确定”就连着它一起定了。
    pub shown: Vec<String>,
    /// 勾选框、单选上写着的：“转账”“删除原文件”。
    pub choices: Vec<String>,
    /// 表单里一格一格的名字。
    pub fields: Vec<String>,
    /// 列表里的、输入框里填着的。
    pub data: Vec<String>,
    /// 是一张要填的表、一个能挑的列表，不是只写着一句话的那种。
    pub is_form: bool,
    /// 标题只是一张单子、一份记录叫什么名字：“付款单”“付款记录”，不是在说付款。
    pub is_paper: bool,
    /// 按“确定”可能就把钱付出去了，见 `may_pay`。
    pub pays: bool,
    /// 全部，一个字都没去掉。只用来看提没提到按钮自己的字：提到了就多问一次。
    pub whole: String,
    /// 不算一格一格的名字。“保存到”是一格的名字，不是说还没有保存。
    pub unlabelled: String,
    /// 不算列表里只写着“已取消”“已关闭”的：那一单早就取消了，不是在问要不要取消。
    pub unsettled: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Title,
    Said,
    Shown,
    Choice,
    Field,
    Data,
}

pub(super) fn matches(words: &Pattern, text: &str) -> bool {
    words.is_match(&compact(text)) || words.is_match(&normalize(text))
}

fn is_loud(text: &str) -> bool {
    find_risk_word(text).is_some() || matches(&RULES.keep_words, text) || matches(&RULES.overwrite_words, text)
}

/// 是一句话。一个汉字算两个字宽，太长的也当成一句话。
fn is_speech(text: &str) -> bool {
    let width: usize = compact(text).chars().map(|character| if character.is_ascii() { 1 } else { 2 }).sum();
    width > RULES.dialogs.longest_field || matches(&RULES.dialogs.speech_words, text)
}

fn ends(endings: &Pattern, text: &str) -> bool {
    let name = RULES.dialogs.field_tail.replace_first(&command_name(text), |_, _| String::new());
    endings.is_match(&name) || endings.is_match(&compact(&name))
}

fn is_yes_no(text: &str) -> bool {
    RULES.dialogs.yes_no_field.is_match(&compact(text))
}

/// 是不是表单里一格的名字。拿不准的不算，当成弹窗在说话。
pub fn is_field_name(text: &str) -> bool {
    let name: Vec<char> = compact(&command_name(text)).chars().collect();
    let thing = RULES.dialogs.yes_no_field.find(&name, 0).and_then(|found| found[1]).map(|(start, end)| name[start..end].iter().collect::<String>());
    if let Some(thing) = thing.filter(|_| !compact(text).contains(['?', '!'])) {
        let grave = matches!(find_risk_word(&thing), Some(Word::Payment | Word::Delete));
        return !is_speech(&thing) && !RULES.dialogs.acting_words.is_match(&thing) && !RULES.keep_words.is_match(&thing) && (!grave || is_status_text(&thing));
    }
    !is_speech(text) && (!is_loud(text) || ends(&RULES.dialogs.noun_endings, text))
}

/// 分组框的名字末尾是这些。
const SECTION_ENDINGS: [&str; 46] = [
    "资料",
    "信息",
    "设置",
    "选项",
    "参数",
    "条件",
    "范围",
    "方式",
    "类型",
    "类别",
    "分类",
    "方向",
    "内容",
    "明细",
    "属性",
    "格式",
    "样式",
    "配置",
    "详情",
    "数量",
    "份数",
    "金额",
    "价格",
    "地址",
    "说明",
    "备注",
    "筛选",
    "搜索",
    "查询",
    "常规",
    "高级",
    "其他",
    "其它",
    "options",
    "settings",
    "details",
    "general",
    "advanced",
    "information",
    "properties",
    "preferences",
    "direction",
    "range",
    "address",
    "other",
    "filter",
];

/// 是不是一个分组框的名字：“基本资料”。只写着“张三”、写着数的（“张三 816.00”）多半是一张卡片，拿不准的不算。
pub fn is_section_name(text: &str) -> bool {
    let name = compact(&command_name(text));
    is_field_name(text) && !text.chars().any(char::is_numeric) && SECTION_ENDINGS.iter().any(|ending| name.ends_with(ending))
}

/// 名字里说到一张单子：“订单信息”“发票明细”。
pub fn names_a_paper(text: &str) -> bool {
    let name = compact(text);
    let letters: Vec<char> = name.chars().collect();
    let is_paper = |at: usize| match (at.checked_sub(1).map(|before| letters[before]), letters.get(at + 1), letters.get(at + 2)) {
        // “单位”“单价”不是单子，“订单位置”“订单价格”是。
        (Some(_), Some('位'), after) => after == Some(&'置'),
        (Some(_), Some('价'), after) => after == Some(&'格'),
        (Some(before), ..) => !"菜表简".contains(before),
        // “单元格”“单选”“单独”也不是。
        (None, next, _) => next.is_some_and(|next| "据子号证".contains(*next)),
    };
    letters.iter().enumerate().any(|(at, letter)| *letter == '单' && is_paper(at))
        || ["合同", "发票", "票据", "凭证"].iter().any(|paper| name.contains(paper))
        || normalize(text).split(|letter: char| !letter.is_ascii_alphabetic()).any(|word| ["order", "invoice", "bill", "receipt", "contract", "voucher"].contains(&word.trim_end_matches('s')))
}

/// “付款方式：月结”这样名字跟填着的写在一起的，拆成两样。名字怎么看都是一格的、后面填着的也没在说话，才拆：“付款金额：816.00”多半就是要付的那一笔。
fn split_filled(line: &DialogLine) -> Vec<DialogLine> {
    let text: Vec<char> = normalize(&line.text).chars().collect();
    let part = |span: Option<(usize, usize)>| span.map(|(start, end)| text[start..end].iter().collect::<String>());
    let found = RULES.dialogs.filled_field.find(&text, 0).and_then(|found| Some((part(found[1])?, part(found[2])?)));
    match found {
        Some((name, value)) if matches!(line.from, LineSource::Said | LineSource::Shown) => {
            let field = is_field_name(&name) && (ends(&RULES.dialogs.settled_endings, &name) || is_yes_no(&name));
            // “付款方式：微信支付”只是写着怎么付。
            let grave = gravest(std::iter::once(&value)) == Some(Word::Delete) || matches(&RULES.keep_words, &value) || matches(&RULES.overwrite_words, &value);
            if field && !is_speech(&value) && (!grave || is_status_text(&value)) {
                vec![DialogLine { from: LineSource::Field, text: name }, DialogLine { from: LineSource::Data, text: value }]
            } else {
                vec![line.clone()]
            }
        }
        _ => vec![line.clone()],
    }
}

fn sort_line(line: &DialogLine) -> Kind {
    let text = line.text.as_str();
    let short = !is_speech(text);
    // 只有“付款方式”这样怎么看都不是在付款的，写在哪都算一格的名字。
    let settled = is_field_name(text) && ends(&RULES.dialogs.settled_endings, text);
    match line.from {
        LineSource::Title => Kind::Title,
        LineSource::Data => Kind::Data,
        LineSource::Choice if is_field_name(text) && !is_loud(text) => Kind::Field,
        LineSource::Choice => Kind::Choice,
        LineSource::Said if settled && !is_yes_no(text) => Kind::Field,
        LineSource::Shown if short && is_loud(text) && !settled => Kind::Shown,
        LineSource::Shown | LineSource::Field | LineSource::Pick if is_field_name(text) => Kind::Field,
        _ if short && is_status_text(text) => Kind::Shown,
        _ => Kind::Said,
    }
}

fn without_file_names(text: &str) -> String {
    let text = RULES.dialogs.file_names.replace_all(&normalize(text), " | ");
    // 引号里写着付多少钱的，不是文件名，是在说付款。
    RULES
        .dialogs
        .quoted_names
        .replace_all_with(&text, |name| if RULES.dialogs.written_amount.is_match(name) && find_risk_word(name) == Some(Word::Payment) { name.to_string() } else { " | ".to_string() })
}

/// 按“确定”“提交”“下一步”、按不认得的按钮、按回车，会不会就把钱付出去。
///
/// 窗口里不管哪里写着付款的词都算，列表里、一格的名字、勾选框上、输入框里的也算：真会付款的窗口，写法太多，认不全，多停几下比替客户付了钱好。
/// 只放过说得清的：文件叫什么名字；列表里、格子里、勾选框上单独写着的“已付款”“付款记录”；写着“付款方式”“结算方式”，又看不出有钱要付的。
/// “付款方式”是个下拉框的不放过：选的是什么没有读，里面说不定就是“余额支付”。
/// 还没付的（“待付款”）不放过，写在列表里的也一样：这时候按“确定”，可能就是去付。
fn may_pay(sorted: &[(Kind, &DialogLine)]) -> bool {
    let dialogs = &RULES.dialogs;
    let written: Vec<(Kind, String)> = sorted.iter().map(|(kind, line)| (*kind, without_file_names(&line.text))).collect();
    let has = |words: &Pattern| written.iter().any(|(_, text)| words.is_match(&compact(text)));
    let (owes, instant) = (has(&dialogs.owing_words), has(&dialogs.instant_ways));
    let is_terms = |name: &str| {
        let name: Vec<char> = compact(&dialogs.field_tail.replace_first(name, |_, _| String::new())).chars().collect();
        dialogs.payment_terms.find(&name, 0).is_some_and(|found| {
            let value: String = found[1].map(|(start, end)| name[start..end].iter().collect()).unwrap_or_default();
            !instant && !is_speech(&value) && find_risk_word(&value) != Some(Word::Payment)
        })
    };
    let is_clear = |text: &str, picked: bool| {
        let name = command_name(text);
        (dialogs.paid_names.is_match(&compact(&name)) && !asks_something(text)) || (!picked && is_terms(&name))
    };
    let keep = |((kind, text), (_, line)): (&(Kind, String), &(Kind, &DialogLine))| {
        let clear = !owes && matches!(kind, Kind::Choice | Kind::Field | Kind::Data) && is_clear(text, line.from == LineSource::Pick);
        if clear { "|".to_string() } else { text.clone() }
    };
    let kept: Vec<String> = written.iter().zip(sorted).map(keep).collect();
    find_risk_word(&kept.join(" ")) == Some(Word::Payment)
}

/// “付款方式”“支付方式”“结算方式”这样，写着怎么付、什么时候付的一格。
pub fn tells_how_to_pay(name: &str) -> bool {
    is_field_name(name) && ends(&RULES.dialogs.settled_endings, name) && find_risk_word(name) == Some(Word::Payment)
}

fn is_paper_name(title: &str) -> bool {
    !is_speech(title) && find_risk_word(&RULES.dialogs.paper_names.replace_all(title, " | ")).is_none()
}

fn split_sentences(text: &str) -> Vec<String> {
    let text = without_file_names(text);
    text.split_inclusive(['。', '!', '?', ';']).filter(|sentence| !sentence.trim().is_empty()).map(str::to_string).collect()
}

impl Words {
    pub fn of(lines: &[DialogLine]) -> Words {
        let lines: Vec<DialogLine> = lines.iter().flat_map(split_filled).collect();
        let sorted: Vec<(Kind, &DialogLine)> = lines.iter().map(|line| (sort_line(line), line)).collect();
        let join = |kept: &dyn Fn(Kind, &str) -> bool| normalize(&sorted.iter().filter(|(kind, line)| kept(*kind, &line.text)).map(|(_, line)| line.text.as_str()).collect::<Vec<_>>().join("\n"));
        let pick = |wanted: Kind| -> Vec<String> { sorted.iter().filter(|(kind, _)| *kind == wanted).map(|(_, line)| without_file_names(&line.text)).collect() };
        let title = pick(Kind::Title).join(" ");
        // 里面又写了一遍标题的，还是那个标题。
        let speaks = |line: &DialogLine| compact(&without_file_names(&line.text)) != compact(&title);
        Words {
            said: sorted.iter().filter(|(kind, line)| *kind == Kind::Said && speaks(line)).flat_map(|(_, line)| split_sentences(&line.text)).collect(),
            shown: pick(Kind::Shown),
            choices: pick(Kind::Choice),
            fields: pick(Kind::Field),
            data: pick(Kind::Data),
            is_form: sorted.iter().any(|(kind, line)| line.from == LineSource::Data || (matches!(line.from, LineSource::Field | LineSource::Pick) && *kind == Kind::Field)),
            is_paper: is_paper_name(&title),
            whole: join(&|_, _| true),
            unlabelled: join(&|kind, _| kind != Kind::Field),
            pays: may_pay(&sorted),
            unsettled: join(&|kind, text| kind != Kind::Data || !RULES.dialogs.settled_line.is_match(&compact(text))),
            title,
        }
    }

    /// 标题和弹窗自己说的话。
    pub(super) fn own(&self) -> impl Iterator<Item = &String> {
        std::iter::once(&self.title).chain(&self.said)
    }

    /// 弹窗自己写着的：标题、说的话、单独摆着的那几个字、“删除原因”“付款金额”这样的一格。
    fn written(&self) -> impl Iterator<Item = &String> {
        self.own().chain(&self.shown).chain(self.fields.iter().filter(|field| !ends(&RULES.dialogs.settled_endings, field)))
    }

    /// 平常不用问的“修改”“刷新”，弹窗问着话的时候按下去是答应，答应的是什么。看弹窗自己写着的，列表里的付款不算。
    pub(super) fn answered_risk(&self) -> Option<Word> {
        let chosen = gravest(self.choices.iter()).filter(|word| *word == Word::Delete);
        gravest(self.written()).or(chosen)
    }

    /// 按“确定”、按不认得的按钮，答应的是什么。付款见 `may_pay`；删除看弹窗自己写着的，和勾选框上写着的。
    pub(super) fn agreed_risk(&self) -> Option<Word> {
        if self.pays {
            return Some(Word::Payment);
        }
        // 一句一句看，再连起来看：放过了的“付款记录”跟删除写在一个弹窗里，不能把删除盖住。
        let deletes = |texts: &[&String]| texts.iter().any(|text| find_risk_word(text) == Some(Word::Delete)) || risk_of_all(texts.iter().copied()) == Some(Word::Delete);
        (deletes(&self.written().collect::<Vec<_>>()) || deletes(&self.choices.iter().collect::<Vec<_>>())).then_some(Word::Delete)
    }

    /// 查询、翻页、保存、勾一下、选一行，不会答应什么，只有弹窗自己就在说付款、删除的才算。
    /// 按“否”是不是退一步，看的也是这个。
    ///
    /// 一张要填的表单叫“付款单录入”，那是这张单子的名字，在里面“新增行”不是在付款；叫“确认付款”的，说的就是付款。
    pub(super) fn spoken_risk(&self) -> Option<Word> {
        gravest(self.own().skip(usize::from(self.is_form && self.is_paper)))
    }
}

pub(super) fn risk_of_all<'a>(texts: impl Iterator<Item = &'a String>) -> Option<Word> {
    find_risk_word(&texts.map(String::as_str).collect::<Vec<_>>().join(" "))
}

fn gravest<'a>(texts: impl Iterator<Item = &'a String>) -> Option<Word> {
    risk_of_all(texts).filter(|word| *word != Word::Submit)
}
