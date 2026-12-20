use super::{ERROR_BYTES, Realm};
use serde_json::Value;
use zeroize::Zeroizing;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Received {
    None,
    Reasoning,
    Content,
}

/// Closed set of safe failures. Neither the HTTP body nor a JSON parser or
/// transport error can be interpolated into a user message or diagnostic.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StreamError {
    ConnectionTimeout,
    IdleTimeout(Received),
    TotalTimeout(Received),
    Network,
    ConnectionReset,
    Intercepted,
    ServiceUnavailable,
    InvalidStream,
    Closed,
    ResponseLimit,
    EventLimit,
    FragmentLimit,
    OutputLimit,
    Upstream,
    Balance,
    KeyLimit,
    InvalidKey,
    Forbidden,
    RateLimited,
    ContextLimit,
    Moderated,
    ModelUnavailable,
    NoChannel,
    BadRequest,
}

impl StreamError {
    pub fn code(self) -> &'static str {
        use StreamError::*;
        match self {
            ConnectionTimeout => "connection-timeout",
            IdleTimeout(_) => "idle-timeout",
            TotalTimeout(_) => "total-timeout",
            Network | ConnectionReset | Intercepted => "network-error",
            ServiceUnavailable => "service-unavailable",
            InvalidStream => "invalid-stream-response",
            Closed => "stream-closed",
            ResponseLimit => "response-limit-exceeded",
            EventLimit => "event-limit-exceeded",
            FragmentLimit => "fragment-limit-exceeded",
            OutputLimit => "output-limit-exceeded",
            _ => "upstream-http-error",
        }
    }

    pub fn message(self) -> &'static str {
        use StreamError::*;
        match self {
            ConnectionTimeout => "AI 服务响应较慢，本次等待已超时，请重试",
            IdleTimeout(Received::None) => "AI 服务长时间未返回内容，已停止，请重试",
            IdleTimeout(Received::Reasoning) => {
                "思考过程长时间无新内容，已停止，尚未收到正式回复。上方的思考过程可能已计费，可重新生成"
            }
            IdleTimeout(Received::Content) => {
                "回复长时间无新内容，已停止。上方为已收到的部分，该部分可能已计费"
            }
            TotalTimeout(Received::None) => "本次对话超过最长处理时间，已停止，请重试",
            TotalTimeout(Received::Reasoning) => {
                "思考超过最长处理时间，已停止，尚未收到正式回复。上方的思考过程可能已计费"
            }
            TotalTimeout(Received::Content) => {
                "回复超过最长处理时间，已停止。上方为已收到的部分，该部分可能已计费"
            }
            Network => "无法连接 AI 服务，请检查网络后重试",
            ConnectionReset => {
                "与账号服务的连接被当前网络中断，常见于校园网、公司网。请更换网络（例如手机热点）后重试。"
            }
            Intercepted => {
                "当前网络将本次请求拦截到了其他页面，通常是校园网或公共 Wi-Fi 要求先在浏览器中完成上网认证。请完成认证后重试，或改用手机热点。"
            }
            ServiceUnavailable => {
                "服务暂时不可用（维护或线路繁忙），您无需做任何改动，请稍后重试。"
            }
            InvalidStream => "AI 服务返回了无法识别的数据",
            Closed => "AI 服务提前结束了本次响应，请重试",
            ResponseLimit => "AI 服务返回的数据超过安全上限",
            EventLimit => "AI 服务单个事件超过安全上限",
            FragmentLimit => "AI 服务单次输出超过安全上限",
            OutputLimit => "AI 服务累计输出超过安全上限",
            Upstream => "AI 服务暂时无法完成请求",
            Balance => "当前账号余额不足，请充值后重试，无需重新登录或重新填写密钥",
            KeyLimit => "该密钥设置的额度上限已用完，请在「个人中心 › 密钥管理」中调高上限后重试",
            InvalidKey => "当前账号的密钥已失效，请更换密钥后重试",
            Forbidden => "当前密钥无权使用所选模型或分组",
            RateLimited => "请求过于频繁，请稍后重试",
            ContextLimit => {
                "当前对话过长，已超过此模型单次可读取的长度。请新建对话继续，或更换支持更长内容的模型。"
            }
            Moderated => {
                "本次内容未通过 AI 服务的安全审核，未返回回复。请调整表述后重新发送。如持续被拦截，请更换模型。"
            }
            ModelUnavailable => "当前模型不在所选分组的可用列表中，请刷新后重新选择",
            NoChannel => {
                "所选分组下的该模型暂不可用。请更换模型或分组后重新发送。如问题持续，请联系客服。"
            }
            BadRequest => {
                "AI 服务未接受本次请求（HTTP 400）。请更换模型，或将参数恢复默认后重试。如问题持续，请联系客服。"
            }
        }
    }
}

pub struct ResponseHead<'a> {
    pub status: u16,
    pub content_type: &'a str,
    pub content_length: Option<u64>,
    /// Set for a challenge header, or a non-JSON edge challenge page.
    pub edge_challenge: bool,
}

impl<'a> ResponseHead<'a> {
    pub fn new(status: u16, content_type: &'a str) -> Self {
        Self {
            status,
            content_type,
            content_length: None,
            edge_challenge: false,
        }
    }

    pub(super) fn validate(self) -> Result<Option<Rejection>, StreamError> {
        use StreamError::*;
        let status = self.status;
        let media = self
            .content_type
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        if (200..300).contains(&status) {
            return match media.as_str() {
                "text/event-stream" if !matches!(status, 204 | 205) => Ok(None),
                "text/html" | "application/xhtml+xml" => Err(Intercepted),
                _ => Err(InvalidStream),
            };
        }
        if status < 400 {
            return Err(Network);
        }
        let json = media == "application/json"
            || (media.starts_with("application/") && media.ends_with("+json"));
        if (status == 403 && self.edge_challenge) || (status >= 500 && !json) {
            return Err(ServiceUnavailable);
        }
        let rejection = Rejection {
            status,
            body: Zeroizing::default(),
        };
        if self
            .content_length
            .is_some_and(|size| size > ERROR_BYTES as u64)
        {
            return Err(rejection.status_only());
        }
        Ok(Some(rejection))
    }
}

pub(super) struct Rejection {
    status: u16,
    body: Zeroizing<Vec<u8>>,
}

impl Rejection {
    pub fn push(&mut self, bytes: &[u8]) -> Result<(), StreamError> {
        if bytes.len() > ERROR_BYTES - self.body.len() {
            return Err(self.status_only());
        }
        self.body.extend_from_slice(bytes);
        Ok(())
    }

    pub fn status_only(&self) -> StreamError {
        use StreamError::*;
        match self.status {
            400 => BadRequest,
            401 => InvalidKey,
            402 => Balance,
            403 => Forbidden,
            429 => RateLimited,
            502..=504 | 520..=526 => ServiceUnavailable,
            _ => Upstream,
        }
    }

    pub fn classify(&self, realm: Realm) -> StreamError {
        use StreamError::*;
        let Ok(payload) = serde_json::from_slice::<Value>(&self.body) else {
            return self.status_only();
        };
        let record = if payload["error"].is_object() {
            &payload["error"]
        } else {
            &payload
        };
        let detail = ["message", "code", "type", "error"]
            .iter()
            .filter_map(|key| record[*key].as_str())
            .collect::<Vec<_>>()
            .join(" ")
            .to_ascii_lowercase();
        let has = |terms: &[&str]| terms.iter().any(|term| detail.contains(term));
        match self.status {
            503 if has(&["无可用渠道", "无可用的渠道", "no available channel"]) => {
                NoChannel
            }
            401 | 402 | 403 | 429 => {
                // Generic 'insufficient_quota' can refer to an upstream
                // provider. Only the relay's own codes justify a top-up.
                if has(&[
                    "insufficient_user_quota",
                    "用户额度不足",
                    "预扣费额度失败",
                    "订阅额度不足",
                    "user quota is not enough",
                    "insufficient_balance",
                    "insufficient account balance",
                ]) || (self.status == 403 && realm == Realm::Legacy && legacy_balance(&payload))
                {
                    Balance
                } else if has(&[
                    "pre_consume_token_quota_failed",
                    "token quota is not enough",
                    "令牌额度已用尽",
                    "令牌额度不足",
                    "tokenstatusexhausted",
                    "api_key_quota_exhausted",
                    "api key 额度已用完",
                ]) {
                    KeyLimit
                } else if self.status != 402
                    && has(&[
                        "无效的令牌",
                        "该令牌已过期",
                        "该令牌状态不可用",
                        "未提供令牌",
                        "invalid_api_key",
                        "api_key_disabled",
                        "api_key_expired",
                        "api key 已过期",
                        "invalid api key",
                    ])
                {
                    InvalidKey
                } else {
                    self.status_only()
                }
            }
            400 | 404
                if has(&[
                    "context_length_exceeded",
                    "context length",
                    "context window",
                    "prompt is too long",
                    "too many tokens",
                ]) || (has(&["上下文"]) && has(&["超", "过长", "上限"])) =>
            {
                ContextLimit
            }
            400 | 404
                if has(&[
                    "content_policy",
                    "content policy",
                    "safety system",
                    "content_filter",
                    "content filter",
                    "content_management",
                    "sensitive_word",
                    "sensitive word",
                    "敏感词",
                ]) || (has(&["内容"]) && has(&["审核", "违规", "不合规"])) =>
            {
                Moderated
            }
            400 | 404
                if has(&["model_not_found"])
                    || (has(&["model"]) && has(&["does not exist", "not found"]))
                    || (has(&["模型"]) && has(&["不存在"])) =>
            {
                ModelUnavailable
            }
            _ => self.status_only(),
        }
    }
}

pub(super) fn legacy_balance(payload: &Value) -> bool {
    let error = &payload["error"];
    error["type"] == "billing_error"
        && error["message"]
            .as_str()
            .is_some_and(|m| m.trim().eq_ignore_ascii_case("insufficient balance"))
}
