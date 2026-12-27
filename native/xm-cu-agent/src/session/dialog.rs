//! 弹窗里读到的一个个控件，分清每一行字写在哪里，再看有没有读全。怎么读在 `session.rs`，怎么判在 `rules/dialog.rs`。

use crate::desktop::{Element, Holder};
use crate::protocol::{self, DialogLine, LineSource, Rect, Role, clip};
use crate::rules::{self, dialog::Words};

/// 输入框前面那几个字，跟它隔开这么远的就不是说它的了。
const LABEL_GAP: i32 = 200;

/// 弹窗里读到的一个控件。
pub(super) struct Found<Node> {
    pub element: Element<Node>,
    /// 在列表、表格里面。
    pub listed: bool,
    /// 紧跟在它后面的那一个是等着填、等着选的，是哪一种。
    pub before: Option<Role>,
}

pub(super) struct Told {
    pub lines: Vec<DialogLine>,
    pub words: Words,
    pub unread: bool,
    /// 能按的那些叫什么、在哪。
    buttons: Vec<(String, Rect)>,
}

/// 等着填、等着选的，前面那几个字就是说它的。只能看不能改的框也一样；“是否含税”后面跟着的勾选框没有名字，或者只叫“是”“否”。
pub(super) fn takes_answer<Node>(element: &Element<Node>) -> bool {
    match element.role {
        Role::Edit | Role::Document | Role::ComboBox | Role::Spinner | Role::Slider => true,
        Role::Container | Role::Custom => element.value.is_some(),
        Role::CheckBox | Role::RadioButton => matches!(rules::compact(&element.name).as_str(), "" | "是" | "否" | "有" | "无" | "yes" | "no"),
        _ => false,
    }
}

/// 写在它左边同一行，或者就在它上面一行的，隔开多远。
fn gap(label: Rect, answer: Rect) -> Option<i32> {
    let shared = (label.y + label.height).min(answer.y + answer.height) - label.y.max(answer.y);
    let across = answer.x - (label.x + label.width);
    let down = answer.y - (label.y + label.height);
    let over = (label.x + label.width).min(answer.x + answer.width) - label.x.max(answer.x);
    let aside = Some(across).filter(|across| shared * 2 >= label.height.min(answer.height) && (-4..=LABEL_GAP).contains(across));
    aside.or(Some(down).filter(|down| over > 0 && (-4..=label.height).contains(down)))
}

/// 是说哪一格的：等着填的写 `Field`，等着在下拉框里选的写 `Pick`。不是一格的名字给 `None`。
///
/// 后面跟着的、同名的、离得最近的，有一个是下拉框就算：先后跟摆在哪不一定对得上，说不清的当成没读到选的是什么。
fn read_label<Node>(found: &Found<Node>, answers: &[&Element<Node>]) -> Option<LineSource> {
    let Element { role: Role::Text, name, bounds, .. } = &found.element else { return None };
    let named = answers.iter().filter(|answer| rules::compact(&answer.name) == rules::compact(name)).map(|answer| answer.role);
    let near = answers.iter().filter_map(|answer| Some((gap((*bounds)?, answer.bounds?)?, answer.role)));
    let nearest = near.min_by_key(|(gap, role)| (*gap, *role != Role::ComboBox)).map(|(_, role)| role);
    let kinds: Vec<Role> = named.chain(found.before).chain(nearest).collect();
    (!kinds.is_empty()).then_some(if kinds.contains(&Role::ComboBox) { LineSource::Pick } else { LineSource::Field })
}

fn has_name<Node>(element: &Element<Node>) -> bool {
    !rules::compact(&element.name).is_empty()
}

/// 没写名字、扁扁一条的图，多半是把一行字画成了图。
fn is_drawn_line<Node>(element: &Element<Node>) -> bool {
    let shaped = element.bounds.is_some_and(|bounds| bounds.width >= 100 && (12..=60).contains(&bounds.height) && bounds.width >= bounds.height * 3);
    element.role == Role::Image && !has_name(element) && shaped
}

/// 这一个上写着的，每一样写在哪里。按钮、菜单、标签页、表头上的是它自己的名字，不是弹窗在问什么。
fn read_lines<Node>(found: &Found<Node>, label: Option<LineSource>) -> Vec<(LineSource, &String)> {
    let element = &found.element;
    let Element { role, name, value, .. } = element;
    let (named, holds) = match role {
        Role::ListItem | Role::DataItem | Role::TreeItem | Role::Cell => (LineSource::Data, LineSource::Data),
        // 有的软件把填着的字又当成名字报一遍。
        Role::Edit | Role::Document => (if value.as_ref() == Some(name) { LineSource::Data } else { LineSource::Field }, LineSource::Data),
        Role::Text => (label.unwrap_or(LineSource::Said), LineSource::Said),
        Role::Link | Role::Image => (LineSource::Said, LineSource::Said),
        // 分组框的名字跟一格的名字一样，“收货信息”不是在问要不要收货。
        Role::Container | Role::Custom => (if element.holder == Holder::Section && rules::dialog::is_section_name(name) { LineSource::Field } else { LineSource::Shown }, LineSource::Shown),
        Role::CheckBox | Role::RadioButton => (LineSource::Choice, LineSource::Choice),
        // 前面没有字，“付款方式”是下拉框自己的名字。别的名字不算：有的软件把选中的那一项当成名字报。
        Role::ComboBox if !found.listed && rules::dialog::tells_how_to_pay(name) => return vec![(LineSource::Pick, name)],
        _ => return Vec::new(),
    };
    // 软件拿一段字、一张图当按钮，只写着“取消”的，跟真的按钮一样，不算弹窗说的。
    let button = !found.listed && label.is_none() && matches!(role, Role::Text | Role::Link | Role::Image | Role::Container | Role::Custom) && rules::is_only_a_button(name);
    let lines = [(named, Some(name).filter(|_| !button)), (holds, value.as_ref())];
    lines.into_iter().filter_map(|(from, text)| Some((if found.listed { LineSource::Data } else { from }, text.filter(|text| !text.trim().is_empty())?))).collect()
}

/// 看得见、又不是标题和按钮上的字，才算真的读到了弹窗的话。
///
/// 图和框框的名字客户看不见，“Panel1”说明不了读到了什么；链接、勾选框、能改的输入框旁边多半还有别的话，只读到它们也不算。
/// “查找内容”这样在输入框前面的，是一格的名字，不是按钮。
fn says_something<Node>(element: &Element<Node>, title: &str, label: bool) -> bool {
    let shown = match element.role {
        Role::Text | Role::ListItem | Role::DataItem | Role::TreeItem | Role::Cell => [Some(&element.name), element.value.as_ref()],
        Role::Container | Role::Custom => [None, element.value.as_ref()],
        _ => [None, None],
    };
    let title = rules::compact(title);
    let is_said = |words: &String| !rules::compact(words).is_empty() && rules::compact(words) != title && (label || !rules::is_button_word(words));
    element.bounds.is_some() && shown.into_iter().flatten().any(is_said)
}

fn length(text: &str) -> usize {
    text.encode_utf16().count()
}

/// 只发得出这么多字。放不下的先留弹窗自己说的话，列表里的排在后面。给不全的回 `true`。
fn fit(lines: Vec<DialogLine>) -> (Vec<DialogLine>, bool) {
    fn take(lines: Vec<DialogLine>) -> (Vec<DialogLine>, bool) {
        let (mut kept, mut used): (Vec<DialogLine>, usize) = (Vec::new(), 0);
        for line in lines {
            // 主进程拿空格把每一行连起来给客户看，写了两遍的只说一遍。
            let again = kept.iter().any(|before| before.text == line.text);
            let room = protocol::DIALOG_LENGTH.saturating_sub(used + usize::from(!kept.is_empty()));
            if kept.len() == protocol::DIALOG_LINES {
                return (kept, true);
            }
            if !again && length(&line.text) > room {
                let text = clip(&line.text, room);
                kept.extend((!text.trim().is_empty()).then_some(DialogLine { text, ..line }));
                return (kept, true);
            }
            used += if again { 0 } else { usize::from(!kept.is_empty()) + length(&line.text) };
            kept.push(line);
        }
        (kept, false)
    }
    let (kept, cut) = take(lines.clone());
    if !cut {
        return (kept, false);
    }
    let (data, own): (Vec<DialogLine>, Vec<DialogLine>) = lines.into_iter().partition(|line| line.from == LineSource::Data);
    (take(own.into_iter().chain(data).collect()).0, true)
}

/// `stopped` 是有一块没看到。
pub(super) fn tell<Node>(title: &str, found: &[Found<Node>], stopped: bool) -> Told {
    let answers: Vec<&Element<Node>> = found.iter().filter(|found| !found.listed && takes_answer(&found.element)).map(|found| &found.element).collect();
    let mut lines: Vec<DialogLine> = Vec::new();
    let mut push = |from: LineSource, text: &str| {
        let line = DialogLine { from, text: clip(text, usize::MAX) };
        if !line.text.trim().is_empty() && !lines.contains(&line) {
            lines.push(line);
        }
    };
    push(LineSource::Title, title);
    let (mut unread, mut said) = (stopped, false);
    for shown in found {
        let label = if shown.listed { None } else { read_label(shown, &answers) };
        unread |= shown.element.unreadable;
        said |= says_something(&shown.element, title, label.is_some());
        for (from, text) in read_lines(shown, label) {
            push(from, text);
        }
    }
    // 没有要填的、也没有列表，就是一个写着话的弹窗，那条图上画着的多半就是它要问的。
    unread |= !found.iter().any(|shown| shown.listed || takes_answer(&shown.element)) && found.iter().any(|shown| is_drawn_line(&shown.element));
    let pressed = |element: &Element<Node>| {
        let button = rules::is_button(element.role) || matches!(element.role, Role::Text | Role::Image | Role::Container | Role::Custom);
        element.bounds.filter(|_| button && !element.title_bar && has_name(element)).map(|bounds| (rules::compact(&element.name), bounds))
    };
    let buttons = found.iter().filter(|shown| !shown.listed).filter_map(|shown| pressed(&shown.element)).collect();
    let (lines, cut) = fit(lines);
    Told { words: Words::of(&lines), lines, unread: unread || !said || cut, buttons }
}

impl Told {
    /// 弹窗里还有一个同名的按钮，不在同一个地方：“取消”有两个的，多半一张卡片上一个，说不清哪个是不办了。
    pub fn has_twins(&self, name: &str) -> bool {
        let name = rules::compact(name);
        let places: Vec<Rect> = self.buttons.iter().filter(|(other, _)| *other == name).map(|(_, bounds)| *bounds).collect();
        let apart = |one: &Rect, other: &Rect| one.x >= other.x + other.width || other.x >= one.x + one.width || one.y >= other.y + other.height || other.y >= one.y + one.height;
        places.iter().enumerate().any(|(index, one)| places[index + 1..].iter().any(|other| apart(one, other)))
    }
}

/// 列表、表格、树，和里面的一行一格。往里的都是数据。
pub(super) fn starts_list<Node>(element: &Element<Node>) -> bool {
    element.holder == Holder::List || matches!(element.role, Role::ListItem | Role::DataItem | Role::TreeItem | Role::Cell)
}
