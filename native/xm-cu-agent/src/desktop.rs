//! 助手要用到的系统能力，收成两个接口。真的那一份在 `src/win/`，只编译进可执行文件；用例接 `fake.rs`。

use serde::Deserialize;

use crate::keys::Key;
use crate::protocol::{Owner, Rect, Role, Session, Window};

/// 装东西的那些里，看得出里面装的是什么的两种。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Holder {
    #[default]
    Unknown,
    /// 分组框：里面的还是外面这个窗口的，只是归在一起。
    Section,
    /// 列表、表格、树：里面的都是数据。
    List,
}

/// 读出来的一个控件。`node` 是桌面那一边认它用的，拿它可以再读一遍同一个控件。
#[derive(Debug, Clone)]
pub struct Element<Node> {
    pub node: Node,
    pub role: Role,
    pub name: String,
    /// 密码框一律不读，给 `None`。
    pub value: Option<String>,
    /// 装字的框，里面写着什么却问不出来，见 `roles::is_unreadable`。
    pub unreadable: bool,
    /// 见 `roles::holder_of`。
    pub holder: Holder,
    /// 窗口标题栏上系统自己的那个关闭按钮，见 `roles::is_system_close`。
    pub title_bar: bool,
    pub enabled: bool,
    pub focused: bool,
    /// 看不见的给 `None`。
    pub bounds: Option<Rect>,
}

/// 问了，对方没有回话，或者回的读不出来。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Unanswered;

/// 一次写进好几行字，成没成。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Inserted {
    Done,
    /// 没有一次写进去的办法。一个字都没写。
    Unsupported,
    /// 对方没有回话，写没写进去说不准。
    Unanswered,
    /// 选中以后、写之前说不能做了。一个字都没写。
    Stopped,
}

pub struct Picture {
    /// 图里拍的是屏幕上哪一块。
    pub area: Rect,
    pub width: u32,
    pub height: u32,
    pub mime_type: &'static str,
    pub bytes: Vec<u8>,
}

/// 看。读不出来的给 `None`，不猜；怎么算由 `session.rs` 决定，那里一律当成有问题。
///
/// 除了最后三个，都不改变客户电脑上的任何东西；最后三个只在闸门放行以后叫（见 `gate.rs`）。
pub trait Desktop {
    type Node: Clone;

    /// 屏幕上能看见的主窗口。不许读窗口里面的东西：这时客户还没答应。
    fn windows(&mut self) -> Vec<Window>;
    fn window(&mut self, id: &str) -> Option<Window>;
    /// 只问它现在在哪，比上面那个快得多。跟 `Window` 里写的是同一个量法。
    fn bounds(&mut self, id: &str) -> Option<Rect>;
    /// 主窗口弹出来、挡在前面的那个小窗口。菜单、提示这类不算另一个窗口。
    fn popup(&mut self, id: &str) -> Option<String>;
    /// 最前面的是谁。`id` 弹出来的小窗口也算 `id` 的，进程号写它自己的。
    fn foreground(&mut self, id: &str) -> Option<Owner>;
    /// 这个位置上面是谁。进程号写正下面那一小块自己的：窗口里可以嵌着别的程序的一块，那一块没有核过。
    fn owner_at(&mut self, id: &str, x: i32, y: i32) -> Option<Owner>;
    /// 滚轮转的是鼠标下面的。客户在系统设置里关掉过的，转的是光标所在的。
    fn wheel_follows_pointer(&mut self) -> bool;
    fn session(&mut self) -> Session;
    fn minimized(&mut self, id: &str) -> bool;
    /// 窗口里面每一块的种类。多到没数完的给 `None`：不知道剩下的里面有什么。
    fn child_classes(&mut self, id: &str) -> Option<Vec<String>>;
    /// 窗口里有没有网页，按控件自己说的认。
    fn shows_page(&mut self, id: &str) -> Option<bool>;
    fn shows_password(&mut self, id: &str) -> Option<bool>;

    fn root(&mut self, id: &str) -> Option<Element<Self::Node>>;
    fn children(&mut self, node: &Self::Node) -> Option<Vec<Element<Self::Node>>>;
    /// 装着它的那一个。到头了给 `Ok(None)`，对方没有回话、读不出来是 `Err`：外面有没有东西就不知道了。
    fn parent(&mut self, node: &Self::Node) -> Result<Option<Element<Self::Node>>, Unanswered>;
    /// 重新读一遍。没了给 `None`。
    fn refresh(&mut self, node: &Self::Node) -> Option<Element<Self::Node>>;
    fn element_at(&mut self, x: i32, y: i32) -> Option<Element<Self::Node>>;
    /// 光标停在哪个控件上。停在别的软件里的不算，给 `None`。
    fn focused(&mut self, process_id: u32) -> Option<Element<Self::Node>>;
    fn same(&mut self, left: &Self::Node, right: &Self::Node) -> bool;
    /// `inner` 是不是 `outer` 自己，或者在它里面。
    fn within(&mut self, inner: &Self::Node, outer: &Self::Node) -> bool;

    /// 星芒自己装在哪个文件夹。
    fn host_directory(&mut self, process_id: u32) -> Option<String>;
    /// 开始看着客户的鼠标键盘。看不了就不许开始操作。
    fn watch(&mut self) -> bool;

    /// 只画这几个窗口自己的内容，不截屏幕；别的窗口盖在上面也拍不进来。
    fn capture(&mut self, windows: &[Window], maximum_edge: u32) -> Option<Picture>;

    fn bring_to_front(&mut self, id: &str);
    fn focus(&mut self, node: &Self::Node) -> bool;
    /// 用系统的写入接口把带换行的字一次写进正文框，不经过键盘。
    /// 要先选中、再写，每一步都要等对方回话，所以写之前再问一次 `still`：说不行就到此为止。
    fn insert_lines(&mut self, node: &Self::Node, text: &str, replace: bool, still: &dyn Fn() -> bool) -> Inserted;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Event {
    Move {
        x: i32,
        y: i32,
    },
    /// 主键。左右手换过的由真的那一份换过来。
    Button {
        down: bool,
    },
    /// 一格是 120。向上、向右是正的。
    Wheel {
        amount: i32,
        sideways: bool,
    },
    Key {
        key: Key,
        down: bool,
    },
    /// 直接给一个字符，不经过输入法和键盘布局。
    Unit {
        unit: u16,
        down: bool,
    },
}

impl Event {
    /// 会办成事的那一半。松开、挪动不算。
    pub fn is_press(&self) -> bool {
        matches!(self, Event::Button { down: true } | Event::Key { down: true, .. } | Event::Unit { down: true, .. } | Event::Wheel { .. })
    }
}

/// 动。整个程序只有这一个地方能让鼠标键盘动起来。
pub trait Hands: Send {
    /// 一次系统调用全部送进去。给回收下了几个，少了就是没送完。
    ///
    /// 别的程序的动作可能插在这一串中间：系统只在没有人挂着钩子时保证不会，而我们自己就挂着。
    /// 所以真的那一份送出去以后，每一下“按下”都要在自己的钩子里再认一次（`watch::lets_through`）。
    fn send(&mut self, events: &[Event]) -> usize;
    /// 客户手上按着 Ctrl、Shift、Alt、Win，这时候点、打字都会变成别的意思。
    fn modifier_held(&mut self) -> bool;
}
