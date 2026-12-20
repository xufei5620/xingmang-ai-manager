use super::theme::{ButtonKind, Tone, ToolsTheme};
use super::*;
use xingmang_desktop_install::inventory::Installed;
use xingmang_desktop_install::official::Receipt;
use xingmang_desktop_install::preview::{Info, Overview, Route};

const MIB: f64 = 1024.0 * 1024.0;

pub(super) fn render(
    tool: Tool,
    plan: &Overview,
    info: Option<&Info>,
    local: Option<&Installed>,
    verified: Option<&Receipt>,
    theme: ToolsTheme,
    cx: &Context<Desk>,
) -> Div {
    let (summary, cli) = tool_spec(tool);
    let logo_size = 34.;
    let title_line = ToolsTheme::wrap_row(8.0)
        .child(theme.heading(tool.title()))
        .child(theme.badge(home::symbol(tool).2, Tone::Neutral));

    let header = row()
        .w_full()
        .min_w_0()
        .items_start()
        .gap(px(10.))
        .child(theme.tool_logo(tool, logo_size))
        .child(
            stack()
                .flex_1()
                .min_w_0()
                .gap(px(4.0))
                .child(title_line)
                .child(theme.detail_text(summary)),
        );

    theme
        .card()
        .child(header)
        .child(theme.divider())
        .child(local_section(tool, local, theme, cx))
        .child(routes_section(&plan.routes, theme))
        .child(official_section(
            plan.can_query,
            info,
            verified,
            cli,
            theme,
            cx,
        ))
}

fn tool_spec(tool: Tool) -> (&'static str, Option<Tool>) {
    match tool {
        Tool::ClaudeDesktop => (
            "使用单独的网关配置和开发者设置，更改只保存在预览区。",
            Some(Tool::Claude),
        ),
        Tool::CodexDesktop => ("与 Codex CLI 共用预览区的配置和备份。", Some(Tool::Codex)),
        Tool::AntigravityDesktop => (
            "与 Antigravity CLI 共用预览区的网关配置。",
            Some(Tool::AntigravityCli),
        ),
        _ => ("只修改预览区的配置。", None),
    }
}

fn local_tone(local: Option<&Installed>) -> Tone {
    match local {
        Some(Installed::Verified(_) | Installed::Bundle(_)) => Tone::Ok,
        Some(Installed::Registered(_)) => Tone::Info,
        Some(Installed::Unsigned(_)) => Tone::Warn,
        Some(Installed::Missing) | None => Tone::Neutral,
    }
}

fn local_section(
    tool: Tool,
    local: Option<&Installed>,
    theme: ToolsTheme,
    cx: &Context<Desk>,
) -> Div {
    let (status, detail, hint) = format_local(local);
    let tone = local_tone(local);
    let mut tags = ToolsTheme::inline_wrap(6.0).child(theme.badge(status, tone));
    if let Some(value) = detail {
        tags = tags.child(theme.badge(value, Tone::Neutral));
    }

    let actions = ToolsTheme::inline_wrap(8.0)
        .children(desktop_open::button(tool, local, theme, cx))
        .child(theme.control(
            "desktop-local",
            Desk::probe_desktop,
            Some(I::Monitor),
            local_button_label(local),
            ButtonKind::Secondary,
            cx,
        ));

    let top = ToolsTheme::wrap_row(8.0)
        .justify_between()
        .child(tags)
        .child(actions);

    theme
        .subcard()
        .gap(px(6.0))
        .child(top)
        .child(theme.note(hint))
}

fn local_button_label(local: Option<&Installed>) -> &'static str {
    if local.is_some() {
        "重新检测"
    } else {
        "检测本机"
    }
}

fn format_local(local: Option<&Installed>) -> (&'static str, Option<String>, &'static str) {
    match local {
        None => (
            "本机 未检测",
            None,
            "只检查所选应用的安装信息，不启动程序。",
        ),
        Some(Installed::Registered(detail)) => (
            "本机 MSIX 已注册",
            non_empty(detail),
            "检测只确认当前用户已注册此程序，尚未验证能否启动。",
        ),
        Some(
            Installed::Verified(detail)
            | Installed::Bundle(xingmang_desktop_install::mac_inventory::App {
                version: detail, ..
            }),
        ) => (
            "本机 签名已核对",
            non_empty(detail),
            "本次检测只核对应用和签名，不判断窗口是否已打开。",
        ),
        Some(Installed::Unsigned(detail)) => (
            "本机 未核实签名",
            non_empty(detail),
            "对应文件存在但未核实签名，仅供提示。",
        ),
        Some(Installed::Missing) => (
            "本机 未发现",
            None,
            "未在标准位置发现当前所选应用，未扫描其他位置。",
        ),
    }
}

fn non_empty(value: &str) -> Option<String> {
    let text = value.trim();
    if text.is_empty() {
        None
    } else {
        Some(text.to_string())
    }
}

fn route_tone(route: &Route) -> Tone {
    match route {
        Route::Bucket => Tone::Accent,
        Route::Store | Route::Winget => Tone::Info,
        Route::Official => Tone::Ok,
    }
}

fn routes_section(routes: &[Route], theme: ToolsTheme) -> Div {
    let header = ToolsTheme::wrap_row(8.0)
        .child(theme.badge("下载来源", Tone::Neutral))
        .child(theme.note("按安装优先级排列，验证只用官方直连。"));
    let body = theme.subcard().gap(px(6.0)).child(header);
    if routes.is_empty() {
        return body.child(theme.note("当前暂无候选安装来源。"));
    }
    body.children(routes.iter().enumerate().map(|(idx, route)| {
        let (label, hint) = route_entry(idx, route);
        ToolsTheme::wrap_row(8.0)
            .child(theme.badge(label, route_tone(route)))
            .child(theme.detail_text(hint))
    }))
}

fn route_entry(index: usize, route: &Route) -> (String, &'static str) {
    let step = index + 1;
    let (name, hint) = match route {
        Route::Bucket => ("星芒下载源", "需具备下载资格和可用安装包"),
        Route::Store => ("Microsoft Store", "依赖系统安装组件"),
        Route::Winget => ("winget", "依赖系统安装组件"),
        Route::Official => ("官方直连", "使用厂商提供的安装包"),
    };
    (format!("{step}. {name}"), hint)
}

fn official_section(
    can_query: bool,
    info: Option<&Info>,
    verified: Option<&Receipt>,
    cli: Option<Tool>,
    theme: ToolsTheme,
    cx: &Context<Desk>,
) -> Div {
    let queried = if can_query { info } else { None };
    let title = if can_query {
        "版本与验证"
    } else {
        "安装包验证"
    };
    let tone = if verified.is_some() {
        Tone::Ok
    } else if can_query {
        Tone::Info
    } else {
        Tone::Neutral
    };
    let hint = if can_query {
        "查询只读版本信息，验证会临时下载完整安装包。"
    } else {
        "厂商未提供独立版本清单，可下载并核对安装包。"
    };
    let mut body = theme.subcard().gap(px(8.0)).child(
        ToolsTheme::wrap_row(8.0)
            .child(theme.badge(title, tone))
            .child(theme.note(hint)),
    );

    if let Some(info) = queried {
        let (ver, size, min) = format_info(&info.version, info.bytes, info.minimum.as_deref());
        let tags = ToolsTheme::wrap_row(6.0)
            .child(theme.badge(ver, Tone::Info))
            .children(
                [size, min]
                    .into_iter()
                    .flatten()
                    .map(|tag| theme.badge(tag, Tone::Neutral)),
            );
        body = body.child(theme.code_box().child(tags));
    }

    if let Some(receipt) = verified {
        let queried_meta = queried.map(|item| (item.version.as_str(), item.bytes));
        let (ver, size, notice) = format_receipt(&receipt.version, receipt.bytes, queried_meta);
        let mut tags = ToolsTheme::wrap_row(6.0).child(theme.badge(ver, Tone::Ok));
        if let Some(size) = size {
            tags = tags.child(theme.badge(size, Tone::Neutral));
        }
        tags = tags.child(theme.badge(notice, Tone::Warn));
        body = body.child(theme.code_box().child(tags));
    }

    let mut actions = ToolsTheme::wrap_row(8.0);
    if can_query {
        actions = actions.child(theme.control(
            "desktop-query",
            Desk::query_desktop_version,
            Some(I::Monitor),
            "查询官方版本",
            ButtonKind::Secondary,
            cx,
        ));
    }
    actions = actions.child(theme.control(
        "verify-package",
        Desk::request_package,
        Some(I::ShieldCheck),
        "验证官方安装包",
        ButtonKind::Secondary,
        cx,
    ));
    if let Some(target) = cli {
        actions = actions.child(theme.button(
            go("related-cli", Target::Manage(target), cx),
            Some(I::ArrowRight),
            "查看命令行工具",
            ButtonKind::Ghost,
        ));
    }
    body.child(actions)
}

fn format_info(
    version: &str,
    bytes: Option<u64>,
    minimum: Option<&str>,
) -> (String, Option<String>, Option<String>) {
    let ver = version.trim();
    let version = if ver.is_empty() {
        "厂商公布版本".to_string()
    } else {
        format!("厂商公布版本 {ver}")
    };
    let size = bytes
        .and_then(format_mib)
        .map(|mib| format!("安装包 {mib}"));
    let min = minimum
        .and_then(non_empty)
        .map(|text| format!("最低系统 {text}"));
    (version, size, min)
}

fn format_receipt(
    version: &str,
    bytes: u64,
    queried: Option<(&str, Option<u64>)>,
) -> (String, Option<String>, &'static str) {
    let ver = version.trim();
    let queried_ver = queried.map_or("", |(v, _)| v.trim());
    let same_version = !ver.is_empty() && ver == queried_ver;
    let same_bytes = queried.is_some_and(|(_, size)| size == Some(bytes));
    let verified_mib = format_mib(bytes);

    let label = if same_version {
        "该版本校验通过".to_string()
    } else if ver.is_empty() {
        "上次验证通过".to_string()
    } else {
        format!("验证通过 {ver}")
    };
    let size = if same_version && same_bytes {
        None
    } else {
        verified_mib.map(|mib| format!("已验 {mib}"))
    };
    (label, size, "未执行安装")
}

fn format_mib(bytes: u64) -> Option<String> {
    if bytes == 0 {
        return None;
    }
    let mib = bytes as f64 / MIB;
    if mib < 0.1 {
        Some("< 0.1 MiB".to_string())
    } else {
        Some(format!("{mib:.1} MiB"))
    }
}

#[cfg(test)]
mod tests {
    use super::{format_info, format_local, format_receipt, local_button_label, route_entry};
    use xingmang_desktop_install::inventory::Installed;
    use xingmang_desktop_install::preview::Route;

    fn assert_plain_copy(text: &str) {
        assert!(!text.contains([':', '：', ';', '；']));
        assert!(!text.contains("已安装"));
    }

    #[test]
    fn route_entries_keep_order_and_conditions() {
        let routes = [Route::Bucket, Route::Store, Route::Winget, Route::Official];
        let items: Vec<_> = routes
            .iter()
            .enumerate()
            .map(|(i, r)| route_entry(i, r))
            .collect();
        assert_eq!(
            items[0],
            ("1. 星芒下载源".to_string(), "需具备下载资格和可用安装包")
        );
        assert_eq!(
            items[1],
            ("2. Microsoft Store".to_string(), "依赖系统安装组件")
        );
        assert_eq!(items[2], ("3. winget".to_string(), "依赖系统安装组件"));
        assert_eq!(
            items[3],
            ("4. 官方直连".to_string(), "使用厂商提供的安装包")
        );
    }

    #[test]
    fn version_info_formats_mib_and_optional_fields() {
        let (ver, size, min) = format_info(
            " 1.4.2 ",
            Some(88 * 1024 * 1024 + 512 * 1024),
            Some("macOS 13.0"),
        );
        assert_eq!(ver, "厂商公布版本 1.4.2");
        assert_eq!(size.as_deref(), Some("安装包 88.5 MiB"));
        assert_eq!(min.as_deref(), Some("最低系统 macOS 13.0"));
        assert!(!ver.contains("最新") && !ver.contains("已安装"));

        let (ver, size, min) = format_info("2.0.0", Some(0), Some("   "));
        assert_eq!(ver, "厂商公布版本 2.0.0");
        assert!(size.is_none() && min.is_none());
    }

    #[test]
    fn local_states_distinguish_probe_results_and_button_labels() {
        assert_eq!(local_button_label(None), "检测本机");
        let (status, detail, hint) = format_local(None);
        assert_eq!(status, "本机 未检测");
        assert!(detail.is_none());
        assert_plain_copy(status);
        assert_plain_copy(hint);

        let registered = Installed::Registered(" 1.2.3 ".to_string());
        assert_eq!(local_button_label(Some(&registered)), "重新检测");
        let (status, detail, hint) = format_local(Some(&registered));
        assert_eq!(status, "本机 MSIX 已注册");
        assert_eq!(detail.as_deref(), Some("1.2.3"));
        assert!(hint.contains("尚未验证能否启动"));
        assert_plain_copy(status);
        assert_plain_copy(hint);

        let verified = Installed::Verified("1.4.2".to_string());
        assert_eq!(local_button_label(Some(&verified)), "重新检测");
        let (status, detail, hint) = format_local(Some(&verified));
        assert_eq!(status, "本机 签名已核对");
        assert_eq!(detail.as_deref(), Some("1.4.2"));
        assert_plain_copy(status);
        assert_plain_copy(hint);

        let unsigned = Installed::Unsigned("   ".to_string());
        assert_eq!(local_button_label(Some(&unsigned)), "重新检测");
        let (status, detail, hint) = format_local(Some(&unsigned));
        assert_eq!(status, "本机 未核实签名");
        assert!(detail.is_none());
        assert_plain_copy(status);
        assert_plain_copy(hint);

        let missing = Installed::Missing;
        assert_eq!(local_button_label(Some(&missing)), "重新检测");
        let (status, detail, hint) = format_local(Some(&missing));
        assert_eq!(status, "本机 未发现");
        assert!(detail.is_none());
        assert_plain_copy(status);
        assert_plain_copy(hint);
    }

    #[test]
    fn receipt_formats_deduplication_and_explicit_uninstalled_notice() {
        let bytes = 88 * 1024 * 1024 + 512 * 1024;
        let (label, size, notice) = format_receipt(" 1.4.2 ", bytes, None);
        assert_eq!(label, "验证通过 1.4.2");
        assert_eq!(size.as_deref(), Some("已验 88.5 MiB"));
        assert_eq!(notice, "未执行安装");
        assert_plain_copy(&label);
        assert_plain_copy(notice);

        let (label, size, notice) = format_receipt("1.4.2", bytes, Some((" 1.4.2 ", Some(bytes))));
        assert_eq!(label, "该版本校验通过");
        assert!(size.is_none());
        assert_eq!(notice, "未执行安装");

        let (label, size, notice) = format_receipt("1.4.2", bytes, Some(("1.4.2", None)));
        assert_eq!(label, "该版本校验通过");
        assert_eq!(size.as_deref(), Some("已验 88.5 MiB"));
        assert_eq!(notice, "未执行安装");

        let (label, size, notice) =
            format_receipt("1.4.2", bytes, Some(("1.5.0", Some(90 * 1024 * 1024))));
        assert_eq!(label, "验证通过 1.4.2");
        assert_eq!(size.as_deref(), Some("已验 88.5 MiB"));
        assert_eq!(notice, "未执行安装");

        let (label, size, notice) = format_receipt("   ", 0, None);
        assert_eq!(label, "上次验证通过");
        assert!(size.is_none());
        assert_eq!(notice, "未执行安装");
    }
}
