//! 控件归成哪一种。系统报的种类很粗，归错了后面全错，所以拿不准的往“什么都点不了、写不了”那边归。

use crate::desktop::Holder;
use crate::protocol::Role;
use crate::rules::is_named_close;

/// 系统读出来的那几样。数字是 UI Automation 的控件种类编号。
#[derive(Debug, Clone, Default)]
pub struct Facts {
    pub control_type: i32,
    pub password: bool,
    /// 说得出自己的内容能不能改。`None` 是没有内容这一说。
    pub read_only: Option<bool>,
    /// 系统自带的那种多行输入框，窗口自己的样式上写着能写好几行。
    pub native_lines: bool,
    /// 表格里的一格。
    pub grid_item: bool,
}

/// 系统自带的输入框和常见界面库照着它包出来的那几种，认窗口种类的写法。
pub fn is_native_edit(class_name: &str) -> bool {
    let class = class_name.to_ascii_lowercase();
    let bare = class.strip_prefix("windowsforms10.").unwrap_or(&class);
    let name = bare.split('.').next().unwrap_or_default();
    name == "edit" || name.starts_with("richedit") || matches!(name, "tmemo" | "tedit" | "trichedit")
}

pub fn role_of(facts: &Facts) -> Role {
    if facts.password {
        return Role::Password;
    }
    if facts.grid_item && !matches!(facts.control_type, 50_000 | 50_002 | 50_005 | 50_013) {
        return Role::Cell;
    }
    match facts.control_type {
        50_000 => Role::Button,
        50_002 => Role::CheckBox,
        50_003 => Role::ComboBox,
        50_004 => {
            if facts.read_only == Some(true) {
                Role::Container
            } else if facts.native_lines {
                Role::Document
            } else {
                Role::Edit
            }
        }
        50_005 => Role::Link,
        50_006 => Role::Image,
        50_007 => Role::ListItem,
        50_011 => Role::MenuItem,
        50_013 => Role::RadioButton,
        50_014 => Role::ScrollBar,
        50_015 => Role::Slider,
        50_016 => Role::Spinner,
        50_019 => Role::Tab,
        50_020 => Role::Text,
        50_024 => Role::TreeItem,
        50_029 => Role::DataItem,
        // 正文：只读的、不是系统自带那种的，里面到底有什么、能不能换行都读不准。
        50_030 => {
            if facts.read_only != Some(false) {
                Role::Container
            } else if facts.native_lines {
                Role::Document
            } else {
                Role::Edit
            }
        }
        50_031 => Role::SplitButton,
        50_034 | 50_035 => Role::Header,
        // 菜单、列表、窗格、分组、表格、标题栏、工具栏、窗口这些只是装东西的。
        50_008 | 50_009 | 50_010 | 50_012 | 50_017 | 50_018 | 50_021 | 50_022 | 50_023 | 50_026 | 50_028 | 50_032 | 50_033 | 50_036 | 50_037 | 50_038 | 50_039 | 50_040 => Role::Container,
        _ => Role::Custom,
    }
}

/// 输入框和正文是装字的，说不出自己的内容，就不知道里面写着什么。密码框不算，那是有意不读。
pub fn is_unreadable(control_type: i32, role: Role, value: Option<&str>) -> bool {
    matches!(control_type, 50_004 | 50_030) && role != Role::Password && value.is_none()
}

/// 装的是一组东西，还是一行行的数据。窗格（50_033）说明不了：整个窗口、一张卡片都这么报。
pub fn holder_of(control_type: i32) -> Holder {
    match control_type {
        50_026 => Holder::Section,
        50_008 | 50_023 | 50_028 | 50_036 => Holder::List,
        _ => Holder::Unknown,
    }
}

/// 系统的标题栏。
const TITLE_BAR: i32 = 50_037;

/// 是不是窗口右上角系统自己的那个关闭按钮，名字报的也是“关闭”。单子、卡片上自己画的“×”不算。
/// `around` 是装着它的那一个的种类，真的叫这个名字才去问；问不到的不算。
pub fn is_system_close(role: Role, name: &str, around: impl FnOnce() -> Option<i32>) -> bool {
    role == Role::Button && is_named_close(name) && around() == Some(TITLE_BAR)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn facts(control_type: i32, read_only: Option<bool>, native_lines: bool) -> Facts {
        Facts { control_type, read_only, native_lines, ..Facts::default() }
    }

    #[test]
    fn calls_a_box_a_document_only_when_it_surely_takes_lines() {
        assert_eq!(role_of(&facts(50_004, Some(false), false)), Role::Edit);
        assert_eq!(role_of(&facts(50_004, Some(false), true)), Role::Document);
        assert_eq!(role_of(&facts(50_030, Some(false), true)), Role::Document);
        // A chat box: Enter sends there.
        assert_eq!(role_of(&facts(50_030, Some(false), false)), Role::Edit);
        assert_eq!(role_of(&facts(50_030, Some(true), true)), Role::Container);
        assert_eq!(role_of(&facts(50_030, None, true)), Role::Container);
    }

    #[test]
    fn never_calls_a_password_box_anything_else() {
        for control_type in 50_000..50_045 {
            assert_eq!(role_of(&Facts { control_type, password: true, grid_item: true, native_lines: true, ..Facts::default() }), Role::Password);
        }
    }

    #[test]
    fn knows_a_cell_and_leaves_what_it_does_not_know_as_custom() {
        assert_eq!(role_of(&Facts { control_type: 50_029, grid_item: true, ..Facts::default() }), Role::Cell);
        assert_eq!(role_of(&Facts { control_type: 50_000, grid_item: true, ..Facts::default() }), Role::Button);
        assert_eq!(role_of(&facts(50_025, None, false)), Role::Custom);
        assert_eq!(role_of(&facts(1, None, false)), Role::Custom);
    }

    #[test]
    fn tells_when_a_box_does_not_say_what_is_written_in_it() {
        for (control_type, role) in [(50_004, Role::Edit), (50_004, Role::Container), (50_030, Role::Document), (50_030, Role::Container), (50_030, Role::Edit)] {
            assert!(is_unreadable(control_type, role, None), "{control_type} {role:?}");
            assert!(!is_unreadable(control_type, role, Some("")), "{control_type} {role:?}");
        }
        // A password is left unread on purpose, and the others have a name for what they say.
        assert!(!is_unreadable(50_004, Role::Password, None));
        for (control_type, role) in [(50_000, Role::Button), (50_020, Role::Text), (50_033, Role::Container), (50_007, Role::ListItem)] {
            assert!(!is_unreadable(control_type, role, None), "{control_type}");
        }
    }

    #[test]
    fn tells_a_group_box_and_a_list_from_a_pane() {
        assert_eq!(holder_of(50_026), Holder::Section);
        for list in [50_008, 50_023, 50_028, 50_036] {
            assert_eq!(holder_of(list), Holder::List, "{list}");
        }
        for other in [50_000, 50_007, 50_018, 50_020, 50_032, 50_033, 50_037, 0] {
            assert_eq!(holder_of(other), Holder::Unknown, "{other}");
        }
    }

    #[test]
    fn knows_the_close_button_of_the_system() {
        for close in ["关闭", "關閉", "Close", "关闭(&C)"] {
            assert!(is_system_close(Role::Button, close, || Some(50_037)), "{close}");
            // On anything else, or on nobody knows what, it is a button like any other.
            for parent in [Some(50_032), Some(50_021), Some(50_033), Some(50_000), None] {
                assert!(!is_system_close(Role::Button, close, || parent), "{close} {parent:?}");
            }
            for role in [Role::Text, Role::Custom, Role::Link, Role::MenuItem, Role::Container] {
                assert!(!is_system_close(role, close, || Some(50_037)), "{close} {role:?}");
            }
        }
        for other in ["最小化", "取消", "关闭订单", "×", "帮助", ""] {
            assert!(!is_system_close(Role::Button, other, || panic!("asked what {other} is in")), "{other}");
        }
    }

    #[test]
    fn knows_the_boxes_that_come_with_the_system() {
        for class in ["Edit", "RICHEDIT50W", "RichEdit20W", "WindowsForms10.EDIT.app.0.141b42a_r6_ad1", "WindowsForms10.RichEdit20W.app.0.1", "TMemo"] {
            assert!(is_native_edit(class), "{class}");
        }
        for class in ["", "Chrome_RenderWidgetHostHWND", "EXCEL7", "Editor", "Qt5QWindowIcon", "MyEdit"] {
            assert!(!is_native_edit(class), "{class}");
        }
    }
}
