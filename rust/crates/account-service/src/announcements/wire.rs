use super::{AccountId, Announcements, Call, Failure, MAX_ID, Realm};
use crate::Body;
use std::borrow::Cow;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Operation {
    System,
    Timeline,
    History,
    Read(u64),
}

impl Operation {
    pub(crate) fn path(
        self,
        realm: Realm,
        account: AccountId,
    ) -> Result<Cow<'static, str>, Failure> {
        if account.realm() != realm {
            return Err(Failure::WrongRealm);
        }
        Ok(Cow::Borrowed(match (realm, self) {
            (Realm::Xingmang, Self::System) => "/api/notice",
            (Realm::Xingmang, Self::Timeline) => "/api/status",
            (Realm::Legacy, Self::History) => "/api/v1/announcements",
            (Realm::Legacy, Self::Read(id)) if (1..=MAX_ID).contains(&id) => {
                return Ok(format!("/api/v1/announcements/{id}/read").into());
            }
            (Realm::Legacy, Self::Read(_)) => return Err(Failure::InvalidIdentifier),
            _ => return Err(Failure::WrongRealm),
        }))
    }
    #[cfg(feature = "https")]
    pub(crate) fn method(self) -> reqwest::Method {
        match self {
            Self::Read(_) => reqwest::Method::POST,
            _ => reqwest::Method::GET,
        }
    }
    pub(crate) fn limit(self) -> usize {
        match self {
            Self::System | Self::History => 4 * 1024 * 1024,
            Self::Timeline => 512 * 1024,
            Self::Read(_) => 16 * 1024,
        }
    }
    #[cfg(any(test, feature = "https"))]
    pub(crate) fn timeout_secs(self) -> u64 {
        if self == Self::System { 60 } else { 10 }
    }
    #[cfg(any(test, feature = "https"))]
    pub(crate) fn authenticated(self) -> bool {
        matches!(self, Self::History | Self::Read(_))
    }
}

impl Announcements {
    pub(super) fn request(&self, op: Operation) -> Result<Body, Failure> {
        let auth = self.permit.authorized()?;
        let answer = self.permit.owner.request(Call::Notices(&auth, op));
        self.permit.authorized()?;
        let reply = answer?;
        match reply.status {
            200..=299 => Ok(reply.body),
            401 if self.account().realm() == Realm::Legacy => Err(Failure::SessionLost),
            408 | 504 => Err(Failure::Timeout),
            429 => Err(Failure::RateLimited),
            _ => Err(Failure::Network),
        }
    }
}

#[cfg(any(test, feature = "sample"))]
pub(crate) fn sample(auth: &crate::Bearer, operation: Operation) -> Result<String, Failure> {
    use super::{DAY, now_ms};
    use serde_json::json;
    use time::{OffsetDateTime, format_description::well_known::Rfc3339};
    operation.path(auth.account.realm(), auth.account)?;
    if !matches!(auth.account.user_id(), 71 | crate::sample::ALTERNATE_ID) {
        return Err(Failure::WrongRealm);
    }
    // Keep publication identities stable across each sample week, including
    // process restarts. This is never evaluated for an online exchange.
    let day = (now_ms() + 8 * 3_600_000).div_euclid(DAY);
    let base = (day - (day + 3).rem_euclid(7)) * DAY - 8 * 3_600_000;
    let at = |n: i64| {
        OffsetDateTime::from_unix_timestamp((base + n) / 1_000)
            .ok()
            .and_then(|v| v.format(&Rfc3339).ok())
            .ok_or(Failure::Offline)
    };
    let date = super::promo::calendar(base + 7 * DAY).ok_or(Failure::Offline)?;
    let end = format!(
        "截止 {}年{}月{}日 23:59（北京时间）",
        date.year(),
        date.month() as u8,
        date.day()
    );
    let reply = match operation {
        Operation::System => {
            json!({"success":true,"data":"<h2>欢迎使用公告中心</h2><p>这里展示本机示例，阅读公告不会产生任何费用。</p>"})
        }
        Operation::Timeline => json!({"success":true,"data":{"announcements":[
            {"content":"**本周礼遇｜充值限时加赠**\n选择喜欢的档位，查看实付与到账金额。\n示例活动只供体验，不会发起真实支付。","type":"ongoing","publishDate":at(0)?,"extra":end},
            {"content":"**邀请有礼**\n在个人中心了解邀请活动说明。","type":"default","publishDate":at(-1_000)?,"extra":end},
            {"content":"**工作台使用提示**\n1. 从首页选择工具\n2. 在设置中查看使用帮助","type":"success","publishDate":at(-2_000)?}
        ]}}),
        Operation::History => json!({"code":0,"data":[
            {"id":41,"title":"使用提示","content":"**欢迎回来**\n可从个人中心查看近期用量。","created_at":at(0)?},
            {"id":40,"title":"更新说明","content":"<p>登录后可以查看自己的公告记录。</p>","read_at":at(-1_000)?,"created_at":at(-2_000)?}
        ]}),
        Operation::Read(40 | 41) => json!({"code":0,"data":null}),
        Operation::Read(_) => return Err(Failure::Stale),
    };
    Ok(reply.to_string())
}
