use super::{Kind, Order, Page, Realm, Status};

pub(super) fn subscription_number(trade_no: &str) -> bool {
    ["SUBUSR", "sub_ref_", "WAFFO_PANCAKE_SUB-"]
        .iter()
        .any(|prefix| trade_no.starts_with(prefix))
}

impl Page {
    pub fn empty_text(&self) -> (&'static str, &'static str) {
        if self.keyword.is_empty() {
            ("暂无订单", "充值后，订单将显示在此处。")
        } else if self.owner.realm() == Realm::Xingmang && subscription_number(&self.keyword) {
            (
                "该订阅尚未开通",
                "订阅订单付款成功后显示在此处，未付款不会产生扣费。如已显示付款成功，请稍后查询，超过 30 分钟仍未开通，请联系客服。",
            )
        } else {
            ("未找到该订单", "请核对订单号，或清空搜索查看全部订单。")
        }
    }
}

impl Order {
    pub fn title(&self) -> String {
        if self.kind == Kind::Subscription {
            return "开通订阅".to_owned();
        }
        // An old multiplier may differ from today's; show the tier as sold.
        let symbol = if self.owner.realm() == Realm::Legacy {
            "¥"
        } else {
            "$"
        };
        if self.amount.fract() == 0.0 {
            format!("充值 {symbol}{}", self.amount)
        } else {
            format!("充值 {symbol}{:.2}", self.amount)
        }
    }

    pub fn paid_text(&self) -> Option<String> {
        if !self.money.is_finite() || self.money <= 0.0 {
            return None;
        }
        if let Some(code) = self.currency.as_deref() {
            return Some(match code {
                "CNY" => format!("¥{:.2}", self.money),
                "USD" => format!("${:.2}", self.money),
                _ => format!("{code} {:.2}", self.money),
            });
        }
        let channel = if self.payment_provider.is_empty() {
            &self.payment_method
        } else {
            &self.payment_provider
        };
        // A Stripe charge, for example, need not be denominated in dollars.
        let symbol = match channel.to_ascii_lowercase().as_str() {
            "epay" | "alipay" | "wxpay" | "wechat" | "wechatpay" | "qqpay" => "¥",
            _ => "",
        };
        Some(format!("{symbol}{:.2}", self.money))
    }

    pub fn method_label(&self) -> &str {
        let code: String = self
            .payment_method
            .chars()
            .filter(|ch| !matches!(ch, ' ' | '-' | '_'))
            .collect();
        match code.to_ascii_lowercase().as_str() {
            "alipay" => "支付宝",
            "wxpay" | "wechat" | "wechatpay" => "微信支付",
            "qqpay" => "QQ 钱包",
            "stripe" => "Stripe",
            "creem" => "Creem",
            "waffopancake" => "Waffo Pancake",
            "" => "支付渠道未知",
            _ => &self.payment_method,
        }
    }

    pub fn status_label(&self) -> &'static str {
        match self.status {
            Status::Pending => "等待支付",
            Status::Success => "已到账",
            Status::Failed => "支付失败",
            Status::Expired => "已超时",
            Status::Unknown => "待确认",
        }
    }

    pub fn tail(&self, open_trade_no: Option<&str>) -> &'static str {
        match self.status {
            Status::Pending if open_trade_no == Some(self.trade_no.as_str()) => "，支付窗口已打开",
            Status::Pending => "，未付款不会产生扣费",
            Status::Failed => "，支付未完成，未扣款",
            Status::Expired => "，支付失败，未扣款",
            Status::Success | Status::Unknown => "",
        }
    }
}
