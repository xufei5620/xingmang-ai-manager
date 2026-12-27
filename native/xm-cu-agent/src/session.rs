//! 一条请求怎么做。主进程核过的，这里从头再核一遍：核不出来就回“不能操作”，不猜。

use std::cell::RefCell;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::Arc;
use std::time::Duration;

use serde::de::DeserializeOwned;

use crate::base64;
use crate::desktop::{Desktop, Element, Event, Inserted, Unanswered};
use crate::gate::Gate;
use crate::keys::{Key, press, read_keys};
use crate::protocol::{
    self, BeginParams, CaptureParams, ClickParams, Confirmation, Control, Direction, Expectation, Failure, HelloParams, HotkeyParams, NoParams, Observation, ObserveParams, Operation, Owner, Payload,
    Place, Rect, Request, Role, ScrollParams, Session, Target, TreeParams, TypeParams, Window, clip, clip_middle,
};
use crate::rules::{self, Act, Aim, Dialog, Risk};

/// 打字一段一段来，每段之间都能停。段太长，叫停以后还排在对方软件里的字就多。
const UNITS_AT_ONCE: usize = 16;
const BETWEEN_CHUNKS: Duration = Duration::from_millis(10);
/// 点进去、切过去以后，对方软件要一小会儿才把光标放好。
const FOCUS_WAITS: u32 = 10;
const FOCUS_WAIT: Duration = Duration::from_millis(30);
/// 看控件最多走这么多个、看这么久，到了就算没看完。
const MAX_VISITED: usize = 6_000;
const MAX_WALK_MS: u64 = 6_000;
const MAX_DIALOG_ELEMENTS: usize = 200;
/// 从弹窗里的一个按钮往外，最多找这么多层找到弹窗自己。
const MAX_DIALOG_LAYERS: usize = 60;
/// 从鼠标下面那个往外找这么几层，看是不是在下拉框、数字框里面。
const MAX_AROUND: usize = 4;
/// 从落点往外一层层找到目标，最多这么多层。再多就是看不清，不点。
const MAX_LAYERS: usize = 12;
/// 读一行里每一格写着什么，最多看这么多个、往里看这么几层、看这么久。主进程等看一眼的回话只等 3 秒。
const MAX_ROW_ELEMENTS: usize = 100;
const MAX_ROW_DEPTH: u32 = 6;
const MAX_ROW_MS: u64 = 800;
/// 一个按钮高不过它上面那段字、那张图的几倍，宽不过那个高度的几倍，最高又是多少（屏幕放大一倍也够）。再大的是一栏、一页。
const BUTTON_HEIGHTS: i32 = 5;
const BUTTON_WIDTHS: i32 = 30;
const BUTTON_HEIGHT: i32 = 160;
/// 系统对话框的窗口种类。
const DIALOG: &str = "#32770";

struct Tree<Node> {
    id: String,
    popup: Option<String>,
    nodes: Vec<Node>,
}

/// 前面有没有小窗口，主窗口和它各在屏幕上哪里。
#[derive(Debug, Clone, PartialEq, Eq)]
struct Layout {
    popup: Option<String>,
    places: Vec<(String, Rect)>,
}

impl Layout {
    fn of(seen: &Observation) -> Layout {
        let places = std::iter::once(&seen.window).chain(&seen.popup).map(|window| (window.window_id.clone(), window.bounds)).collect();
        Layout { popup: seen.popup.as_ref().map(|popup| popup.window_id.clone()), places }
    }
}

struct Shot {
    id: String,
    /// 拍的时候窗口在哪。之后挪过、改过大小，图里的位置就不是原来那个东西了。
    layout: Layout,
    area: Rect,
    width: u32,
    height: u32,
}

/// 要动的那个东西，刚刚重新读过。
struct Aimed<Node> {
    /// 图里的位置写 `p1`，光标所在写 `f1`，别的是控件列表里的编号。
    reference: String,
    element: Option<Element<Node>>,
    point: Option<(i32, i32)>,
    /// 按编号来的要核那个位置点下去是不是真的落在它身上。
    named: bool,
    /// AI 看的时候前面有没有小窗口。
    popup: Option<String>,
    /// 照着图来的，拍的时候窗口在哪。
    layout: Option<Layout>,
}

/// 看到的，连同读到的那两个控件本身：核过的是哪一个，动的时候就还得是那一个。
struct Look<Node> {
    seen: Observation,
    control: Option<Element<Node>>,
    focused: Option<Element<Node>>,
    /// 主窗口自己是哪一个。往外找的时候到它为止。
    itself: Option<Node>,
    row: Option<Row>,
}

impl<Node> Look<Node> {
    /// 外面几样没过，里面的没有读。
    fn from_outside(seen: Observation) -> Look<Node> {
        Look { seen, control: None, focused: None, itself: None, row: None }
    }
}

/// 要点的那个在表格、列表的一行里时，那一行写着什么。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
struct Row {
    /// 给客户看的，一格一行：有内容的用内容，没有才用名字。
    shown: String,
    /// 拿来比的，没有截短：每一格的名字和内容都带上，空着的格子也占一个位置。
    all: Vec<String>,
    /// 有一格问不出来的、太多没看完的、说不准是不是一整行的，不算读全。
    whole: bool,
}

impl Row {
    /// 报给主进程的：给客户看的那段字，和没有截短的整行的摘要，点头以后照它核还是不是这一行。没读全的、截完什么都没写的没有摘要：
    /// 有摘要的一定写着字，主进程照这个核，对不上的整条不认。
    fn tell(&self) -> (String, Option<String>) {
        let shown = if self.whole { clip(&self.shown, protocol::ROW_LENGTH) } else { String::new() };
        let half = |part: u8| {
            let mut hasher = DefaultHasher::new();
            (part, &self.all).hash(&mut hasher);
            hasher.finish()
        };
        let digest = (!shown.is_empty()).then(|| format!("{:016x}{:016x}", half(0), half(1)));
        (shown, digest)
    }

    /// 是不是还写着原来那些。那时候读全了的，现在也要读全、一样都不差；没读全的，比两次都读到了的那一段。
    fn keeps(&self, before: &Row) -> bool {
        if before.whole { self == before } else { self.all.iter().zip(&before.all).all(|(now, before)| now == before) }
    }
}

struct Reading {
    shown: Vec<String>,
    all: Vec<String>,
    visited: usize,
    deadline: u64,
    /// 读到这里读不下去了，后面的都不读：两次读到的长短不一样，前面那一段还是对得上。
    stopped: bool,
}

/// 一个位置第一次看的时候是什么。客户点头点的就是那一个，后来换成种类、名字都一样的另一个也不算。
struct First<Node> {
    place: Place,
    node: Option<Node>,
    row: Option<Row>,
}

/// 动手之前那个位置上要对得上的几样。
struct Held<'a, Node> {
    place: &'a Place,
    aimed: &'a Aimed<Node>,
    control: Option<&'a Element<Node>>,
    itself: Option<&'a Node>,
    layout: &'a Layout,
}

/// 最后一眼要核哪些。
struct Last<'a, Node> {
    layout: &'a Layout,
    /// 要点的位置。按键、打字没有。
    point: Option<(i32, i32)>,
    cursor: Cursor<'a, Node>,
}

enum Cursor<'a, Node> {
    /// 光标在哪都行：点的。
    Anywhere,
    /// 还在这个框里。字是我们打的，框里的内容本来就在变。
    Within(&'a Node),
    /// 还在表格的这一格里，见 `Spot`。
    InCell(&'a Spot<'a, Node>),
    /// 跟核的时候一模一样。那时候读不到的，现在也得读不到。
    Still(Option<&'a Element<Node>>),
}

/// 往表格的一格里打字，光标上一次看的时候在哪。
///
/// 打第一个字，表格会另开一个小输入框，光标跟着过去，那是正常的；打到一半自己跳到下一格，剩下的字就填进别的格了。
struct Spot<'a, Node> {
    cell: &'a Element<Node>,
    at: RefCell<(Stage, Node)>,
}

/// 只会往后走：整张表拿着光标，选中这一格，这一格的小输入框开了。往回走就是输入框关了，再打就不知道打到哪。
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Stage {
    Table,
    Selected,
    Writing,
}

pub struct Operator<D: Desktop> {
    desktop: D,
    gate: Arc<Gate>,
    elevated: bool,
    host_process_id: u32,
    host_directory: Option<String>,
    begun: Option<Target>,
    tree: Option<Tree<D::Node>>,
    shot: Option<Shot>,
    first: Option<First<D::Node>>,
    snapshots: u32,
    pause: fn(Duration),
}

fn read<T: DeserializeOwned>(request: &Request) -> Result<T, Failure> {
    serde_json::from_value(request.params.clone()).map_err(|_| Failure::BadRequest)
}

/// 外面那个按钮报出去的样子。
fn describe_around<Node>(around: &Element<Node>) -> Control {
    describe(around, "a1".into(), 0)
}

fn describe<Node>(element: &Element<Node>, reference: String, depth: u32) -> Control {
    let value = element.value.as_deref().filter(|_| element.role != Role::Password);
    Control {
        reference,
        depth,
        role: element.role,
        name: clip(&element.name, protocol::NAME_LENGTH),
        value: value.map(|value| clip_middle(value, protocol::NAME_LENGTH)),
        enabled: element.enabled,
        focused: element.focused,
        bounds: element.bounds,
    }
}

/// 弹出来的小窗口。没有小窗口、主窗口自己就是系统的对话框的，也算。
fn dialog_window(seen: &Observation) -> Option<&Window> {
    seen.popup.as_ref().or_else(|| (seen.window.window_class == DIALOG).then_some(&seen.window))
}

/// 点的时候拿去判的弹窗。按键时要换成光标停着的那个在不在里面。
fn dialog_of(seen: &Observation) -> Dialog<'_> {
    Dialog { text: seen.dialog_text.as_deref(), unread: seen.dialog_unread, inside: seen.control_in_dialog, title_bar: seen.control_in_title_bar }
}

/// 主进程核的是哪个控件，现在就得还是它。
fn check_expected(expected: Option<&Expectation>, found: Option<&Control>) -> Result<(), Failure> {
    match (expected, found) {
        (None, None) => Ok(()),
        (Some(_), None) => Err(Failure::ControlGone),
        (Some(expected), Some(found)) if expected.role == found.role && expected.name == found.name => Ok(()),
        _ => Err(Failure::ControlChanged),
    }
}

/// 外面那个按钮也一样。一边有、一边没有，也算换了。
fn check_around(expected: Option<&Expectation>, found: Option<&Control>) -> Result<(), Failure> {
    let kept = match (expected, found) {
        (None, None) => true,
        (Some(expected), Some(found)) => expected.role == found.role && expected.name == found.name,
        _ => false,
    };
    if kept { Ok(()) } else { Err(Failure::ControlChanged) }
}

fn check_enabled(control: Option<&Control>) -> Result<(), Failure> {
    if control.is_some_and(|control| !control.enabled) { Err(Failure::ControlDisabled) } else { Ok(()) }
}

/// 自己画的一整块、装东西的框框：种类说明不了它是不是按钮。
fn is_drawn(role: Role) -> bool {
    matches!(role, Role::Container | Role::Custom)
}

/// `around` 比 `inside` 大不了多少，像是同一个按钮。量不出来的不算。
fn is_button_around<Node>(around: &Element<Node>, inside: &Element<Node>) -> bool {
    let (Some(around), Some(inside)) = (around.bounds, inside.bounds) else { return false };
    around.height <= BUTTON_HEIGHT && around.height <= inside.height.saturating_mul(BUTTON_HEIGHTS) && around.width <= inside.height.saturating_mul(BUTTON_WIDTHS)
}

fn is_alike<Node>(now: &Element<Node>, before: &Element<Node>) -> bool {
    now.role == before.role && now.name == before.name
}

/// 落在目标里面的另一个东西上，还算不算点了目标。自己就能按的不算：点一行点到行里的“删除”，办的是删除。
fn check_inside(role: Role) -> Result<(), Failure> {
    match role {
        Role::Text | Role::Image | Role::Container | Role::Custom | Role::Edit | Role::Document | Role::Cell | Role::ListItem | Role::DataItem | Role::TreeItem => Ok(()),
        Role::Button
        | Role::SplitButton
        | Role::MenuItem
        | Role::Link
        | Role::CheckBox
        | Role::RadioButton
        | Role::ComboBox
        | Role::Tab
        | Role::Header
        | Role::Spinner
        | Role::Slider
        | Role::ScrollBar
        | Role::Password => Err(Failure::TargetCovered),
    }
}

/// `around` 装着 `inside`，又高不了多少，像是装着这一格的那一行。量不出来的不算。
fn is_line_around<Node>(around: &Element<Node>, inside: &Element<Node>) -> bool {
    let (Some(around), Some(inside)) = (around.bounds, inside.bounds) else { return false };
    around.height.saturating_mul(2) <= inside.height.saturating_mul(3)
}

/// 从要点的那个往外看到的按钮。`unread` 是看到一半对方不回话，再往外还有没有不知道。
struct Around<Node> {
    found: Option<Element<Node>>,
    unread: bool,
    /// 中间隔着没有名字的按钮：点的是那个没名字的，`found` 只是装着它。
    unnamed: bool,
}

/// 为什么要点那里：办那件事（连同客户点头点的是哪一种、主进程看到外面是哪个按钮、弹窗里写着什么），还是只为了把光标放进去。
#[derive(Clone, Copy)]
enum Purpose<'a> {
    Press { confirmed: Option<Confirmation>, around: Option<&'a Expectation>, around_unread: bool, dialog: Dialog<'a> },
    Write,
}

/// 落点和目标之间的一层：按下去先到它那里，所以它自己也要过一遍。`lowest` 是最里面、真正落到的那一层。
fn check_layer<Node>(layer: &Element<Node>, target: &Element<Node>, lowest: bool, purpose: Purpose<'_>) -> Result<(), Failure> {
    check_inside(layer.role)?;
    let row = is_row(target.role);
    let confirmed = match purpose {
        // 输入框里的字是填的内容，写着什么都不是按钮。格子不一样，里面可能真有一个按钮。
        Purpose::Write if layer.role == Role::Text && !row => return Ok(()),
        Purpose::Write => None,
        // 按钮上的字就是它自己的名字，连着弹窗那句话已经判过一遍，不再单独判。差一个字都不算。
        // 目标是一行数据时，它的名字不一定判过，照样判。
        Purpose::Press { .. } if layer.name == target.name && !row => return Ok(()),
        Purpose::Press { confirmed, .. } => confirmed,
    };
    // 有的软件拿一段字、一张图、自己画的一块当按钮，种类上看不出来，就看它写着什么。
    // 不认得的字不算：一行里、一个按钮上本来就有字，目标已经判过一遍了。
    match rules::classify_inside(&describe(layer, String::new(), 0)) {
        Risk::Plain | Risk::Confirm(Confirmation::Unrecognized) => {}
        Risk::Confirm(kind) if confirmed == Some(kind) => {}
        // 左边的分类叫“待审核”，里面的那段字也是“待审核”：客户点头点的就是这几个字。
        Risk::Confirm(_) if confirmed == Some(Confirmation::Unrecognized) && layer.name == target.name => {}
        // 一行中间写着“已付款”“未付款”，只是说办到哪一步。不点，也不用停下来请客户付款，让 AI 换一格点。
        Risk::Payment if row && rules::is_status_text(&layer.name) => return Err(Failure::TargetCovered),
        // 写着删除、提交，客户没有答应过。主进程只看得到目标，问不到它，所以让 AI 直接去点它自己，那时候再问。
        Risk::Confirm(_) => return Err(Failure::TargetCovered),
        risk => rules::check_confirmation(risk, confirmed)?,
    }
    // 一行、一格里面的图、自己画的块、图标字，多半是给这一行用的小按钮，办什么事又说不出来。跟这一行同名的图就是这一行的样子。
    let unclear = match layer.role {
        Role::Image => layer.name != target.name,
        Role::Custom => true,
        // 装着字的框框到处都有；正好落在它身上，那里就什么字都没有。
        Role::Container => lowest,
        Role::Text => is_glyph(&layer.name),
        // 一行里面又套着一行：树展开以后，上一级的正中间就是下面的哪一级，点下去选中的是它。格子在行里，不算。
        Role::ListItem | Role::DataItem | Role::TreeItem => true,
        _ => false,
    };
    if row && unclear { Err(Failure::TargetCovered) } else { Ok(()) }
}

/// 弹窗里这些上面写着的，算弹窗的话。按钮、菜单、标签页、表头上的是它自己的名字，不是弹窗在问什么。
fn has_words(role: Role) -> bool {
    matches!(
        role,
        Role::Text
            | Role::Container
            | Role::Custom
            | Role::Edit
            | Role::Document
            | Role::ListItem
            | Role::DataItem
            | Role::TreeItem
            | Role::Cell
            | Role::Link
            | Role::Image
            | Role::CheckBox
            | Role::RadioButton
    )
}

/// 看得见、又不是标题和按钮上的字，才算真的读到了弹窗的话。
///
/// 图和框框的名字客户看不见，“Panel1”说明不了读到了什么；链接、勾选框、能改的输入框旁边多半还有别的话，只读到它们也不算。
fn says_something<Node>(element: &Element<Node>, title: &str) -> bool {
    let shown = match element.role {
        Role::Text | Role::ListItem | Role::DataItem | Role::TreeItem | Role::Cell => [Some(&element.name), element.value.as_ref()],
        Role::Container | Role::Custom => [None, element.value.as_ref()],
        _ => [None, None],
    };
    let title = rules::compact(title);
    let is_said = |words: &String| !rules::compact(words).is_empty() && rules::compact(words) != title && !rules::is_button_word(words);
    element.bounds.is_some() && shown.into_iter().flatten().any(is_said)
}

fn is_row(role: Role) -> bool {
    matches!(role, Role::ListItem | Role::DataItem | Role::TreeItem | Role::Cell)
}

/// 只有符号，一个字、一个数都没有。空着的、拿横线占着位置的格子不算。
fn is_glyph(name: &str) -> bool {
    let mut marks = name.chars().filter(|mark| !mark.is_whitespace() && !"-–—/_".contains(*mark)).peekable();
    marks.peek().is_some() && marks.all(|mark| !mark.is_alphanumeric())
}

/// 闸门里的最后一眼，只看几样快的：没锁屏、还在最前面、没有冒出小窗口、窗口没有挪、位置上面还是它、光标还在原来那里。
fn last_look<D: Desktop>(desktop: &mut D, target: &Target, last: &Last<D::Node>) -> Result<(), Failure> {
    let is_target = |owner: Option<Owner>| owner.is_some_and(|owner| owner.window_id == target.window_id && owner.process_id == target.process_id);
    if desktop.session() != Session::Unlocked {
        return Err(Failure::BlockedSession);
    }
    if !is_target(desktop.foreground(&target.window_id)) {
        return Err(Failure::TargetNotForeground);
    }
    if desktop.popup(&target.window_id) != last.layout.popup {
        return Err(Failure::SnapshotStale);
    }
    if let Some((x, y)) = last.point {
        // 位置是按窗口刚才在哪算的。
        if last.layout.places.iter().any(|(id, bounds)| desktop.bounds(id) != Some(*bounds)) {
            return Err(Failure::SnapshotStale);
        }
        if !is_target(desktop.owner_at(&target.window_id, x, y)) {
            return Err(Failure::TargetCovered);
        }
    }
    let (kept, failure) = match last.cursor {
        Cursor::Anywhere => return Ok(()),
        // 打字打到一半，光标跑到别的框里去了。
        Cursor::Within(holder) => (desktop.focused(target.process_id).is_some_and(|focused| desktop.same(&focused.node, holder)), Failure::InputRejected),
        Cursor::InCell(spot) => (still_in_cell(desktop, target, spot), Failure::InputRejected),
        Cursor::Still(before) => {
            let kept = match (desktop.focused(target.process_id), before) {
                (None, None) => true,
                (Some(now), Some(before)) => is_alike(&now, before) && desktop.same(&now.node, &before.node),
                _ => false,
            };
            (kept, Failure::ControlChanged)
        }
    };
    if kept { Ok(()) } else { Err(failure) }
}

/// 光标还在这一格里。换了地方、看不出在哪的都不算。
fn still_in_cell<D: Desktop>(desktop: &mut D, target: &Target, spot: &Spot<D::Node>) -> bool {
    let Some(now) = desktop.focused(target.process_id) else { return false };
    let Some(stage) = stage_of(desktop, &now, spot.cell) else { return false };
    let mut before = spot.at.borrow_mut();
    let kept = stage > before.0 || (stage == before.0 && desktop.same(&now.node, &before.1));
    if kept {
        *before = (stage, now.node);
    }
    kept
}

/// 拿着光标的这个跟要填的那一格是什么关系。不是这一格的给 `None`。
fn stage_of<D: Desktop>(desktop: &mut D, focused: &Element<D::Node>, cell: &Element<D::Node>) -> Option<Stage> {
    if focused.role == Role::Password {
        return None;
    }
    if desktop.same(&focused.node, &cell.node) {
        return Some(Stage::Selected);
    }
    if desktop.within(&focused.node, &cell.node) {
        return Some(Stage::Writing);
    }
    if desktop.within(&cell.node, &focused.node) {
        return Some(Stage::Table);
    }
    // 有的表格只有一个小输入框，挂在表上，写哪一格就挪到哪一格上面，所以每次都要看它现在盖着的是不是这一格。
    let writes = matches!(focused.role, Role::Edit | Role::Document | Role::ComboBox | Role::Spinner);
    let bounds = desktop.refresh(&cell.node).filter(|_| writes)?.bounds?;
    let (x, y) = bounds.center();
    focused.bounds.is_some_and(|over| over.contains(x, y)).then_some(Stage::Writing)
}

impl<D: Desktop> Operator<D> {
    pub fn new(desktop: D, gate: Arc<Gate>, elevated: bool) -> Operator<D> {
        Operator { desktop, gate, elevated, host_process_id: 0, host_directory: None, begun: None, tree: None, shot: None, first: None, snapshots: 0, pause: std::thread::sleep }
    }

    #[cfg(any(test, feature = "fake"))]
    pub fn without_waiting(mut self) -> Operator<D> {
        self.pause = |_| {};
        self
    }

    pub fn handle(&mut self, request: &Request) -> Result<Payload, Failure> {
        self.gate.check(request.seq)?;
        let seq = request.seq;
        match (request.op, &request.target) {
            (Operation::Hello, None) => self.hello(&read(request)?),
            (Operation::ListWindows, None) => {
                read::<NoParams>(request)?;
                self.list_windows()
            }
            (Operation::CheckWindow, Some(target)) => {
                read::<NoParams>(request)?;
                self.check_window(target)
            }
            (Operation::Begin, Some(target)) => self.begin(seq, target, &read(request)?),
            // 往下的都要先开始：主进程发 `begin` 就是说客户已经点了“允许”。
            (_, Some(target)) if self.begun.as_ref() != Some(target) => Err(Failure::BadRequest),
            (Operation::Observe, Some(target)) => {
                let ObserveParams { at } = read(request)?;
                self.gate.look_again();
                self.observe(target, at).map(|seen| Payload::Observation(Box::new(seen)))
            }
            (Operation::InspectTree, Some(target)) => self.inspect_tree(seq, target, &read(request)?),
            (Operation::CaptureRegion, Some(target)) => self.capture(seq, target, &read(request)?),
            (Operation::Click, Some(target)) => self.click(seq, target, &read(request)?),
            (Operation::TypeText, Some(target)) => self.type_text(seq, target, &read(request)?),
            (Operation::Hotkey, Some(target)) => self.hotkey(seq, target, &read(request)?),
            (Operation::Scroll, Some(target)) => self.scroll(seq, target, &read(request)?),
            _ => Err(Failure::BadRequest),
        }
    }

    fn hello(&mut self, params: &HelloParams) -> Result<Payload, Failure> {
        self.host_process_id = params.host_process_id;
        self.host_directory = self.desktop.host_directory(params.host_process_id);
        // 认不出自己家在哪，就没法保证不去点自己的“允许”按钮。
        if self.host_directory.is_none() {
            return Err(Failure::Internal);
        }
        Ok(Payload::Hello { protocol: protocol::VERSION, version: env!("CARGO_PKG_VERSION").to_string(), elevated: self.elevated, permissions: None })
    }

    fn list_windows(&mut self) -> Result<Payload, Failure> {
        let host = self.host_process_id;
        let mut windows: Vec<Window> = self.desktop.windows().into_iter().filter(|window| window.process_id != host).collect();
        windows.truncate(protocol::MAX_WINDOWS);
        Ok(Payload::Windows { windows })
    }

    /// 客户还没答应。只看有没有网页，看不清就说看不清。
    fn check_window(&mut self, target: &Target) -> Result<Payload, Failure> {
        let window = self.desktop.window(&target.window_id).ok_or(Failure::TargetGone)?;
        let session = self.desktop.session();
        rules::check_outside(target, session, &window, None, self.host_directory.as_deref())?;
        Ok(Payload::WindowCheck { web_page: self.has_page(&target.window_id) })
    }

    fn has_page(&mut self, id: &str) -> Option<bool> {
        let classes = self.desktop.child_classes(id)?;
        if classes.iter().any(|class| rules::is_embedded_page(class)) {
            return Some(true);
        }
        self.desktop.shows_page(id)
    }

    fn begin(&mut self, seq: u64, target: &Target, params: &BeginParams) -> Result<Payload, Failure> {
        if !self.gate.can_act() {
            return Err(Failure::BadRequest);
        }
        if self.elevated {
            return Err(Failure::BlockedElevated);
        }
        // 一个助手只管一个窗口。换软件要重新问客户，那时主进程会起一个新的。
        if self.begun.as_ref().is_some_and(|begun| begun != target) {
            return Err(Failure::BadRequest);
        }
        let window = self.desktop.window(&target.window_id).ok_or(Failure::TargetGone)?;
        let popup = self.read_popup(target)?;
        let session = self.desktop.session();
        rules::check_outside(target, session, &window, popup.as_ref(), self.host_directory.as_deref())?;
        // 看不了客户的鼠标键盘，就停不下来，那就不开始。
        if !self.desktop.watch() {
            return Err(Failure::Internal);
        }
        self.gate.set_watched();
        self.gate.begin(params.pause_on_input);
        self.gate.look_again();
        self.forget();
        self.begun = Some(target.clone());
        let Operator { desktop, gate, .. } = self;
        gate.act(seq, |_| {
            desktop.bring_to_front(&target.window_id);
            Ok(Payload::Ack)
        })
    }

    fn forget(&mut self) {
        self.tree = None;
        self.shot = None;
    }

    fn read_popup(&mut self, target: &Target) -> Result<Option<Window>, Failure> {
        let Some(id) = self.desktop.popup(&target.window_id) else { return Ok(None) };
        // 有一个小窗口、又读不出它是谁的：当成挡住了。
        self.desktop.window(&id).map(Some).ok_or(Failure::TargetCovered)
    }

    /// 找到要动的那个东西，重新读一遍它现在的样子。
    fn locate(&mut self, target: &Target, place: &Place) -> Result<Aimed<D::Node>, Failure> {
        match place {
            Place::Control(place) => {
                let tree = self.tree.as_ref().filter(|tree| tree.id == place.snapshot_id).ok_or(Failure::SnapshotStale)?;
                let index = place.reference.strip_prefix('e').and_then(|index| index.parse::<usize>().ok()).and_then(|index| index.checked_sub(1));
                let node = index.and_then(|index| tree.nodes.get(index)).ok_or(Failure::ControlGone)?.clone();
                let popup = tree.popup.clone();
                let element = self.desktop.refresh(&node);
                let shown = popup.as_deref().unwrap_or(&target.window_id);
                let point = match element.as_ref().and_then(|element| element.bounds) {
                    Some(bounds) => self.desktop.window(shown).and_then(|window| bounds.intersection(&window.bounds)).or(Some(bounds)).map(|visible| visible.center()),
                    None => None,
                };
                Ok(Aimed { reference: place.reference.clone(), element, point, named: true, popup, layout: None })
            }
            Place::Point(place) => {
                let shot = self.shot.as_ref().filter(|shot| shot.id == place.snapshot_id).ok_or(Failure::SnapshotStale)?;
                if place.x >= shot.width || place.y >= shot.height {
                    return Err(Failure::OutsideWindow);
                }
                let scale = |at: u32, length: i32, size: u32| (i64::from(at) * i64::from(length) / i64::from(size)) as i32;
                let (x, y) = (shot.area.x + scale(place.x, shot.area.width, shot.width), shot.area.y + scale(place.y, shot.area.height, shot.height));
                let layout = shot.layout.clone();
                Ok(Aimed { reference: "p1".into(), element: None, point: Some((x, y)), named: false, popup: layout.popup.clone(), layout: Some(layout) })
            }
        }
    }

    /// 动手之前的那一眼。外面几样没过的，里面一个字都不读，照“读不出来”报。
    fn observe(&mut self, target: &Target, at: Option<Place>) -> Result<Observation, Failure> {
        let aimed = at.as_ref().map(|at| self.locate(target, at)).transpose()?;
        let Look { seen, control, row, .. } = self.look(target, aimed.as_ref())?;
        // 核得过去才算看过。主进程先看一眼、去问客户，客户点了头再看一眼：两眼之间换了，这里就说。
        if let Some(place) = at.filter(|_| rules::check_target(target, &seen, Aim::Input { pointed: true }, self.host_directory.as_deref()).is_ok()) {
            if self.first.as_ref().is_some_and(|first| first.place == place) {
                self.check_first(&place, control.as_ref(), row.as_ref())?;
            } else {
                self.first = Some(First { place, node: control.map(|control| control.node), row });
            }
        }
        Ok(seen)
    }

    /// 那个位置上还是不是第一次看的那一个，那一行还是不是写着那些。列表滚动的时候，同一个控件会拿去装另一行，编号看不出来，要看字。
    fn check_first(&mut self, place: &Place, control: Option<&Element<D::Node>>, row: Option<&Row>) -> Result<(), Failure> {
        let Some(first) = self.first.as_ref().filter(|first| first.place == *place) else {
            // 照编号点的，列表里记着是哪一个。照图点的，没有先看过就说不出客户点头点的是哪一个。
            return if matches!(place, Place::Control(_)) { Ok(()) } else { Err(Failure::ControlChanged) };
        };
        let same = match (control, &first.node) {
            (None, None) => true,
            (Some(control), Some(node)) => self.desktop.same(&control.node, node),
            _ => false,
        };
        // 原来不在一行里、现在说在的，也不是客户看到的那个样子了。
        let kept = match (row, &first.row) {
            (None, None) => true,
            (Some(row), Some(told)) => row.keeps(told),
            _ => false,
        };
        if same && kept { Ok(()) } else { Err(Failure::ControlChanged) }
    }

    fn look(&mut self, target: &Target, aimed: Option<&Aimed<D::Node>>) -> Result<Look<D::Node>, Failure> {
        let window = self.desktop.window(&target.window_id).ok_or(Failure::TargetGone)?;
        let popup = self.read_popup(target)?;
        let session = self.desktop.session();
        let foreground = self.desktop.foreground(&target.window_id);
        let owner = aimed.and_then(|aimed| aimed.point).and_then(|(x, y)| self.desktop.owner_at(&target.window_id, x, y));
        let minimized = self.desktop.minimized(&target.window_id);
        let mut seen = Observation {
            window,
            popup,
            foreground,
            owner,
            session,
            minimized,
            password_visible: None,
            file_dialog: false,
            web_address: Some(String::new()),
            control: None,
            around: None,
            unnamed_between: false,
            around_unread: false,
            row: None,
            row_digest: None,
            focused: None,
            dialog_text: None,
            dialog_unread: false,
            control_in_dialog: false,
            focused_in_dialog: false,
            control_in_title_bar: false,
        };
        if rules::check_outside(target, session, &seen.window, seen.popup.as_ref(), self.host_directory.as_deref()).is_err() {
            return Ok(Look::from_outside(seen));
        }
        // 图拍完以后窗口挪过、改过大小，图里的那一点上现在是别的东西。
        if aimed.and_then(|aimed| aimed.layout.as_ref()).is_some_and(|layout| *layout != Layout::of(&seen)) {
            return Err(Failure::SnapshotStale);
        }
        let shown: Vec<String> = std::iter::once(&seen.window).chain(&seen.popup).map(|window| window.window_id.clone()).collect();
        let pages: Vec<Option<bool>> = shown.iter().map(|id| self.has_page(id)).collect();
        if pages.iter().all(|page| *page == Some(false)) {
            seen.web_address = None;
        } else {
            return Ok(Look::from_outside(seen));
        }
        seen.file_dialog = shown.iter().any(|id| self.desktop.child_classes(id).is_none_or(|classes| classes.iter().any(|class| rules::is_file_picker(class))));
        let passwords: Vec<Option<bool>> = shown.iter().map(|id| self.desktop.shows_password(id)).collect();
        seen.password_visible = if passwords.contains(&Some(true)) {
            Some(true)
        } else if passwords.contains(&None) {
            None
        } else {
            Some(false)
        };
        if seen.password_visible != Some(false) {
            return Ok(Look::from_outside(seen));
        }
        let control = match aimed {
            // 图里的位置上现在是什么，只有这个位置真的是它的窗口才读。
            Some(Aimed { named: false, point: Some((x, y)), .. }) if seen.owner.as_ref().is_some_and(|owner| owner.window_id == target.window_id) => self.desktop.element_at(*x, *y),
            Some(aimed) => aimed.element.clone(),
            None => None,
        };
        let focused = self.desktop.focused(target.process_id);
        let itself = self.window_itself(&seen.window);
        let row = control.as_ref().and_then(|control| self.read_row(control, itself.as_ref()));
        if let Some((shown, digest)) = row.as_ref().map(Row::tell) {
            seen.row = Some(shown);
            seen.row_digest = digest;
        }
        seen.control = aimed.and_then(|aimed| control.as_ref().map(|control| self.describe_shown(control, aimed.reference.clone(), itself.as_ref())));
        seen.control_in_title_bar = control.as_ref().is_some_and(|control| control.title_bar);
        seen.focused = focused.as_ref().map(|focused| self.describe_shown(focused, "f1".into(), itself.as_ref()));
        // 读弹窗里的字可能要一两秒。这之后控件都要再读一遍才能动。
        if let Some((text, unread)) = self.read_dialog(&seen) {
            seen.dialog_text = Some(text);
            seen.dialog_unread = unread;
            seen.control_in_dialog = row.is_none() && control.as_ref().is_some_and(|control| self.is_in_dialog(&seen, control));
            seen.focused_in_dialog = focused.as_ref().is_some_and(|focused| self.is_in_dialog(&seen, focused) && self.read_row(focused, itself.as_ref()).is_none());
        }
        if let Some(control) = &control {
            let around = self.look_around(control, itself.as_ref(), dialog_of(&seen));
            seen.around = around.found.as_ref().map(describe_around);
            seen.unnamed_between = around.unnamed;
            seen.around_unread = around.unread;
        }
        Ok(Look { seen, control, focused, itself, row })
    }

    /// 主窗口自己是哪一个，它的名字只是标题。系统的对话框当主窗口用的不算：它的标题就是在问什么，照它写着的判。
    fn window_itself(&mut self, window: &Window) -> Option<D::Node> {
        if window.window_class == DIALOG { None } else { self.desktop.root(&window.window_id).map(|root| root.node) }
    }

    /// 要报给主进程的样子。主窗口自己（`itself`）的名字就是标题，“付款单”说的是这个窗口，不是空白处有个付款的按钮，所以不报。
    fn describe_shown(&mut self, element: &Element<D::Node>, reference: String, itself: Option<&D::Node>) -> Control {
        let mut control = describe(element, reference, 0);
        if is_drawn(element.role) && itself.is_some_and(|itself| self.desktop.same(itself, &element.node)) {
            control.name.clear();
        }
        control
    }

    /// 要点的是按钮上的字、图时，办的是外面那个按钮的事。往外找到真的按钮为止，把说了算的那一个报给主进程：
    /// 两边照它判，客户看到的也是它的名字。有好几层就报最重的，一样重就报最里面的。
    /// 都说不出办什么事的也报，有真的按钮就报按钮：点之前要对得上还是这一个。
    ///
    /// 自己画的一整块、跟按钮差不多大的框框也算按钮，不过只在要点的本来就说不清是什么的时候才算，隔着别的东西的也不算：
    /// 整页都是画出来的软件，页面叫“付款单”，里面的输入框、列表照样要能点。隔了一层框框的，再往外也只认跟按钮差不多大的。
    ///
    /// 真的按钮没有名字的，说不出办什么事，接着往外找有名字的：带小箭头的按钮，箭头左边那一半就常常没有名字。
    fn look_around(&mut self, control: &Element<D::Node>, itself: Option<&D::Node>, dialog: Dialog) -> Around<D::Node> {
        let mut told = Around { found: None, unread: false, unnamed: false };
        if check_inside(control.role).is_err() {
            return told;
        }
        let inside = describe(control, String::new(), 0);
        let mut drawn = is_drawn(control.role) || matches!(control.role, Role::Text | Role::Image);
        let mut boxed = false;
        let mut unnamed = false;
        let weigh = |around: &Element<D::Node>| rules::weigh_around(&describe_around(around), Some(&inside), dialog);
        let mut at = self.desktop.parent(&control.node);
        for _ in 0..MAX_LAYERS {
            // 到头了，外面没有别的；对方不回话的不一样，外面是不是还有按钮不知道。
            told.unread = at.is_err();
            let Ok(Some(around)) = at else { break };
            // 主窗口外面就是桌面了。
            if itself.is_some_and(|itself| self.desktop.same(itself, &around.node)) {
                break;
            }
            let button = rules::is_button(around.role);
            boxed |= around.role == Role::Container;
            drawn = drawn && matches!(around.role, Role::Custom | Role::Image | Role::Text | Role::Container) && (!boxed || is_button_around(&around, control));
            if (button || drawn) && told.found.as_ref().is_none_or(|gravest| weigh(&around) > weigh(gravest) || (button && weigh(gravest) == 0)) {
                told.found = Some(around.clone());
                told.unnamed = unnamed;
            }
            unnamed |= button;
            if rules::is_named_button(around.role, &around.name) {
                break;
            }
            at = self.desktop.parent(&around.node);
        }
        told
    }

    /// 要点的那个在哪一行里，那一行写着什么。不在一行里的给 `None`，说不准在不在的算没读全。
    fn read_row(&mut self, control: &Element<D::Node>, itself: Option<&D::Node>) -> Option<Row> {
        let mut at = control.clone();
        for _ in 0..MAX_LAYERS {
            if itself.is_some_and(|itself| self.desktop.same(itself, &at.node)) {
                return None;
            }
            if is_row(at.role) {
                // 一格外面跟它差不多高的，就是装着这一格的那一行。有的软件一行也写成一格的样子，所以都往外看一眼。
                let around = if is_grid(at.role) { self.desktop.parent(&at.node) } else { Ok(None) };
                let sure = around.is_ok();
                let line = around.ok().flatten().filter(|around| is_line_around(around, &at));
                // 有的表格没有“行”这一层，一格一格直接放在表里：只读得到这一格，不能说成是一行。
                let alone = at.role == Role::Cell && line.is_none();
                let mut reading = Reading { shown: Vec::new(), all: Vec::new(), visited: 0, deadline: self.gate.now() + MAX_ROW_MS, stopped: false };
                self.read_cells(line.as_ref().unwrap_or(&at), 0, &mut reading);
                return Some(Row { shown: reading.shown.join("\n"), all: reading.all, whole: sure && !alone && !reading.stopped });
            }
            at = match self.desktop.parent(&at.node) {
                Ok(Some(around)) => around,
                Ok(None) => return None,
                Err(Unanswered) => return Some(Row::default()),
            };
        }
        // 找了这么多层还没有到头，说不准在不在一行里。
        Some(Row::default())
    }

    /// 给客户看的，里面有字就用里面的，没有才用它自己的：有的软件一格的名字写成“第 2 列”，真正的字在里面。拿来比的，看过的都算。
    fn read_cells(&mut self, element: &Element<D::Node>, depth: u32, reading: &mut Reading) {
        let value = element.value.as_deref().filter(|value| !value.trim().is_empty());
        let name = Some(element.name.as_str()).filter(|name| !name.trim().is_empty());
        let told = format!("{}\u{1f}{}", name.unwrap_or_default(), value.unwrap_or_default());
        // 按钮、勾选框、图标是给这一行用的，不是这一行写着什么，不给客户看。勾选框和图标上的字分得出是不是同一行，拿来比。
        if matches!(element.role, Role::CheckBox | Role::RadioButton | Role::Image) {
            if value.is_some() || name.is_some() {
                reading.all.push(told);
            }
            return;
        }
        if matches!(element.role, Role::Button | Role::SplitButton | Role::MenuItem | Role::Tab | Role::Header | Role::Slider | Role::ScrollBar | Role::Password) {
            return;
        }
        reading.stopped |= reading.visited == MAX_ROW_ELEMENTS;
        if reading.stopped {
            return;
        }
        reading.visited += 1;
        // 同一个数写在“借方”还是“贷方”那一格，差别就在空着的是哪一格。
        if value.is_some() || name.is_some() || is_grid(element.role) {
            reading.all.push(told);
        }
        let before = reading.shown.len();
        // 树上的一级，名字就是它写着的字；里面可能装着成千上万个下一级，不去数。
        let holds = matches!(element.role, Role::Container | Role::Custom | Role::Cell | Role::ListItem | Role::DataItem) || (element.role == Role::TreeItem && name.is_none());
        // 一格自己有值的，就是它写着的字，不用再往里问。一行自己的值靠不住，有的只写着第几行。
        if holds && (depth == 0 || value.is_none()) {
            match if self.gate.now() > reading.deadline { None } else { self.desktop.children(&element.node) } {
                // 再往里还有东西的不看了，也就没读全。
                Some(children) if depth == MAX_ROW_DEPTH => reading.stopped |= !children.is_empty(),
                Some(children) => {
                    // 一行下面还展开着几行的，那几行是别的行。
                    let has_cells = children.iter().any(|child| child.role == Role::Cell);
                    for child in children.iter().filter(|child| child.role != Role::TreeItem && !(has_cells && matches!(child.role, Role::ListItem | Role::DataItem))) {
                        self.read_cells(child, depth + 1, reading);
                    }
                }
                None => reading.stopped = true,
            }
        }
        if reading.shown.len() == before {
            reading.shown.extend(value.or(name).map(|text| text.trim().to_string()));
        }
    }

    /// 弹窗里写了什么，用来分清“确定”是确定什么。标题也算进去。话不一定写在一段字里：输入框、正文、列表、格子、链接、勾选框上的都读。
    ///
    /// 控件太多、有一块不回话、字太多发不完的，另说一声没读全。除了标题，一句弹窗自己的话都没读到的也一样：多半是画上去的，读不出来。
    fn read_dialog(&mut self, seen: &Observation) -> Option<(String, bool)> {
        let window = dialog_window(seen)?;
        let mut parts = vec![window.title.clone()];
        let mut waiting: Vec<Element<D::Node>> = self.desktop.root(&window.window_id).into_iter().collect();
        let mut unread = false;
        let mut said = false;
        let mut visited = 0;
        while let Some(element) = waiting.pop() {
            visited += 1;
            if visited > MAX_DIALOG_ELEMENTS {
                unread = true;
                break;
            }
            if visited > 1 && has_words(element.role) {
                unread |= element.unreadable;
                said |= says_something(&element, &window.title);
                for part in std::iter::once(&element.name).chain(&element.value) {
                    if !parts.contains(part) {
                        parts.push(part.clone());
                    }
                }
            }
            // 按钮上的字是它自己的名字，不是弹窗在问什么。
            if check_inside(element.role).is_ok() {
                match self.desktop.children(&element.node) {
                    Some(children) => waiting.extend(children.into_iter().rev()),
                    None => unread = true,
                }
            }
        }
        parts.retain(|part| !part.trim().is_empty());
        let text = parts.join(" ");
        Some((clip(&text, protocol::DIALOG_LENGTH), unread || !said || text.encode_utf16().count() > protocol::DIALOG_LENGTH))
    }

    /// 一层层往外，外面是这个弹窗的才算在里面。不能看位置：弹窗后面、主窗口上的按钮也在那一块。
    ///
    /// 中间隔着有名字的框框的不算：弹窗里也会摆着一张张卡片，卡片上的“取消”取消的是那一张。跟它自己同名的那一层还是它，画出来的按钮就这样包着。
    /// 主窗口自己是系统对话框的也不算：整个软件都在里面，不是在问一件事。
    fn is_in_dialog(&mut self, seen: &Observation, element: &Element<D::Node>) -> bool {
        let Some(root) = seen.popup.as_ref().and_then(|popup| self.desktop.root(&popup.window_id)) else { return false };
        let own = rules::compact(&element.name);
        let mut at = element.node.clone();
        for _ in 0..MAX_DIALOG_LAYERS {
            if self.desktop.same(&at, &root.node) {
                return true;
            }
            let Ok(Some(around)) = self.desktop.parent(&at) else { return false };
            let name = rules::compact(&around.name);
            if !name.is_empty() && name != own && !rules::is_button(around.role) && !self.desktop.same(&around.node, &root.node) {
                return false;
            }
            at = around.node;
        }
        false
    }

    /// 看一眼、核一遍，还要跟 AI 看的时候一样：前面没有多出来、少掉小窗口。
    fn verify(&mut self, target: &Target, aimed: Option<&Aimed<D::Node>>, aim: Aim, popup: Option<&Option<String>>) -> Result<Look<D::Node>, Failure> {
        let look = self.look(target, aimed)?;
        rules::check_target(target, &look.seen, aim, self.host_directory.as_deref())?;
        if popup.is_some_and(|popup| popup.as_deref() != look.seen.popup.as_ref().map(|popup| popup.window_id.as_str())) {
            return Err(Failure::SnapshotStale);
        }
        Ok(look)
    }

    fn next_snapshot(&mut self, kind: char) -> String {
        self.snapshots += 1;
        format!("{kind}{}", self.snapshots)
    }

    fn inspect_tree(&mut self, seq: u64, target: &Target, params: &TreeParams) -> Result<Payload, Failure> {
        let seen = self.verify(target, None, Aim::Look, None)?.seen;
        let popup = seen.popup.as_ref().map(|popup| popup.window_id.clone());
        let main = self.desktop.root(&target.window_id).ok_or(Failure::TargetGone)?;
        let itself = self.window_itself(&seen.window);
        // 前面有小窗口、主窗口又点不动的，只看小窗口。
        let mut roots = Vec::new();
        if let Some(id) = &popup {
            roots.push(self.desktop.root(id).ok_or(Failure::TargetCovered)?);
        }
        if roots.is_empty() || main.enabled {
            roots.push(main);
        }
        let (maximum, depth_limit) = (params.max_nodes.min(protocol::MAX_NODES), params.max_depth.min(protocol::MAX_DEPTH));
        let deadline = self.gate.now() + MAX_WALK_MS;
        let (mut nodes, mut shown, mut truncated, mut visited) = (Vec::new(), Vec::new(), false, 0);
        let mut waiting: Vec<(u32, u32, Element<D::Node>)> = roots.into_iter().rev().map(|root| (0, 0, root)).collect();
        while let Some((depth, real_depth, element)) = waiting.pop() {
            visited += 1;
            if visited % 16 == 0 {
                self.gate.check(seq)?;
            }
            if nodes.len() >= maximum || visited > MAX_VISITED || self.gate.now() > deadline {
                truncated = true;
                break;
            }
            // 看不见的不列，没名字的框框不列，主窗口自己也不列（它的名字就是标题），它们里面的照样往下找。
            let listed = element.bounds.is_some()
                && (element.role != Role::Container || !element.name.trim().is_empty() || element.value.is_some())
                && !(is_drawn(element.role) && itself.as_ref().is_some_and(|itself| self.desktop.same(itself, &element.node)));
            if listed {
                shown.push(describe(&element, format!("e{}", nodes.len() + 1), depth));
                nodes.push(element.node.clone());
            }
            if real_depth >= depth_limit {
                truncated = true;
                continue;
            }
            // 密码框里面不看。读不出来的不当成“里面没有”，说一声没看完。
            if element.role == Role::Password {
                continue;
            }
            match self.desktop.children(&element.node) {
                Some(children) => waiting.extend(children.into_iter().rev().map(|child| (depth + u32::from(listed), real_depth + 1, child))),
                None => truncated = true,
            }
        }
        // 读的工夫里可能换成了登录画面，再核一遍才交出去。
        self.verify(target, None, Aim::Look, Some(&popup))?;
        self.gate.check(seq)?;
        let id = self.next_snapshot('s');
        self.tree = Some(Tree { id: id.clone(), popup, nodes });
        Ok(Payload::Tree { snapshot_id: id, nodes: shown, truncated })
    }

    fn capture(&mut self, seq: u64, target: &Target, params: &CaptureParams) -> Result<Payload, Failure> {
        let seen = self.verify(target, None, Aim::Look, None)?.seen;
        let layout = Layout::of(&seen);
        let windows: Vec<Window> = std::iter::once(seen.window).chain(seen.popup).collect();
        self.gate.check(seq)?;
        let picture = self.desktop.capture(&windows, params.max_edge.clamp(1, protocol::IMAGE_EDGE)).ok_or(Failure::CaptureFailed)?;
        // 拍的工夫里窗口挪了，图上的位置跟屏幕对不上，不交出去。
        if Layout::of(&self.verify(target, None, Aim::Look, Some(&layout.popup))?.seen) != layout {
            return Err(Failure::SnapshotStale);
        }
        self.gate.check(seq)?;
        let sound = (1..=protocol::IMAGE_EDGE).contains(&picture.width) && (1..=protocol::IMAGE_EDGE).contains(&picture.height) && picture.area.width > 0 && picture.area.height > 0;
        if !sound || picture.bytes.is_empty() || base64::encoded_length(picture.bytes.len()) > protocol::IMAGE_BASE64 {
            return Err(Failure::CaptureFailed);
        }
        let id = self.next_snapshot('p');
        self.shot = Some(Shot { id: id.clone(), layout, area: picture.area, width: picture.width, height: picture.height });
        Ok(Payload::Image { snapshot_id: id, mime_type: picture.mime_type, width: picture.width, height: picture.height, data: base64::encode(&picture.bytes) })
    }

    /// 动鼠标键盘。看完最后一眼就动手，中间没有别的事。
    fn send(&mut self, seq: u64, target: &Target, last: &Last<D::Node>, events: &[Event]) -> Result<(), Failure> {
        let Operator { desktop, gate, .. } = self;
        gate.send(seq, events, || last_look(desktop, target, last))
    }

    /// 核完了，弹窗里的字也读完了，再读一遍那个位置上现在是什么。跟核的不一样就不动，一样就给回要点哪。
    ///
    /// 往外一层层看、把那一行再读一遍，每一步都要等对方软件回话，慢的要好几秒，那个位置上又可能换了别的。
    /// 所以越要紧的越放在后面：先读那一行、认是哪一个，再看外面的按钮，最后读一次落点，比种类和名字。
    /// 外面的按钮比完以后只剩读落点这一次；读完落点到按下去，不许再有问对方软件的事。
    fn check_landing(&mut self, held: &Held<D::Node>, purpose: Purpose<'_>) -> Result<(i32, i32), Failure> {
        let (x, y) = held.aimed.point.ok_or(Failure::OutsideWindow)?;
        let landed = self.desktop.element_at(x, y);
        let now = self.check_landed(held, landed.as_ref(), purpose)?;
        let row = now.as_ref().and_then(|now| self.read_row(now, held.itself));
        self.check_first(held.place, now.as_ref(), row.as_ref())?;
        let around = match purpose {
            Purpose::Press { around: expected, around_unread, dialog, .. } => {
                let Around { found, unread, .. } = now.as_ref().map_or(Around { found: None, unread: false, unnamed: false }, |now| self.look_around(now, held.itself, dialog));
                // 核的时候往外看全了、现在又看不全的，外面可能换了按钮。
                if unread && !around_unread {
                    return Err(Failure::ControlChanged);
                }
                check_around(expected, found.as_ref().map(describe_around).as_ref())?;
                expected.zip(found)
            }
            Purpose::Write => None,
        };
        // 落在要点的那个里面的字上时，它自己也再读一遍。
        if held.aimed.named
            && let Some(now) = &now
        {
            check_same(&self.desktop.refresh(&now.node).ok_or(Failure::ControlGone)?, now)?;
        }
        // 认是不是同一个也要问对方，所以先认，认完再读一遍。
        let kept = match (self.desktop.element_at(x, y), &landed) {
            (None, None) => true,
            (Some(again), Some(landed)) => self.desktop.same(&again.node, &landed.node),
            _ => false,
        };
        // 看到外面那个按钮以后，可能还往外看了几层，又认了一遍，所以它也再读一遍。
        if let Some((expected, around)) = around {
            check_around(Some(expected), self.desktop.refresh(&around.node).as_ref().map(describe_around).as_ref())?;
        }
        let still = match (self.desktop.element_at(x, y), &landed) {
            (None, None) => true,
            (Some(last), Some(landed)) => is_alike(&last, landed) && (last.enabled || !landed.enabled),
            _ => false,
        };
        if kept && still { Ok((x, y)) } else { Err(Failure::ControlChanged) }
    }

    /// 落点上的是不是要点的那个，或者它里面不碍事的字、图。给回要点的那个现在的样子；照图点、本来就读不出来的给 `None`。
    fn check_landed(&mut self, held: &Held<D::Node>, landed: Option<&Element<D::Node>>, purpose: Purpose<'_>) -> Result<Option<Element<D::Node>>, Failure> {
        let named = held.aimed.named;
        // 照图点、那个位置上什么都读不出来的：客户点过头，现在也还得读不出来。
        let Some(control) = held.control else {
            return match (named, landed) {
                (true, _) => Err(Failure::ControlGone),
                (false, None) => Ok(None),
                (false, Some(_)) => Err(Failure::ControlChanged),
            };
        };
        let Some(landed) = landed else { return Err(if named { Failure::TargetCovered } else { Failure::ControlChanged }) };
        if !named || self.desktop.same(&landed.node, &control.node) {
            return check_same(landed, control).map(|()| Some(landed.clone()));
        }
        // 同一个窗口里也会互相盖着：往外找不到目标的，那个位置上就是别的控件，点下去就点到别的上面了。
        let layers = self.layers_up_to(landed.clone(), control).ok_or(Failure::TargetCovered)?;
        for (depth, layer) in layers.iter().enumerate() {
            check_layer(layer, control, depth == 0, purpose)?;
        }
        let now = self.desktop.refresh(&control.node).ok_or(Failure::ControlGone)?;
        check_same(&now, control).map(|()| Some(now))
    }

    /// 从落点往外，到目标为止的每一层，目标自己不在里面。中间有一层读不出来、层数太多，都给 `None`。
    fn layers_up_to(&mut self, landed: Element<D::Node>, target: &Element<D::Node>) -> Option<Vec<Element<D::Node>>> {
        let mut layers = vec![landed];
        while layers.len() <= MAX_LAYERS {
            let around = self.desktop.parent(&layers.last()?.node).ok()??;
            if self.desktop.same(&around.node, &target.node) {
                return Some(layers);
            }
            layers.push(around);
        }
        None
    }

    fn click(&mut self, seq: u64, target: &Target, params: &ClickParams) -> Result<Payload, Failure> {
        if !matches!(params.count, 1 | 2) {
            return Err(Failure::BadRequest);
        }
        let aimed = self.locate(target, &params.at)?;
        let Look { seen, control, itself, .. } = self.verify(target, Some(&aimed), Aim::Input { pointed: true }, Some(&aimed.popup))?;
        check_expected(params.expect.as_ref(), seen.control.as_ref())?;
        check_around(params.around.as_ref(), seen.around.as_ref())?;
        check_enabled(seen.control.as_ref())?;
        let act = Act::Click { control: seen.control.as_ref(), around: seen.around.as_ref(), around_unread: seen.around_unread, count: params.count, dialog: dialog_of(&seen) };
        rules::check_confirmation(rules::classify(&act), params.confirmed)?;
        let layout = Layout::of(&seen);
        let held = Held { place: &params.at, aimed: &aimed, control: control.as_ref(), itself: itself.as_ref(), layout: &layout };
        // 读弹窗里的字花掉的那一会儿，外面的按钮也可能换了，所以连它一起再看一遍。
        let point = self.check_landing(&held, Purpose::Press { confirmed: params.confirmed, around: params.around.as_ref(), around_unread: seen.around_unread, dialog: dialog_of(&seen) })?;
        self.gate.spend(seq)?;
        self.press_at(seq, target, &layout, point, params.count)?;
        self.forget();
        Ok(Payload::Ack)
    }

    fn press_at(&mut self, seq: u64, target: &Target, layout: &Layout, point: (i32, i32), count: u8) -> Result<(), Failure> {
        let mut events = vec![Event::Move { x: point.0, y: point.1 }];
        for _ in 0..count {
            events.extend([Event::Button { down: true }, Event::Button { down: false }]);
        }
        self.send(seq, target, &Last { layout, point: Some(point), cursor: Cursor::Anywhere }, &events)
    }

    fn hotkey(&mut self, seq: u64, target: &Target, params: &HotkeyParams) -> Result<Payload, Failure> {
        let (Some(effect), Some(keys)) = (rules::key_effect(&params.keys), read_keys(&params.keys)) else { return Err(Failure::BlockedKey) };
        // 按键没有位置，照着最近看过的那一次来；一次都没看过不按。
        let popup = match (&self.tree, &self.shot) {
            (Some(tree), _) => tree.popup.clone(),
            (None, Some(shot)) => shot.layout.popup.clone(),
            (None, None) => return Err(Failure::SnapshotStale),
        };
        let Look { seen, focused, .. } = self.verify(target, None, Aim::Input { pointed: false }, Some(&popup))?;
        check_expected(params.expect.as_ref(), seen.focused.as_ref())?;
        rules::check_confirmation(
            rules::classify(&Act::Key { effect, focused: seen.focused.as_ref(), dialog: Dialog { inside: seen.focused_in_dialog, title_bar: false, ..dialog_of(&seen) } }),
            params.confirmed,
        )?;
        self.gate.spend(seq)?;
        // 上面核的是哪个控件，按下去之前光标就还得在哪个上面。
        self.send(seq, target, &Last { layout: &Layout::of(&seen), point: None, cursor: Cursor::Still(focused.as_ref()) }, &press(&keys))?;
        self.forget();
        Ok(Payload::Ack)
    }

    fn scroll(&mut self, seq: u64, target: &Target, params: &ScrollParams) -> Result<Payload, Failure> {
        if !(1..=10).contains(&params.amount) {
            return Err(Failure::BadRequest);
        }
        let aimed = params.at.as_ref().map(|at| self.locate(target, at)).transpose()?;
        let popup = match &aimed {
            Some(aimed) => aimed.popup.clone(),
            None => self.desktop.popup(&target.window_id),
        };
        let Look { seen, focused, .. } = self.verify(target, aimed.as_ref(), Aim::Input { pointed: aimed.is_some() }, Some(&popup))?;
        let point = match &aimed {
            Some(aimed) => aimed.point.ok_or(Failure::OutsideWindow)?,
            None => seen.popup.as_ref().unwrap_or(&seen.window).bounds.center(),
        };
        // 核完以后再看这一下会转到谁身上。客户设成跟着光标走的，有的软件不照做，所以两个都看。读不出来的不转。
        let mut turned = vec![self.desktop.element_at(point.0, point.1)];
        if !self.desktop.wheel_follows_pointer() {
            turned.push(focused);
        }
        if turned.into_iter().any(|turned| turned.is_none_or(|turned| self.changes_by_wheel(turned))) {
            return Err(Failure::TargetCovered);
        }
        let amount = 120 * i32::from(params.amount);
        let (amount, sideways) = match params.direction {
            Direction::Up => (amount, false),
            Direction::Down => (-amount, false),
            Direction::Right => (amount, true),
            Direction::Left => (-amount, true),
        };
        self.gate.spend(seq)?;
        self.send(seq, target, &Last { layout: &Layout::of(&seen), point: Some(point), cursor: Cursor::Anywhere }, &[Event::Move { x: point.0, y: point.1 }, Event::Wheel { amount, sideways }])?;
        self.forget();
        Ok(Payload::Ack)
    }

    /// 滚轮在它身上转，会直接把里面的值换掉：下拉框、数字框、滑块，和它们里面的字、小按钮。
    /// 单行输入框也算：有的数字框，两个小箭头跟它并排放着，从它身上看不出来。
    /// 已经放下来的那一列不算，在那里转只是往下翻。往外看时对方不回话的，说不准是不是，不转。
    fn changes_by_wheel(&mut self, element: Element<D::Node>) -> bool {
        let mut at = Some(element);
        for _ in 0..MAX_AROUND {
            match at {
                Some(Element { role: Role::ComboBox | Role::Spinner | Role::Slider | Role::Edit, .. }) => return true,
                Some(Element { role: Role::Text | Role::Image | Role::Button | Role::Custom, node, .. }) => match self.desktop.parent(&node) {
                    Ok(around) => at = around,
                    Err(Unanswered) => return true,
                },
                _ => return false,
            }
        }
        false
    }

    fn type_text(&mut self, seq: u64, target: &Target, params: &TypeParams) -> Result<Payload, Failure> {
        let text = params.text.as_str();
        if text.encode_utf16().count() > protocol::TYPED_LENGTH || text.chars().any(|character| character.is_control() && character != '\n') {
            return Err(Failure::BadRequest);
        }
        let aimed = self.locate(target, &params.at)?;
        let Look { seen, control: element, itself, .. } = self.verify(target, Some(&aimed), Aim::Input { pointed: true }, Some(&aimed.popup))?;
        let layout = Layout::of(&seen);
        check_expected(Some(&params.expect), seen.control.as_ref())?;
        check_enabled(seen.control.as_ref())?;
        let (Some(control), Some(element)) = (seen.control, element) else { return Err(Failure::ControlGone) };
        let lines = text.contains('\n');
        if lines && control.role != Role::Document {
            return Err(Failure::LineBreak);
        }
        rules::check_confirmation(rules::classify(&Act::Type { control: Some(&control), text, replace: params.replace }), params.confirmed)?;
        let held = Held { place: &params.at, aimed: &aimed, control: Some(&element), itself: itself.as_ref(), layout: &layout };
        let point = self.check_landing(&held, Purpose::Write)?;
        self.gate.spend(seq)?;
        // 往下每一下都可能已经写进去一点，手里那份画面先作废。
        self.forget();
        if control.role == Role::Document {
            // 正文走系统的写入接口，换行不经过键盘。写不进去的，带换行的退回，一个字都没写；不带的照样打字。
            let Operator { desktop, gate, .. } = self;
            let written = gate.act(seq, |still| {
                last_look(desktop, target, &Last { layout: &layout, point: Some(point), cursor: Cursor::Anywhere })?;
                // 看最后一眼的工夫里也可能叫停。
                still()?;
                match desktop.insert_lines(&element.node, text, params.replace, &|| still().is_ok()) {
                    Inserted::Stopped => Err(still().err().unwrap_or(Failure::Aborted)),
                    written => Ok(written),
                }
            })?;
            match written {
                Inserted::Done => return Ok(Payload::Ack),
                Inserted::Unsupported if lines => return Err(Failure::LineBreak),
                Inserted::Unsupported => {}
                Inserted::Unanswered | Inserted::Stopped => return Err(Failure::InputRejected),
            }
        }
        // 上面已经挡过一遍。换行真到了键盘上就是敲回车，所以在这里再挡一遍。
        if lines {
            return Err(Failure::LineBreak);
        }
        let holder = self.take_focus(seq, target, &held, &element, point)?;
        let spot = if is_grid(control.role) {
            let stage = stage_of(&mut self.desktop, &holder, &element).ok_or(Failure::InputRejected)?;
            Some(Spot { cell: &element, at: RefCell::new((stage, holder.node.clone())) })
        } else {
            None
        };
        let last = Last { layout: &layout, point: None, cursor: spot.as_ref().map_or(Cursor::Within(&holder.node), Cursor::InCell) };
        for keys in caret_keys(control.role, holder.role, text.is_empty(), params.replace) {
            self.send(seq, target, &last, &press(keys))?;
        }
        for chunk in chunks(text) {
            let events: Vec<Event> = chunk.iter().flat_map(|unit| [Event::Unit { unit: *unit, down: true }, Event::Unit { unit: *unit, down: false }]).collect();
            self.send(seq, target, &last, &events)?;
            (self.pause)(BETWEEN_CHUNKS);
        }
        // 最后那一段打到一半也可能跳走，再看一眼。
        if spot.is_some_and(|spot| !still_in_cell(&mut self.desktop, target, &spot)) { Err(Failure::InputRejected) } else { Ok(Payload::Ack) }
    }

    /// 把光标放进去，给回真正拿着光标的那个控件。放不进去就不打：打到哪里去了都不知道。
    fn take_focus(&mut self, seq: u64, target: &Target, held: &Held<D::Node>, element: &Element<D::Node>, point: (i32, i32)) -> Result<Element<D::Node>, Failure> {
        let layout = held.layout;
        // 格子没有“放进光标”这回事，要点一下选中它。
        let grid = is_grid(element.role);
        if !grid {
            let Operator { desktop, gate, .. } = self;
            gate.act(seq, |still| {
                last_look(desktop, target, &Last { layout, point: Some(point), cursor: Cursor::Anywhere })?;
                still()?;
                Ok(desktop.focus(&element.node))
            })?;
            if let Some(holder) = self.wait_for_focus(target, element, false) {
                return Ok(holder);
            }
            // 等光标的工夫里，那个位置上可能冒出来别的东西。窗口挪没挪，最后一眼里会比。
            self.check_landing(held, Purpose::Write)?;
        }
        self.press_at(seq, target, layout, point, 1)?;
        self.wait_for_focus(target, element, grid).ok_or(Failure::InputRejected)
    }

    fn wait_for_focus(&mut self, target: &Target, element: &Element<D::Node>, grid: bool) -> Option<Element<D::Node>> {
        for _ in 0..FOCUS_WAITS {
            if let Some(focused) = self.desktop.focused(target.process_id)
                && focused.role != Role::Password
                // 有的表格光标留在整张表上，不在格子上。
                && (self.desktop.within(&focused.node, &element.node) || (grid && self.desktop.within(&element.node, &focused.node)))
            {
                return Some(focused);
            }
            (self.pause)(FOCUS_WAIT);
        }
        None
    }
}

fn check_same<Node>(now: &Element<Node>, checked: &Element<Node>) -> Result<(), Failure> {
    if !is_alike(now, checked) {
        return Err(Failure::ControlChanged);
    }
    if now.enabled { Ok(()) } else { Err(Failure::ControlDisabled) }
}

fn is_grid(role: Role) -> bool {
    matches!(role, Role::Cell | Role::DataItem)
}

/// 打字之前光标要放到哪、要不要先选中原来的。
fn caret_keys(role: Role, holder: Role, empty: bool, replace: bool) -> Vec<&'static [Key]> {
    let writing = matches!(holder, Role::Edit | Role::Document);
    let mut keys: Vec<&'static [Key]> = match (role, replace) {
        // 格子里直接打字就是换掉原来的；接着填要先按 F2，光标会停在最后。
        (Role::Cell | Role::DataItem, true) => vec![],
        (Role::Cell | Role::DataItem, false) => vec![&[Key::F2]],
        (Role::Document, true) => vec![&[Key::Ctrl, Key::A]],
        (Role::Document, false) => vec![&[Key::Ctrl, Key::End]],
        // 有的老输入框不认 Ctrl+A，这两下哪都认。
        (_, true) if writing => vec![&[Key::Home], &[Key::Shift, Key::End]],
        (_, false) if writing => vec![&[Key::End]],
        // 光标不在输入框里：Home、End 在下拉框、数字框里是换一项，不能按。
        (_, true) => vec![&[Key::Ctrl, Key::A]],
        (_, false) => vec![],
    };
    if empty && replace {
        keys.push(&[Key::Delete]);
    }
    keys
}

/// 一个字不拆成两半：表情这类要两个单位的放在同一段里。
fn chunks(text: &str) -> Vec<Vec<u16>> {
    let mut found: Vec<Vec<u16>> = Vec::new();
    for character in text.chars() {
        let mut buffer = [0; 2];
        let units = character.encode_utf16(&mut buffer);
        match found.last_mut() {
            Some(last) if last.len() + units.len() <= UNITS_AT_ONCE => last.extend_from_slice(units),
            _ => found.push(units.to_vec()),
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn never_splits_one_character_over_two_calls() {
        let text = format!("{}😀b", "a".repeat(15));
        let found = chunks(&text);
        assert_eq!(found.iter().map(Vec::len).collect::<Vec<_>>(), [15, 3]);
        assert_eq!(String::from_utf16(&found.concat()).unwrap(), text);
        assert!(chunks("").is_empty());
    }

    #[test]
    fn does_not_press_home_or_end_where_that_picks_something_else() {
        for role in [Role::ComboBox, Role::Spinner] {
            for replace in [true, false] {
                assert!(caret_keys(role, role, false, replace).iter().all(|keys| !keys.contains(&Key::Home) && !keys.contains(&Key::End)), "{role:?}");
            }
        }
        // None of them is Enter.
        for role in [Role::Edit, Role::Document, Role::ComboBox, Role::Cell, Role::Spinner] {
            assert!(caret_keys(role, Role::Edit, true, true).iter().all(|keys| !keys.contains(&Key::Enter)));
        }
    }
}
