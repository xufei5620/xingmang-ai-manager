//! 常见的弹窗，一个一个照原样摆出来，看每个按钮问不问、按哪一种问。

use super::*;
use crate::protocol::{DialogLine, LineSource};

fn text(name: &str) -> Value {
    json!({ "role": "text", "name": name })
}

fn filled(value: &str) -> Value {
    json!({ "role": "edit", "value": value })
}

fn chosen(value: &str) -> Value {
    json!({ "role": "combo-box", "value": value })
}

/// One under the other, so that nothing is beside anything else but by the order it is in.
fn dialog(title: &str, controls: &[Value]) -> World {
    let placed: Vec<Value> = controls
        .iter()
        .enumerate()
        .map(|(index, control)| {
            let mut control = control.clone();
            control.as_object_mut().unwrap().entry("bounds").or_insert(json!({ "x": 420, "y": 1_000 + 100 * index, "width": 120, "height": 20 }));
            control
        })
        .collect();
    let mut desk = asking_with("取消", &placed);
    desk.popup.as_mut().unwrap().title = title.into();
    desk.control(90).name = title.into();
    desk
}

/// Lines of a list, each with its cells. What `asking_with` adds starts at 100.
fn list(rows: &[&[&str]]) -> Vec<Value> {
    let mut controls = vec![json!({ "role": "container", "name": "", "holder": "list" })];
    for row in rows {
        let line = 100 + controls.len();
        controls.push(json!({ "role": "list-item", "name": "", "parent": 100 }));
        controls.extend(row.iter().map(|cell| json!({ "role": "cell", "name": cell, "parent": line })));
    }
    controls
}

/// What it takes to press the button, by a click and by the space key: nothing, a nod of one kind, or the customer's own hand.
fn judged(desk: &World, button: &str) -> &'static str {
    let mut desk = desk.clone();
    desk.control(93).name = button.into();
    let [click, space] = ["click", "hotkey"].map(|op| match press_either_way(&desk, op, button, &Value::Null) {
        Ok(_) => "plain",
        Err(Failure::BlockedPayment) => "pays",
        Err(Failure::NeedsConfirmation) => ["submit", "delete", "unrecognized"].into_iter().find(|kind| press_either_way(&desk, op, button, &json!(kind)).is_ok()).unwrap(),
        Err(other) => panic!("{other:?}"),
    });
    assert_eq!(click, space, "{button}");
    click
}

fn check(what: &str, desk: &World, expected: &[(&str, &str)]) {
    assert!(!Bench::begun(desk.clone()).observe(Value::Null).dialog_unread, "{what}");
    let wrong: Vec<String> = expected
        .iter()
        .flat_map(|(kind, buttons)| buttons.split(' ').map(move |button| (kind, button)))
        .filter(|(kind, button)| judged(desk, button) != **kind)
        .map(|(kind, button)| format!("{button}: {}, expected {kind}", judged(desk, button)))
        .collect();
    assert!(wrong.is_empty(), "{what}\n{}", wrong.join("\n"));
}

const HARMLESS: &str = "查询 刷新 下一页 全选 新增行 返回 取消 关闭 保存 ×";

#[test]
fn does_not_take_what_a_dialog_lists_for_what_it_asks() {
    for rows in [&[&["张三", "已付款", "816.00"][..], &["李四", "客户说删掉一件"]][..], &[&["付款记录"]], &[&["816.00"]]] {
        check(&format!("{rows:?}"), &dialog("选择订单", &list(rows)), &[("plain", HARMLESS), ("submit", "确定"), ("unrecognized", "选择 导出 否"), ("delete", "删除"), ("pays", "付款")]);
    }
    for rows in [&[&["张三", "待付款", "816.00"][..], &["李四", "已付款"]][..], &[&["充值卡", "100"]], &[&["转账手续费"]]] {
        check(&format!("{rows:?}"), &dialog("选择订单", &list(rows)), &[("plain", HARMLESS), ("pays", "确定 选择 导出"), ("unrecognized", "否")]);
    }
    // What stands in every row is told once.
    let same = dialog("选择订单", &list(&[&["张三", "已付款"], &["李四", "已付款"]]));
    let lines = Bench::begun(same).observe(Value::Null).dialog.unwrap();
    assert_eq!(lines.iter().map(|line| line.text.as_str()).collect::<Vec<_>>(), ["选择订单", "张三", "已付款", "李四"]);
    // The order was called off already. Whether to call it off is another matter.
    let mut controls = list(&[&["张三", "已取消"], &["李四", "已关闭"]]);
    check("已取消", &dialog("选择订单", &controls), &[("plain", HARMLESS)]);
    controls.push(text("已取消"));
    check("asks", &dialog("选择订单", &controls), &[("unrecognized", "取消"), ("plain", "关闭 返回 查询")]);
    // What was filled in.
    for (remark, agrees, exports) in [("客户说后天付款", "pays", "pays"), ("上一张作废了", "submit", "unrecognized"), ("D:\\付款明细.xlsx", "submit", "unrecognized")] {
        let form = |title: &str| dialog(title, &[text("客户"), filled("张三"), text("备注"), filled(remark)]);
        check(remark, &form("单据"), &[("plain", HARMLESS), (agrees, "提交 确定"), (exports, "导出"), ("unrecognized", "否")]);
        // The title says a word as well here, so that calling it off and going back are asked about.
        check(remark, &form("出库单"), &[("plain", "查询 刷新 下一页 全选 新增行 保存 ×"), (agrees, "提交 确定"), ("unrecognized", "取消 关闭 返回")]);
    }
    // Some programs give what was filled in for the name of the box as well.
    for role in ["edit", "document"] {
        let desk = dialog("单据", &[text("备注"), json!({ "role": role, "name": "客户说后天付款", "value": "客户说后天付款" })]);
        check(role, &desk, &[("plain", HARMLESS), ("pays", "确定"), ("unrecognized", "否")]);
    }
    let desk = dialog("导出到文件", &[text("保存到"), filled("D:\\付款明细.xlsx")]);
    check("导出", &desk, &[("plain", "保存 取消 关闭 ×"), ("unrecognized", "导出"), ("submit", "确定")]);
    // As soon as the dialog itself says it, it counts again.
    let mut controls = list(&[&["张三", "816.00"]]);
    controls.push(text("确认付款 ¥816.00 吗？"));
    check("asks", &dialog("选择订单", &controls), &[("pays", "确定 选择 查询 新增行 保存"), ("unrecognized", "取消 返回"), ("plain", "否")]);
}

#[test]
fn knows_a_list_however_it_is_put_together() {
    let part = |role: &str, name: &str, parent: u32| json!({ "role": role, "name": name, "parent": parent });
    let holder = json!({ "role": "container", "name": "", "holder": "list" });
    for (what, parts) in [
        ("words straight in a list", vec![holder.clone(), part("text", "已付款", 100)]),
        ("a box in a list", vec![holder.clone(), part("container", "", 100), part("text", "已付款", 101)]),
        ("a box in a box in a list", vec![holder, part("container", "", 100), part("container", "", 101), part("text", "已付款", 102)]),
        ("a line without a list", vec![part("list-item", "", 90), part("text", "已付款", 100)]),
        ("a cell without a line", vec![part("cell", "", 90), part("text", "已付款", 100)]),
        ("a line of a tree", vec![part("tree-item", "", 90), part("container", "", 100), part("text", "已付款", 101)]),
    ] {
        let mut controls = parts;
        controls.push(text("换个颜色"));
        check(what, &dialog("提示", &controls), &[("plain", HARMLESS), ("submit", "确定"), ("unrecognized", "否 导出")]);
    }
    // The same words on the dialog itself are its own.
    let itself = dialog("提示", &[json!({ "role": "container", "name": "" }), part("text", "已付款", 100), text("换个颜色")]);
    assert_eq!([judged(&itself, "确定"), judged(&itself, "取消")], ["pays", "unrecognized"]);
}

#[test]
fn does_not_take_a_field_of_a_form_for_a_question() {
    let forms = [
        vec![text("供应商"), filled("华为"), text("结算方式"), filled("月结"), text("是否含税"), chosen("是"), text("备注"), filled("")],
        vec![text("名称"), filled("苹果"), text("结算方式："), filled("月结"), json!({ "role": "check-box", "name": "是否含税" })],
        vec![text("名称"), filled("苹果"), text("是否启用"), chosen("是")],
        vec![text("名称 *"), filled("苹果"), text("付款方式（必填）"), filled("月结"), text("是否启用"), json!({ "role": "check-box", "name": "" })],
    ];
    for form in forms {
        check(&format!("{form:?}"), &dialog("商品资料", &form), &[("plain", HARMLESS), ("plain", "下一条 修改"), ("submit", "确定 提交"), ("unrecognized", "否 导出")]);
    }
    // The same words with nothing to fill in after them are the dialog speaking.
    check("alone", &dialog("提示", &[text("是否启用")]), &[("unrecognized", "下一条 修改 刷新 否 取消"), ("submit", "保存")]);
    // Neither is it the name of a field when it says more than that.
    for asked in ["是否付款", "请先付款", "保存后立即付款", "付款后不能退款", "是否保存并付款？"] {
        let desk = dialog("提示", &[text(asked), filled("")]);
        assert_eq!(judged(&desk, "确定"), "pays", "{asked}");
        assert_eq!(judged(&desk, "刷新"), "pays", "{asked}");
        assert_eq!(judged(&desk, "取消"), "unrecognized", "{asked}");
    }
    for asked in ["是否保存", "是否取消", "修改后不能恢复"] {
        assert_eq!(judged(&dialog("提示", &[text(asked), filled("")]), "修改"), "unrecognized", "{asked}");
    }
    // How much is paid is another matter than how.
    check("付款金额", &dialog("提示", &[text("付款金额"), filled("816.00")]), &[("pays", "确定 提交"), ("plain", "新增行 查询 保存 取消")]);
}

#[test]
fn knows_the_name_of_a_field_by_where_it_is() {
    let answer = json!({ "x": 560, "y": 1_500, "width": 200, "height": 20 });
    let placed = |x: i32, y: i32| {
        let label = json!({ "role": "text", "name": "是否启用", "bounds": { "x": x, "y": y, "width": 120, "height": 20 } });
        // Something else comes in between, so that the order does not tell.
        dialog("商品资料", &[label, json!({ "role": "image", "name": "" }), json!({ "role": "edit", "value": "", "bounds": answer })])
    };
    for (x, y, field) in [(430, 1_500, true), (430, 1_508, true), (560, 1_478, true), (560, 1_440, false), (100, 1_500, false), (430, 1_540, false), (780, 1_500, false), (430, 1_478, false)] {
        assert_eq!(judged(&placed(x, y), "修改"), if field { "plain" } else { "unrecognized" }, "{x} {y}");
    }
    let named = dialog("商品资料", &[text("是否启用"), json!({ "role": "image", "name": "" }), json!({ "role": "edit", "name": "是否启用", "value": "" })]);
    assert_eq!(judged(&named, "修改"), "plain");
}

#[test]
fn leaves_saving_to_the_customer_only_where_the_dialog_says_it_pays() {
    for (said, expected) in [
        (&["保存后立即付款，确定吗？"][..], "pays"),
        (&["是否现在付款并保存"], "pays"),
        (&["这张单子还没有付款。", "要保存更改吗？"], "pays"),
        (&["这张单子还没有付款。要保存更改吗？"], "pays"),
        (&["要保存更改吗？", "付款方式"], "plain"),
        (&["这张单子还没有付款。"], "unrecognized"),
        (&["付款方式：月结", "支付方式: 微信支付"], "plain"),
        (&["要保存吗？不保存的会丢失"], "plain"),
        (&["保存后将自动提交审核，是否继续？"], "submit"),
        (&["要保存吗？", "原来的会删除"], "delete"),
        (&["已经有同名文件，要覆盖吗？"], "delete"),
        // The file goes by whatever name the customer gave it.
        (&["是否保存对“付款明细.xlsx”的更改？"], "plain"),
        (&["是否保存对“付款明细”的更改？"], "plain"),
        (&["是否将更改保存到 D:\\付款\\明细.txt?"], "plain"),
        (&["Do you want to save changes to 'Payment.xlsx'?"], "plain"),
        (&["付款后生成回单.pdf，是否保存？"], "pays"),
        (&["是否保存对“付款明细.xlsx”的更改并付款？"], "pays"),
    ] {
        let controls: Vec<Value> = said.iter().map(|said| text(said)).collect();
        assert_eq!(judged(&dialog("提示", &controls), "保存"), expected, "{said:?}");
        // With a list of orders beside it that says a word about paying it is asked about at the least.
        let mut listed = list(&[&["张三", "已付款"]]);
        listed.extend(controls);
        let expected = if expected == "plain" && said.iter().any(|said| said.contains("保存") || said.contains("save")) { "unrecognized" } else { expected };
        assert_eq!(judged(&dialog("提示", &listed), "保存"), expected, "{said:?} and a list");
    }
    // It is about paying in whichever language it says so.
    let both = dialog("提示", &[text("已经有同名文件，要覆盖吗？"), text("Are you sure you want to pay?")]);
    assert_eq!(["确定", "刷新", "取消", "否"].map(|name| judged(&both, name)), ["pays", "pays", "unrecognized", "plain"]);
    // On a box to tick it is chosen by saving.
    let ticked = |name: &str| dialog("提示", &[text("要保存更改吗？"), json!({ "role": "check-box", "name": name })]);
    for (name, expected) in [("保存后立即付款", "pays"), ("立即付款", "pays"), ("覆盖同名文件", "delete"), ("不再提示", "plain")] {
        assert_eq!(judged(&ticked(name), "保存"), expected, "{name}");
    }
}

#[test]
fn leaves_saving_to_the_customer_wherever_the_dialog_asks_and_says_that_it_pays() {
    let ticked = |name: &str| json!({ "role": "check-box", "name": name });
    for (title, controls) in [
        ("提示", vec![text("这张单子还没有付款，要保存更改吗？")]),
        ("提示", vec![text("这张单子还没有付款。要保存更改吗？")]),
        ("提示", vec![text("这张单子还没有付款。"), text("要保存更改吗？")]),
        ("确认付款", vec![text("要保存更改吗？")]),
        ("付款确认", vec![text("是否继续？"), text("备注"), filled("")]),
        ("提示", vec![text("换个颜色"), ticked("保存后立即付款")]),
        ("提示", vec![text("要保存更改吗？"), ticked("立即付款")]),
        ("采购单", vec![text("供应商"), filled("华为"), ticked("同时付款"), text("保存后将自动提交审核")]),
    ] {
        check(&format!("{title} {controls:?}"), &dialog(title, &controls), &[("pays", "保存 保存(S) Save")]);
    }
    // What a paper is called, what a field is called, what is listed and what a file is called say nothing of the kind.
    for (title, controls, expected) in [
        ("付款单", vec![text("要保存更改吗？")], "unrecognized"),
        ("付款单录入", vec![text("备注"), filled(""), text("是否保存对这张单子的修改？")], "unrecognized"),
        ("提示", vec![text("付款方式"), filled("月结"), text("付款金额"), filled("816.00"), text("要保存更改吗？")], "plain"),
        ("提示", [list(&[&["张三", "已付款"]]), vec![text("要保存更改吗？")]].concat(), "unrecognized"),
        ("付款明细.xlsx", vec![text("是否保存对“付款明细.xlsx”的更改？")], "plain"),
        ("提示", vec![text("这张单子还没有付款。")], "unrecognized"),
    ] {
        check(&format!("{title} {controls:?}"), &dialog(title, &controls), &[(expected, "保存")]);
    }
}

#[test]
fn leaves_only_what_agrees_to_the_customer_for_a_box_to_tick() {
    for role in ["check-box", "radio-button"] {
        for (name, agrees, saves) in [
            ("已付款", "submit", "plain"),
            ("立即付款", "pays", "unrecognized"),
            ("保存后付款", "pays", "pays"),
            ("同时付款", "pays", "unrecognized"),
            ("同时删除原文件", "delete", "delete"),
            ("停用", "delete", "plain"),
        ] {
            let desk = dialog("提示", &[text("换个颜色"), json!({ "role": role, "name": name })]);
            check(name, &desk, &[("plain", "查询 刷新 下一页 全选 新增行 取消"), (agrees, "确定 提交 下一步"), (saves, "保存")]);
        }
        // How it is to be paid is one thing to choose, paying it along with the paper another.
        for (name, saves) in [("转账", "plain"), ("微信支付", "plain"), ("同时付款", "unrecognized")] {
            let desk = dialog("采购单", &[text("付款方式"), json!({ "role": role, "name": name }), text("备注"), filled("")]);
            check(name, &desk, &[("plain", "查询 新增行 取消"), ("pays", "确定"), (saves, "保存")]);
        }
    }
    // What nobody knows to be a box to tick may be the question.
    let painted = dialog("提示", &[text("换个颜色"), json!({ "role": "custom", "name": "确认付款 ¥816.00" })]);
    check("custom", &painted, &[("pays", "确定 查询 导出"), ("unrecognized", "取消")]);
}

#[test]
fn leaves_agreeing_to_the_customer_wherever_paying_is_written() {
    let box_to_tick = |name: &str| json!({ "role": "check-box", "name": name });
    let with = |others: &[Value], rows: &[&[&str]]| [list(rows), others.to_vec()].concat();
    let windows = [
        ("结账", dialog("订单", &[text("商品：苹果 10 箱"), text("应付金额：816.00"), text("支付方式：余额支付")])),
        ("下拉框", dialog("订单", &[text("应付金额"), text("816.00"), text("支付方式"), chosen("余额支付")])),
        ("待支付", dialog("订单 20261227", &[text("订单状态：待支付"), text("应付金额：816.00")])),
        ("勾着", dialog("采购单", &[text("供应商"), filled("华为"), text("金额"), filled("816.00"), box_to_tick("保存后立即付款")])),
        ("自动", dialog("采购单", &[text("供应商"), filled("华为"), box_to_tick("确定后自动扣款")])),
        ("表里", dialog("提示", &with(&[text("请核对以下信息")], &[&["付款金额", "816.00"], &["收款人", "张三"]]))),
        ("一行里在问", dialog("提示", &with(&[text("请核对以下信息")], &[&["确认付款 ¥816.00 给张三吗？"]]))),
        ("还没付", dialog("批量处理", &with(&[text("共 3 张单子")], &[&["待付款"], &["待付款"]]))),
        ("问付没付", dialog("提示", &with(&[text("请核对以下信息")], &[&["已付款？"]]))),
        ("应付的", dialog("订单", &with(&[text("应付金额：816.00")], &[&["已付款"]]))),
    ];
    for (what, desk) in &windows {
        check(what, desk, &[("pays", "确定 是 提交 下一步 继续 完成 就这么办"), ("plain", "查询 刷新 下一页 全选 新增行 取消")]);
        let mut desk = desk.clone();
        desk.control(93).name = "确定".into();
        desk.focused = Some(93);
        let mut bench = Bench::begun(desk);
        bench.find("确定");
        assert_eq!(bench.run("hotkey", true, json!({ "keys": "enter", "expect": { "role": "button", "name": "确定" }, "confirmed": "submit" })).err(), Some(Failure::BlockedPayment), "{what}");
    }
    // What a file is called, and how a paper is to be paid some day, pays nothing.
    for controls in [&[text("保存到"), filled("D:\\付款明细.xlsx")][..], &[text("结算方式"), filled("月结")]] {
        check("known", &dialog("采购单", controls), &[("submit", "确定 提交")]);
    }
}

/// What is picked in a drop-down is not read, so that it may well be the balance of the account.
#[test]
fn leaves_agreeing_to_the_customer_where_how_it_is_paid_is_picked() {
    let at = |control: Value, x: i32, y: i32, width: i32| {
        let mut control = control;
        control["bounds"] = json!({ "x": x, "y": y, "width": width, "height": 20 });
        control
    };
    let supplier = || [text("供应商"), filled("华为")];
    let named = |name: &str| json!({ "role": "combo-box", "name": name, "value": "一号仓" });
    let (row, below) = (1_500, 1_600);
    for (what, controls) in [
        ("结算方式", vec![text("结算方式"), chosen("月结")]),
        ("付款方式", vec![text("付款方式："), chosen("")]),
        ("支付方式", vec![text("支付方式"), chosen("余额支付")]),
        // Whichever way they come, the one next to it counts.
        ("摆在旁边", vec![at(text("付款方式"), 420, row, 60), at(text("备注"), 420, below, 60), at(filled("月底"), 500, below, 120), at(chosen("月结"), 500, row, 120)]),
        ("自己的名字", vec![named("付款方式")]),
        ("同名", vec![at(text("付款方式"), 420, row, 60), text("备注"), filled("月底"), named("付款方式")]),
    ] {
        let desk = dialog("采购单", &[&supplier()[..], &controls].concat());
        check(what, &desk, &[("pays", "确定 是 提交 下一步 继续 完成 就这么办"), ("plain", "查询 刷新 下一页 全选 新增行 取消 保存")]);
        let mut desk = desk.clone();
        desk.control(93).name = "确定".into();
        desk.focused = Some(93);
        let mut bench = Bench::begun(desk);
        bench.find("确定");
        assert_eq!(bench.run("hotkey", true, json!({ "keys": "enter", "expect": { "role": "button", "name": "确定" }, "confirmed": "submit" })).err(), Some(Failure::BlockedPayment), "{what}");
    }
    // Where it can be read there is no need to guess. The drop-down belongs to another field.
    for (what, controls) in [
        ("写着", vec![text("付款方式：月结"), text("仓库"), chosen("一号仓")]),
        ("填着", vec![text("结算方式"), filled("现结"), text("仓库"), chosen("一号仓")]),
        ("同一行", vec![at(text("付款方式"), 420, row, 60), at(filled("月结"), 490, row, 60), at(text("仓库"), 560, row, 30), at(chosen("一号仓"), 600, row, 100)]),
        ("选中的当名字", vec![text("仓库"), named("转账")]),
    ] {
        check(what, &dialog("采购单", &[&supplier()[..], &controls].concat()), &[("submit", "确定 提交"), ("plain", "查询 新增行 取消 保存")]);
    }
}

#[test]
fn does_not_judge_no_by_what_is_listed() {
    for listed in ["已付款", "Delete it?", "删除记录", "充值卡"] {
        let mut controls = list(&[&[listed]]);
        controls.push(text("处理完成"));
        assert_eq!(judged(&dialog("提示", &controls), "否"), "unrecognized", "{listed}");
        let remarked = dialog("提示", &[text("处理完成"), text("备注"), filled(listed)]);
        assert_eq!(judged(&remarked, "否"), "unrecognized", "{listed}");
    }
    assert_eq!(judged(&dialog("提示", &[text("付款方式"), chosen("月结")]), "否"), "unrecognized");
    for asked in ["确定要删除这 3 条记录吗？", "确认付款 ¥816.00？"] {
        assert_eq!(judged(&dialog("提示", &[text(asked)]), "否"), "plain", "{asked}");
        // Whatever is listed can still turn the question around.
        let mut controls = list(&[&["不要删"]]);
        controls.push(text(asked));
        assert_eq!(judged(&dialog("提示", &controls), "否"), "unrecognized", "{asked}");
    }
}

#[test]
fn does_not_take_the_title_of_a_window_for_a_question() {
    check("库存查询", &dialog("库存查询", &[text("商品名称"), filled("苹果")]), &[("plain", "查询 查询库存 刷新 关闭 取消")]);
    check("新增采购单", &dialog("新增采购单", &[text("新增采购单"), text("供应商"), filled("华为")]), &[("plain", "新增明细 新增行 保存 取消")]);
    for title in ["付款单录入", "付款记录", "新增付款单"] {
        check(title, &dialog(title, &[text("供应商"), filled("张三")]), &[("plain", "新增行 查询 刷新 保存"), ("pays", "确定 提交"), ("unrecognized", "取消 关闭")]);
    }
    // These say that something is paid, and not only what a paper is called.
    for title in ["确认付款", "确认付款单", "审核付款单", "付款"] {
        check(title, &dialog(title, &[text("供应商"), filled("张三")]), &[("pays", "新增行 查询 刷新 确定"), ("unrecognized", "取消 关闭")]);
        check(title, &dialog(title, &list(&[&["张三"]])), &[("pays", "下一页 选择 确定")]);
    }
    // A box that only says something, and is called that, is about just that. So is a title that asks.
    check("付款确认", &dialog("付款确认", &[text("¥816.00")]), &[("pays", "修改 刷新 确定")]);
    check("asks", &dialog("要修改吗？", &[text("供应商"), filled("华为")]), &[("unrecognized", "修改 刷新")]);
    check("asks to pay", &dialog("现在付款吗？", &[text("供应商"), filled("华为")]), &[("pays", "修改 确定")]);
}

#[test]
fn finds_the_next_one_without_asking() {
    let radio = |name: &str| json!({ "role": "radio-button", "name": name });
    let find = [
        text("查找内容(N):"),
        filled("苹果"),
        json!({ "role": "check-box", "name": "区分大小写(C)" }),
        json!({ "role": "container", "name": "方向", "holder": "section" }),
        radio("向上(U)"),
        radio("向下(D)"),
    ];
    check("查找", &dialog("查找", &find), &[("plain", "查找下一个(F) 取消 关闭")]);
    // Words that serve as a button say nothing. What is in front of a box does.
    for (others, unread) in [(vec![text("新增客户")], true), (vec![text("新增客户"), text("取消")], true), (vec![text("新增客户"), filled("张三")], false)] {
        assert_eq!(Bench::begun(dialog("提示", &others)).observe(Value::Null).dialog_unread, unread, "{others:?}");
    }
}

#[test]
fn takes_a_button_in_a_group_box_for_one_of_the_dialog() {
    let boxed = |name: &str, holder: &str, button: &str| {
        let mut desk = dialog("参数", &[text("换个颜色"), json!({ "role": "container", "name": name, "holder": holder, "bounds": { "x": 420, "y": 440, "width": 370, "height": 50 } })]);
        // The box comes before what is in it, or it would lie on top of it.
        let around = desk.controls.pop().unwrap();
        let at = desk.controls.iter().position(|control| control.id == 93).unwrap();
        desk.controls.insert(at, around);
        desk.control(93).parent = Some(101);
        judged(&desk, button)
    };
    for button in ["取消", "关闭", "×"] {
        for name in ["基本资料", "付款方式", "付款信息", "收货信息(I)", "查找方向：", "其他", "Page range"] {
            assert_eq!(boxed(name, "section", button), "plain", "{button} in {name}");
        }
        // Not every 单 is a paper, nor every "order" a word of its own.
        for name in ["单位信息", "收货单位信息", "单价设置", "采购单价范围", "单元格格式", "菜单选项", "表单设置", "Border options"] {
            assert_eq!(boxed(name, "section", button), "plain", "{button} in {name}");
        }
        // A paper may be called off by itself, just like a card.
        for name in ["订单信息", "采购单明细", "单 据 资 料", "訂單資料", "订单价格", "订单位置信息", "订单选项", "发票信息(I)", "合同详情", "Order details", "Invoices: other"]
        {
            assert_eq!(boxed(name, "section", button), "unrecognized", "{button} in {name}");
        }
        // A card says whose it is, and nobody tells what a pane is.
        for (name, holder) in [
            ("张三", "section"),
            ("张三 816.00", "section"),
            ("第 2 组信息", "section"),
            ("请先核对资料", "section"),
            ("订单 20261227-0001", "section"),
            ("要取消吗", "section"),
            ("基本资料", "unknown"),
            ("张三", "unknown"),
        ] {
            assert_eq!(boxed(name, holder, button), "unrecognized", "{button} in {name}");
        }
    }
}

#[test]
fn does_not_look_for_the_dialog_behind_ever_so_many_boxes() {
    for (boxes, inside) in [(0, true), (5, true), (9, true), (12, false), (55, false), (150, false)] {
        let mut desk = dialog("提示", &[text("换个颜色")]);
        let at = desk.controls.iter().position(|control| control.id == 93).unwrap();
        for index in 0..boxes {
            let around = json!({ "id": 200 + index, "parent": if index == 0 { 90 } else { 199 + index }, "window": "1009", "role": "container", "name": "", "bounds": { "x": 420, "y": 440, "width": 370, "height": 50 } });
            desk.controls.insert(at + index as usize, extra(around));
        }
        desk.control(93).parent = Some(if boxes == 0 { 90 } else { 199 + boxes });
        let mut bench = Bench::begun(desk.clone());
        let at = json!({ "snapshotId": take_picture(&mut bench), "x": (740 - 100) / 2, "y": (465 - 80) / 2 });
        assert_eq!(bench.observe(at).control_in_dialog, inside, "{boxes}");
    }
}

#[test]
fn asks_about_cancel_when_there_are_two_of_them() {
    let button = |id: Option<u32>, x: i32, role: &str| {
        let mut button = json!({ "role": role, "name": "取消", "bounds": { "x": x, "y": 520, "width": 80, "height": 30 } });
        if let Some(id) = id {
            button["parent"] = json!(id);
        }
        button
    };
    let card = json!({ "role": "container", "name": "", "bounds": { "x": 420, "y": 500, "width": 200, "height": 80 } });
    for role in ["button", "text", "image", "link"] {
        let desk = dialog("待办", &[text("共 2 张"), card.clone(), button(Some(101), 430, role)]);
        assert_eq!(judged(&desk, "取消"), "unrecognized", "{role}");
        assert_eq!(judged(&desk, "关闭"), "plain", "{role}");
    }
    // One on a line of a list is told apart by the line, and the one on the title bar by the bar.
    let mut listed = list(&[&["张三"]]);
    listed.push(button(Some(101), 430, "button"));
    assert_eq!(judged(&dialog("待办", &listed), "取消"), "plain");
    let bar = json!({ "role": "button", "name": "×", "titleBar": true, "bounds": { "x": 760, "y": 300, "width": 30, "height": 30 } });
    assert_eq!(judged(&dialog("提示", &[text("换个颜色"), bar]), "×"), "plain");
}

#[test]
fn reads_what_is_on_a_tab() {
    let tab = |more: Value| {
        let mut tab = json!({ "role": "tab", "name": "说明" });
        tab.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        tab
    };
    let on_it = |said: &str| dialog("提示", &[text("换个颜色"), tab(json!({})), json!({ "role": "text", "name": said, "parent": 101 })]);
    assert_eq!(judged(&on_it("修改后立即付款，确定吗"), "修改"), "pays");
    assert_eq!(judged(&on_it("修改后立即付款，确定吗"), "取消"), "unrecognized");
    assert_eq!(judged(&on_it("保存后立即付款，确定吗"), "保存"), "pays");
    assert_eq!(judged(&on_it("确定要删除吗"), "确定"), "delete");
    // Its own name is written on it, and that is only what the tab is called.
    check("name", &on_it("说明"), &[("plain", "修改 保存 取消")]);
    assert_eq!(told(&Bench::begun(on_it("说明")).observe(Value::Null)).as_deref(), Some("提示 换个颜色"));
    // One that does not answer is not read.
    let silent = dialog("提示", &[text("换个颜色"), tab(json!({ "silent": true }))]);
    assert!(Bench::begun(silent.clone()).observe(Value::Null).dialog_unread);
    for button in ["修改", "保存", "取消"] {
        assert_eq!(judged(&silent, button), "unrecognized", "{button}");
    }
}

#[test]
fn does_not_take_words_that_serve_as_a_button_for_what_the_dialog_says() {
    for role in ["text", "link", "image", "custom"] {
        let desk = dialog("提示", &[text("换个颜色"), json!({ "role": role, "name": "取消" }), json!({ "role": role, "name": "确 定" }), json!({ "role": role, "name": "返回" })]);
        // It is the second one of that name.
        assert_eq!(judged(&desk, "取消"), "unrecognized", "{role}");
        for button in ["关闭", "刷新", "保存", "×"] {
            assert_eq!(judged(&desk, button), "plain", "{role} {button}");
        }
        assert_eq!(told(&Bench::begun(desk).observe(Value::Null)).as_deref(), Some("提示 换个颜色"), "{role}");
    }
    // In a list, or in front of a box to fill in, it is no button.
    let listed = [json!({ "role": "container", "name": "", "holder": "list" }), json!({ "role": "text", "name": "取消", "parent": 100 }), text("换个颜色")];
    for (controls, from) in [(&listed[..], LineSource::Data), (&[text("取消"), filled("换个颜色")], LineSource::Field)] {
        let desk = dialog("提示", controls);
        let lines = Bench::begun(desk.clone()).observe(Value::Null).dialog.unwrap();
        assert!(lines.contains(&DialogLine { from, text: "取消".into() }), "{lines:?}");
        assert_eq!([judged(&desk, "关闭"), judged(&desk, "取消")], ["plain", "unrecognized"], "{from:?}");
    }
    for asked in ["取消？", "付款", "删除"] {
        let desk = dialog("提示", &[text("换个颜色"), text(asked)]);
        assert_eq!(judged(&desk, "关闭"), if asked == "取消？" { "plain" } else { "unrecognized" }, "{asked}");
        assert!(told(&Bench::begun(desk).observe(Value::Null)).unwrap().contains(asked));
    }
}

#[test]
fn takes_a_question_painted_as_a_picture_for_unread() {
    let picture = |width: i32, height: i32, name: &str| json!({ "role": "image", "name": name, "bounds": { "x": 420, "y": 340, "width": width, "height": height } });
    for (picture, unread) in [
        (picture(320, 24, ""), true),
        (picture(320, 24, " "), true),
        (picture(320, 24, "一条横线"), false),
        (picture(48, 48, ""), false),
        (picture(320, 2, ""), false),
        (picture(320, 200, ""), false),
        (picture(90, 20, ""), false),
    ] {
        let desk = dialog("提示", &[text("请注意"), picture.clone()]);
        assert_eq!(Bench::begun(desk.clone()).observe(Value::Null).dialog_unread, unread, "{picture}");
        assert_eq!(judged(&desk, "刷新"), if unread { "unrecognized" } else { "plain" }, "{picture}");
        // Above a form or a list it is only there to look nice.
        for others in [vec![text("名称"), filled("苹果")], list(&[&["张三"]])] {
            let mut controls = others;
            controls.push(picture.clone());
            assert!(!Bench::begun(dialog("提示", &controls)).observe(Value::Null).dialog_unread, "{picture}");
        }
    }
}

#[test]
fn takes_a_line_of_a_list_for_the_question_where_nothing_else_is_said() {
    for asked in ["要修改这张单子吗", "确认付款 ¥816.00？"] {
        let desk = dialog("提示", &list(&[&[asked]]));
        for button in ["修改", "刷新", "下一页"] {
            assert_eq!(judged(&desk, button), "unrecognized", "{button} {asked}");
        }
        // Where the dialog has a word of its own, or something to fill in, the list is only a list.
        for other in [vec![text("换个颜色")], vec![text("名称"), filled("苹果")]] {
            let mut controls = list(&[&[asked]]);
            controls.extend(other);
            assert_eq!(judged(&dialog("提示", &controls), "刷新"), "plain", "{asked}");
        }
    }
    // What is listed may be the very thing the button does.
    assert_eq!(judged(&dialog("提示", &list(&[&["要取消这张单子吗？"]])), "取消"), "unrecognized");
    assert_eq!(judged(&dialog("提示", &list(&[&["还没有保存"]])), "关闭"), "delete");
}

#[test]
fn tells_the_dialog_itself_first_when_there_is_too_much_to_tell() {
    let long = "长".repeat(90);
    let mut controls = list(&[&[long.as_str(), &"短".repeat(90)][..]; 1]);
    for index in 0..12 {
        controls.push(json!({ "role": "list-item", "name": format!("{index}{long}"), "parent": 100 }));
    }
    controls.push(text("确认付款 ¥816.00 吗？"));
    let desk = dialog("提示", &controls);
    let seen = Bench::begun(desk.clone()).observe(Value::Null);
    let shown = told(&seen).unwrap();
    assert!(seen.dialog_unread && shown.starts_with("提示 确认付款 ¥816.00 吗？"), "{shown}");
    assert_eq!(shown.encode_utf16().count(), crate::protocol::DIALOG_LENGTH);
    assert_eq!(judged(&desk, "确定"), "pays");
    // All of it where it fits, in the order it is in.
    let mut controls = list(&[&["816.00"]]);
    controls.push(text("共 1 张"));
    assert_eq!(told(&Bench::begun(dialog("提示", &controls)).observe(Value::Null)).as_deref(), Some("提示 816.00 共 1 张"));
}

#[test]
fn says_a_box_is_filled_only_after_a_look_at_the_last_letters() {
    type Change = fn(&mut World);
    let away: Change = |world| world.focused = Some(9);
    let asked: Change = |world| {
        world.popup = Some(popup(world));
        world.controls.extend(popup_controls("确定吗"));
    };
    let long = "0123456789".repeat(5);
    for (role, id) in [("edit", 3), ("combo-box", 3), ("cell", 7)] {
        for (letter, typed, change, expected) in [
            (0, "01234567", away, Ok(Payload::Ack)),
            (5, "01234567", away, Err(Failure::InputRejected)),
            (8, "01234567", away, Err(Failure::InputRejected)),
            (50, &long, away, Err(Failure::InputRejected)),
            (5, "01234567", asked, Err(Failure::SnapshotStale)),
            (50, &long, asked, Err(Failure::SnapshotStale)),
        ] {
            let mut desk = world();
            if role == "combo-box" {
                desk.control(3).role = Role::ComboBox;
            }
            let name = desk.control(id).name.clone();
            let mut bench = Bench::begun(desk);
            let at = bench.find(&name);
            let mut letters = 0;
            bench.shared.before(move |what, world| {
                // Only the letters: the keys before them move about in what is there already.
                letters += usize::from(
                    what == "press"
                        && world.journal.last().is_some_and(|last| last.starts_with("type") || last.starts_with("press shift") || last.starts_with("click") || last.starts_with("press ctrl")),
                );
                if letters == letter && letter > 0 && what == "press" {
                    change(world);
                }
            });
            let answer = bench.run("type_text", true, json!({ "at": at, "text": typed, "replace": true, "expect": { "role": role, "name": name }, "confirmed": null }));
            assert_eq!(answer, expected, "{role} at letter {letter} of {}", typed.len());
        }
    }
}
