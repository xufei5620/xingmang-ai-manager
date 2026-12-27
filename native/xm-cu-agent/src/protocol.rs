//! 跟主进程说的话，和 `electron/desktop-control/protocol.ts` 一一对应：标准输入输出，一行一条 JSON。
//! 多一个字段、少一个字段都不认：对面已经不是说好的那个版本了。

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const VERSION: u32 = 1;
pub const REQUEST_BYTES: usize = 64 * 1024;
pub const MAX_WINDOWS: usize = 200;
pub const MAX_NODES: usize = 800;
pub const MAX_DEPTH: u32 = 40;
pub const NAME_LENGTH: usize = 200;
pub const TITLE_LENGTH: usize = 300;
pub const PATH_LENGTH: usize = 1_024;
pub const DIALOG_LENGTH: usize = 1_000;
pub const DIALOG_LINES: usize = 400;
/// 一行里每一格写着的字，连在一起。客户点头之前要看得全。
pub const ROW_LENGTH: usize = 1_000;
pub const IMAGE_BASE64: usize = 4 * 1024 * 1024;
pub const IMAGE_EDGE: u32 = 1_600;
pub const TYPED_LENGTH: usize = 2_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Operation {
    Hello,
    ListWindows,
    CheckWindow,
    Begin,
    Observe,
    InspectTree,
    CaptureRegion,
    Click,
    TypeText,
    Hotkey,
    Scroll,
    Abort,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Target {
    pub window_id: String,
    pub process_id: u32,
    pub process_started_at: String,
    pub program: String,
    pub signer: Option<String>,
    pub digest: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub seq: u64,
    pub id: String,
    pub op: Operation,
    #[serde(default)]
    pub target: Option<Target>,
    pub params: Value,
    pub timeout_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize, Serialize)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl Rect {
    pub fn contains(&self, x: i32, y: i32) -> bool {
        x >= self.x && y >= self.y && x < self.x.saturating_add(self.width) && y < self.y.saturating_add(self.height)
    }

    pub fn intersection(&self, other: &Rect) -> Option<Rect> {
        let (x, y) = (self.x.max(other.x), self.y.max(other.y));
        let right = self.x.saturating_add(self.width).min(other.x.saturating_add(other.width));
        let bottom = self.y.saturating_add(self.height).min(other.y.saturating_add(other.height));
        (right > x && bottom > y).then(|| Rect { x, y, width: right - x, height: bottom - y })
    }

    pub fn union(&self, other: &Rect) -> Rect {
        let (x, y) = (self.x.min(other.x), self.y.min(other.y));
        let right = self.x.saturating_add(self.width).max(other.x.saturating_add(other.width));
        let bottom = self.y.saturating_add(self.height).max(other.y.saturating_add(other.height));
        Rect { x, y, width: right - x, height: bottom - y }
    }

    pub fn center(&self) -> (i32, i32) {
        (self.x + self.width / 2, self.y + self.height / 2)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(untagged)]
pub enum Place {
    Control(ControlPlace),
    Point(PointPlace),
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ControlPlace {
    pub snapshot_id: String,
    #[serde(rename = "ref")]
    pub reference: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PointPlace {
    pub snapshot_id: String,
    pub x: u32,
    pub y: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Role {
    Button,
    SplitButton,
    MenuItem,
    Link,
    CheckBox,
    RadioButton,
    ComboBox,
    Edit,
    Password,
    Document,
    ListItem,
    DataItem,
    Cell,
    Tab,
    TreeItem,
    Header,
    Spinner,
    Slider,
    ScrollBar,
    Text,
    Image,
    Container,
    Custom,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Expectation {
    pub role: Role,
    pub name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Confirmation {
    Submit,
    Delete,
    Unrecognized,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Direction {
    Up,
    Down,
    Left,
    Right,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HelloParams {
    pub protocol: u32,
    pub host_process_id: u32,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NoParams {}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BeginParams {
    pub pause_on_input: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ObserveParams {
    pub at: Option<Place>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TreeParams {
    pub max_nodes: usize,
    pub max_depth: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptureParams {
    pub max_edge: u32,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClickParams {
    pub at: Place,
    pub count: u8,
    pub expect: Option<Expectation>,
    /// 外面那个按钮，见 `Observation`。没有就是核的时候没有，那现在也得没有。
    pub around: Option<Expectation>,
    pub confirmed: Option<Confirmation>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TypeParams {
    pub at: Place,
    pub text: String,
    pub replace: bool,
    pub expect: Expectation,
    pub confirmed: Option<Confirmation>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HotkeyParams {
    pub keys: String,
    pub expect: Option<Expectation>,
    pub confirmed: Option<Confirmation>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ScrollParams {
    pub at: Option<Place>,
    pub direction: Direction,
    pub amount: u8,
}

/// 不肯做、做不成的原因，跟 `agentFailureCodes` 一样。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Failure {
    BadRequest,
    Busy,
    Aborted,
    TargetGone,
    TargetChanged,
    TargetNotForeground,
    TargetCovered,
    OutsideWindow,
    SnapshotStale,
    ControlGone,
    ControlChanged,
    ControlDisabled,
    NeedsConfirmation,
    LineBreak,
    BlockedApp,
    BlockedTitle,
    BlockedPayment,
    BlockedPassword,
    BlockedSession,
    BlockedElevated,
    BlockedKey,
    FileDialog,
    CustomerInput,
    LimitReached,
    PermissionMissing,
    CaptureFailed,
    InputRejected,
    Internal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Session {
    Unlocked,
    Locked,
    SecureDesktop,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Window {
    pub window_id: String,
    pub process_id: u32,
    pub process_started_at: String,
    pub executable_path: String,
    pub bundle_id: Option<String>,
    pub signer: Option<String>,
    pub signature_trusted: bool,
    pub digest: Option<String>,
    pub original_name: Option<String>,
    pub product_name: Option<String>,
    pub description: Option<String>,
    pub company_name: Option<String>,
    pub window_class: String,
    pub title: String,
    pub bounds: Rect,
    pub elevated: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct Control {
    #[serde(rename = "ref")]
    pub reference: String,
    pub depth: u32,
    pub role: Role,
    pub name: String,
    pub value: Option<String>,
    pub enabled: bool,
    pub focused: bool,
    pub bounds: Option<Rect>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Owner {
    pub window_id: String,
    pub process_id: u32,
}

/// 弹窗里的一行字写在哪里。拿来判的只有弹窗自己说的话，所以要分清。拿不准的写 `Said`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LineSource {
    Title,
    /// 写着的一段字、一个链接。
    Said,
    /// 输入框前面那几个字、输入框自己的名字。
    Field,
    /// 下拉框前面那几个字、下拉框自己写着怎么付款的名字。选的是什么没有读，别的都跟 `Field` 一样。
    Pick,
    /// 框框、认不出的控件上写着的。
    Shown,
    /// 勾选框、单选上写着的。
    Choice,
    /// 列表、表格的一行里的，输入框里填着的。
    Data,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct DialogLine {
    pub from: LineSource,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Observation {
    pub window: Window,
    pub popup: Option<Window>,
    pub foreground: Option<Owner>,
    pub owner: Option<Owner>,
    pub session: Session,
    pub password_visible: Option<bool>,
    pub file_dialog: bool,
    pub minimized: bool,
    pub web_address: Option<String>,
    pub control: Option<Control>,
    pub around: Option<Control>,
    /// 从要点的那个往外找到 `around`，中间隔着没有名字的按钮。
    pub unnamed_between: bool,
    /// 往外找按钮，找到一半对方软件不回话。
    pub around_unread: bool,
    pub row: Option<String>,
    /// 没有截短的整行的摘要，客户点头以后主进程照它核还是不是刚才那一行。
    pub row_digest: Option<String>,
    pub focused: Option<Control>,
    pub dialog: Option<Vec<DialogLine>>,
    /// 要点的那个就在弹窗里，不是弹窗后面主窗口上的，也不在弹窗里哪张单子的一行里、哪张有名字的卡片上。主窗口自己是系统对话框的也不算。说不准的给 `false`。
    pub control_in_dialog: bool,
    /// 光标停着的那个也一样。
    pub focused_in_dialog: bool,
    /// 要点的是窗口标题栏上系统自己的那个关闭按钮。单子、卡片上自己画的“×”不算。
    pub control_in_title_bar: bool,
    /// 弹窗里的字没读全：控件太多、有一块对方软件不回话、字太多。
    pub dialog_unread: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum Payload {
    Hello { protocol: u32, version: String, elevated: bool, permissions: Option<()> },
    Windows { windows: Vec<Window> },
    WindowCheck { web_page: Option<bool> },
    Observation(Box<Observation>),
    Tree { snapshot_id: String, nodes: Vec<Control>, truncated: bool },
    Image { snapshot_id: String, mime_type: &'static str, width: u32, height: u32, data: String },
    Ack,
}

pub fn encode_answer(seq: u64, id: &str, answer: &Result<Payload, Failure>) -> String {
    let line = match answer {
        Ok(payload) => serde_json::json!({ "seq": seq, "id": id, "ok": true, "payload": payload }),
        Err(code) => serde_json::json!({ "seq": seq, "id": id, "ok": false, "code": code }),
    };
    line.to_string()
}

pub fn encode_customer_input(escape: bool) -> String {
    serde_json::json!({ "event": "customer_input", "escape": escape }).to_string()
}

pub const BEAT: &str = r#"{"event":"beat"}"#;

fn is_id(value: &str) -> bool {
    (1..=64).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

/// 给 `None` 就是对面说的话不对，助手直接结束自己。
pub fn parse_request(line: &[u8]) -> Option<Request> {
    if line.len() > REQUEST_BYTES {
        return None;
    }
    let request: Request = serde_json::from_slice(line).ok()?;
    let targeted = !matches!(request.op, Operation::Hello | Operation::ListWindows | Operation::Abort);
    let sound = request.seq > 0 && is_id(&request.id) && request.target.is_some() == targeted && (1..=60_000).contains(&request.timeout_ms);
    sound.then_some(request)
}

/// 按 JavaScript 数长度的办法截：对面按那个数核，多一个就整条不认。
pub fn clip(value: &str, maximum: usize) -> String {
    let mut length = 0;
    value
        .chars()
        .filter(|character| *character != '\0')
        .take_while(|character| {
            length += character.len_utf16();
            length <= maximum
        })
        .collect()
}

/// 长的留头留尾：头给 AI 看，尾用来核“接着填”会不会拼成公式。
pub fn clip_middle(value: &str, maximum: usize) -> String {
    let whole = clip(value, usize::MAX);
    if whole.encode_utf16().count() <= maximum {
        return whole;
    }
    let tail = clip(&whole.chars().rev().collect::<String>(), maximum / 3).chars().rev().collect::<String>();
    format!("{}…{tail}", clip(&whole, maximum - maximum / 3 - 1))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(change: &str) -> Vec<u8> {
        format!(r#"{{"op":"observe","target":{{"windowId":"1","processId":2,"processStartedAt":"3","program":"d:\\a.exe","signer":null,"digest":null}},"params":{{"at":null}},"seq":1,"id":"cu-1","timeoutMs":3000{change}}}"#).into_bytes()
    }

    #[test]
    fn takes_a_request_only_when_every_field_is_right() {
        assert!(parse_request(&line("")).is_some());
        for bad in [
            line(r#","extra":1"#),
            br#"{"op":"observe","params":{"at":null},"seq":1,"id":"cu-1","timeoutMs":3000}"#.to_vec(),
            br#"{"op":"abort","target":null,"params":{},"seq":0,"id":"cu-1","timeoutMs":100}"#.to_vec(),
            br#"{"op":"abort","params":{},"seq":1,"id":"../x","timeoutMs":100}"#.to_vec(),
            br#"{"op":"run","params":{},"seq":1,"id":"a","timeoutMs":100}"#.to_vec(),
            b"oops".to_vec(),
            vec![b' '; REQUEST_BYTES + 1],
        ] {
            assert!(parse_request(&bad).is_none(), "{}", String::from_utf8_lossy(&bad[..bad.len().min(200)]));
        }
    }

    #[test]
    fn takes_a_place_as_a_control_or_a_point_and_never_both() {
        let place = |text: &str| serde_json::from_str::<Place>(text).ok();
        assert!(matches!(place(r#"{"snapshotId":"s1","ref":"e1"}"#), Some(Place::Control(_))));
        assert!(matches!(place(r#"{"snapshotId":"p1","x":1,"y":2}"#), Some(Place::Point(_))));
        for bad in [r#"{"snapshotId":"s1"}"#, r#"{"snapshotId":"s1","ref":"e1","x":1,"y":2}"#, r#"{"snapshotId":"s1","x":-1,"y":2}"#, r#"{"snapshotId":"s1","x":1.5,"y":2}"#] {
            assert!(place(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn cuts_text_the_way_the_other_side_counts_it() {
        assert_eq!(clip("abc", 2), "ab");
        // One character outside the basic plane counts as two over there.
        assert_eq!(clip("a😀b", 2), "a");
        assert_eq!(clip("a\0b", 5), "ab");
        assert_eq!(clip_middle("abc", 3), "abc");
        assert_eq!(clip_middle(&format!("头{}尾=", "中".repeat(300)), 200).encode_utf16().count(), 200);
        assert!(clip_middle(&format!("头{}尾=", "中".repeat(300)), 200).ends_with("尾="));
    }
}
