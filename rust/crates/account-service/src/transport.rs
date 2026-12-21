//! Fixed operations only. None of the destinations, paths or headers come
//! from a project, a CLI configuration or a server-supplied URL.
use super::{Bearer, Legal, provision::Op, recovery::Operation, reports::ReportKind};
use std::borrow::Cow;
use xingmang_account_core::{Failure, Realm};
use xingmang_route_policy::Line;
use zeroize::Zeroizing;

#[derive(Clone, Copy)]
pub(super) struct Route {
    pub realm: Realm,
    pub line: Line,
}

impl Route {
    pub(super) fn host(self) -> &'static str {
        match (self.realm, self.line) {
            (Realm::Xingmang, Line::Primary) => "xm.solov.cc",
            (Realm::Xingmang, Line::Direct) => "xm-direct.solov.cc",
            (Realm::Legacy, Line::Primary) => "api.solov.cc",
            (Realm::Legacy, Line::Direct) => "api-direct.solov.cc",
        }
    }
}

pub(super) type Body = Zeroizing<Vec<u8>>;

pub(super) enum Call<'a> {
    Login(Body),
    Verify(Body),
    User(&'a Bearer),
    Generation(&'a Bearer, &'a crate::generation_tasks::Query),
    Report(&'a Bearer, ReportKind),
    Logout(&'a Bearer),
    Legal(Legal),
    Status,
    Mail(&'a str),
    Register(Body),
    Recovery(Operation<'a>),
    Tool(&'a Bearer, Op),
    Keys(&'a Bearer, crate::keys::Operation),
    Topup(&'a Bearer, crate::topup::Operation<'a>),
    Plans(&'a Bearer, crate::plans::Operation<'a>),
    Orders(&'a Bearer, crate::orders::Operation<'a>),
    Invite(&'a Bearer, crate::invite::Operation<'a>),
    Notices(&'a Bearer, crate::announcements::Operation),
    Personal(&'a Bearer, crate::personal::Operation<'a>),
    GroupModels(&'a Bearer, &'a str),
    Pricing(&'a Bearer),
    /// API key for the model directory only. Never substitute an account login.
    Models(Realm, &'a str),
}

impl Call<'_> {
    // Each route is a short, closed allowlist. A route for the other package
    // must be rejected even when the client's public method already checked.
    pub(super) fn path(&self, realm: Realm) -> Result<Cow<'static, str>, Failure> {
        use Realm::*;
        if let Self::User(auth)
        | Self::Logout(auth)
        | Self::Report(auth, _)
        | Self::Tool(auth, _)
        | Self::Topup(auth, _)
        | Self::Plans(auth, _)
        | Self::Orders(auth, _)
        | Self::Invite(auth, _)
        | Self::Notices(auth, _) = self
            && auth.account.realm() != realm
        {
            return Err(Failure::WrongRealm);
        }
        Ok(Cow::Borrowed(match (realm, self) {
            (_, Self::Keys(auth, op)) => return op.path(realm, auth.account),
            (_, Self::Topup(auth, op)) => return op.path(realm, auth.account),
            (_, Self::Plans(auth, op)) => return op.path(realm, auth.account),
            (_, Self::Orders(auth, op)) => return op.path(realm, auth.account),
            (_, Self::Invite(auth, op)) => return op.path(realm, auth.account),
            (_, Self::Notices(auth, op)) => return op.path(realm, auth.account),
            (_, Self::Personal(auth, op)) => return op.path(realm, auth.account),
            (_, Self::Generation(auth, query)) => query.path(realm, auth.account)?,
            (_, Self::Tool(_, op)) => return op.path(realm),
            (Xingmang, Self::GroupModels(auth, _)) if auth.account.realm() == realm => {
                "/api/user/models"
            }
            (_, Self::GroupModels(..)) => return Err(Failure::WrongRealm),
            (Xingmang, Self::Pricing(auth)) if auth.account.realm() == realm => "/api/pricing",
            (_, Self::Pricing(_)) => return Err(Failure::WrongRealm),
            (_, Self::Models(owner, _)) if *owner == realm => "/v1/models",
            (_, Self::Models(..)) => return Err(Failure::WrongRealm),
            (_, Self::Report(_, kind)) => kind.path(realm)?,
            (Xingmang, Self::Login(_)) => "/api/user/login",
            (Xingmang, Self::Verify(_)) => "/api/user/login/2fa",
            (Xingmang, Self::User(_)) => "/api/user/self",
            (Xingmang, Self::Logout(_)) => "/api/user/auth/logout",
            (Xingmang, Self::Status) => "/api/status",
            (Xingmang, Self::Mail(_)) => "/api/verification",
            (Xingmang, Self::Register(_)) => "/api/user/register",
            (Xingmang, Self::Recovery(op)) => op.path()?,
            (Xingmang, Self::Legal(Legal::Terms)) => "/api/user-agreement",
            (Xingmang, Self::Legal(Legal::Privacy)) => "/api/privacy-policy",
            (Legacy, Self::Login(_)) => "/api/v1/auth/login",
            (Legacy, Self::User(_)) => "/api/v1/auth/me",
            (Legacy, _) => return Err(Failure::WrongRealm),
        }))
    }

    pub(super) fn limit(&self) -> usize {
        if matches!(self, Self::Logout(_) | Self::Recovery(_)) {
            16 * 1024
        } else if matches!(self, Self::Personal(..)) {
            128 * 1024
        } else if let Self::Notices(_, op) = self {
            op.limit()
        } else if matches!(self, Self::Pricing(_)) {
            crate::pricing::MAX_BYTES
        } else {
            512 * 1024
        }
    }

    pub(super) fn validate(&self, route: Route) -> Result<(), Failure> {
        self.path(route.realm)?;
        if matches!(self, Self::Legal(_) | Self::Pricing(_)) && route.line != Line::Primary {
            return Err(Failure::WrongRealm);
        }
        match self {
            Self::Recovery(op) => op.validate(),
            Self::Personal(auth, _)
            | Self::Pricing(auth)
            | Self::Topup(auth, _)
            | Self::Plans(auth, _)
            | Self::Orders(auth, _)
            | Self::Invite(auth, _)
            | Self::Notices(auth, _)
                if auth.expires_at_ms.is_some_and(|end| end <= crate::now()) =>
            {
                Err(Failure::SessionLost)
            }
            Self::GroupModels(_, group)
                if group.trim() != *group || !crate::provision::decode::label(group, 128) =>
            {
                Err(Failure::InvalidIdentifier)
            }
            Self::Login(b) | Self::Verify(b) | Self::Register(b)
                if b.is_empty() || b.len() > 64 * 1024 =>
            {
                Err(Failure::InvalidIdentifier)
            }
            Self::Mail(v) if v.len() > 320 || v.chars().any(char::is_control) => {
                Err(Failure::InvalidEmail)
            }
            Self::Models(_, v)
                if !(8..=4096).contains(&v.len())
                    || v.contains('*')
                    || v.contains("...")
                    || !v.bytes().all(|b| b.is_ascii_graphic()) =>
            {
                Err(Failure::InvalidIdentifier)
            }
            Self::User(v)
            | Self::Generation(v, _)
            | Self::Logout(v)
            | Self::Report(v, _)
            | Self::Tool(v, _)
            | Self::GroupModels(v, _)
            | Self::Pricing(v)
            | Self::Personal(v, _)
            | Self::Topup(v, _)
            | Self::Plans(v, _)
            | Self::Orders(v, _)
            | Self::Invite(v, _)
            | Self::Notices(v, _)
            | Self::Keys(v, _)
                if v.token.is_empty()
                    || v.token.len() > 8192
                    || !v.token.bytes().all(|b| b.is_ascii_graphic()) =>
            {
                Err(Failure::SessionLost)
            }
            _ => Ok(()),
        }
    }
}

pub(super) struct Response {
    pub status: u16,
    pub body: Body,
}

pub(super) trait Exchange: Send + Sync {
    fn practice_keys(&self) -> bool {
        false
    }
    #[cfg(any(feature = "sample", test))]
    fn chat_example(&self) -> bool {
        false
    }
    fn chat(
        &self,
        _route: Route,
        _key: &str,
        _body: Body,
        _flow: &mut crate::chat::Flow<'_>,
    ) -> Result<(), Failure> {
        Err(Failure::Offline)
    }
    fn online(&self) -> bool {
        false
    }
    fn deepseek_models(&self, _key: &str) -> Result<Response, Failure> {
        Err(Failure::Offline)
    }
    fn ticket(&self, _auth: &Bearer, _key: &str) -> Result<crate::installation::Answer, Failure> {
        Err(Failure::Offline)
    }
    fn send(&self, route: Route, call: Call<'_>) -> Result<Response, Failure>;
}

#[cfg(feature = "https")]
pub(super) struct Https;

#[cfg(feature = "https")]
pub(crate) use tls::{bounded, network};

#[cfg(feature = "https")]
mod tls {
    use super::*;
    use reqwest::{
        Url,
        blocking::{Body as HttpBody, Client},
        header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderValue},
    };
    use std::{
        io::{self, Read},
        time::{Duration, Instant},
    };

    pub(super) fn destination(route: Route, call: &Call<'_>) -> Result<Url, Failure> {
        call.validate(route)?;
        let path = call.path(route.realm)?;
        let mut url =
            Url::parse(&format!("https://{}{path}", route.host())).map_err(|_| Failure::Network)?;
        let pairs = match call {
            Call::Mail(email) | Call::Recovery(Operation::Mail(email)) => {
                vec![("email", (*email).to_owned())]
            }
            Call::Report(_, kind) => kind.pairs(),
            Call::GroupModels(_, group) => vec![("group", (*group).to_owned())],
            Call::Tool(_, op) => op.query(route.realm),
            Call::Generation(_, query) => query.pairs(),
            Call::Keys(_, op) => op.query(),
            Call::Topup(_, op) => op.query(),
            Call::Plans(_, op) => op.query(),
            Call::Orders(_, op) => op.query(),
            _ => Vec::new(),
        };
        if !pairs.is_empty() {
            url.query_pairs_mut()
                .extend_pairs(pairs.iter().map(|(name, value)| (*name, value.as_str())));
        }
        if url.scheme() != "https"
            || url.host_str() != Some(route.host())
            || url.port().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
            || url.path() != path
            || (url.query().is_none() != pairs.is_empty())
            || url.as_str().len() > 8192
        {
            return Err(Failure::Network);
        }
        Ok(url)
    }

    // Sub2API requires a JSON response. A gateway may answer with a 200
    // HTML challenge, which is never evidence that a mutation succeeded.
    fn legacy_commerce_json(header: Option<&HeaderValue>) -> bool {
        let Some(value) = header.and_then(|v| v.to_str().ok()) else {
            return false;
        };
        let media = value.split_once(';').map_or(value, |(media, _)| media);
        media.trim().eq_ignore_ascii_case("application/json")
    }

    // Retain the serialised body only for the lifetime of the request.
    struct Upload {
        body: Body,
        offset: usize,
    }

    impl Read for Upload {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let n = (&self.body[self.offset..]).read(buf)?;
            self.offset += n;
            Ok(n)
        }
    }

    pub(crate) fn network(err: reqwest::Error) -> Failure {
        if err.is_timeout() {
            Failure::Timeout
        } else {
            Failure::Network
        }
    }

    pub(crate) fn bounded(
        mut reader: impl Read,
        limit: usize,
        deadline: Instant,
    ) -> Result<Body, Failure> {
        let mut data = Body::new(Vec::new());
        let mut block = Zeroizing::new([0u8; 8192]);
        loop {
            if Instant::now() >= deadline {
                return Err(Failure::Timeout);
            }
            let n = reader.read(block.as_mut()).map_err(|e| {
                if e.kind() == io::ErrorKind::TimedOut {
                    Failure::Timeout
                } else {
                    Failure::Network
                }
            })?;
            if Instant::now() >= deadline {
                return Err(Failure::Timeout);
            }
            if n == 0 {
                return Ok(data);
            }
            if n > limit.saturating_sub(data.len()) {
                return Err(Failure::Network);
            }
            data.extend_from_slice(&block[..n]);
        }
    }

    impl Exchange for Https {
        fn chat(
            &self,
            route: Route,
            key: &str,
            body: Body,
            flow: &mut crate::chat::Flow<'_>,
        ) -> Result<(), Failure> {
            crate::chat::execute(route, key, body, flow)
        }
        fn online(&self) -> bool {
            true
        }
        fn deepseek_models(&self, key: &str) -> Result<Response, Failure> {
            crate::deepseek::request(key)
        }
        fn ticket(&self, auth: &Bearer, key: &str) -> Result<crate::installation::Answer, Failure> {
            Self::download_ticket(auth, key)
        }
        fn send(&self, route: Route, call: Call<'_>) -> Result<Response, Failure> {
            let url = destination(route, &call)?;
            let limit = call.limit();
            let timeout = Duration::from_secs(match &call {
                Call::Logout(_) => 3,
                Call::Notices(_, op) => op.timeout_secs(),
                _ => 10,
            });
            let deadline = Instant::now() + timeout;
            // No cookie jar, implicit proxy, alternate line, or retry of a mutation.
            let client = Client::builder()
                .https_only(true)
                .no_proxy()
                .referer(false)
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .timeout(timeout)
                .connect_timeout(timeout.min(Duration::from_secs(5)))
                .build()
                .map_err(network)?;
            let method = match &call {
                Call::Tool(_, op) => op.method(route.realm),
                Call::Keys(_, op) => op.method(),
                Call::Topup(_, op) => op.method(),
                Call::Plans(_, op) => op.method(),
                Call::Orders(_, op) => op.method(),
                Call::Invite(_, op) => op.method(),
                Call::Notices(_, op) => op.method(),
                Call::Personal(_, op) => op.method(),
                Call::Recovery(Operation::Change(..)) => reqwest::Method::PUT,
                Call::User(_)
                | Call::Legal(_)
                | Call::Mail(_)
                | Call::Recovery(Operation::Mail(_))
                | Call::Status
                | Call::Generation(..)
                | Call::Report(..)
                | Call::GroupModels(..)
                | Call::Pricing(_)
                | Call::Models(..) => reqwest::Method::GET,
                _ => reqwest::Method::POST,
            };
            let mut request = client
                .request(method, url)
                .header(ACCEPT, "application/json")
                .header(reqwest::header::CACHE_CONTROL, "no-store");
            let credentials = match &call {
                Call::User(auth)
                | Call::Generation(auth, _)
                | Call::Logout(auth)
                | Call::Report(auth, _)
                | Call::GroupModels(auth, _)
                | Call::Pricing(auth)
                | Call::Recovery(Operation::Proof(auth, _) | Operation::Change(auth, ..))
                | Call::Keys(auth, _)
                | Call::Topup(auth, _)
                | Call::Plans(auth, _)
                | Call::Orders(auth, _)
                | Call::Invite(auth, _)
                | Call::Personal(auth, _)
                | Call::Tool(auth, _) => {
                    if route.realm == Realm::Xingmang {
                        request =
                            request.header("New-Api-User", auth.account.user_id().to_string());
                    }
                    Some(auth.token.as_str())
                }
                Call::Models(_, key) => Some(*key),
                Call::Notices(auth, op) if op.authenticated() && route.realm == Realm::Legacy => {
                    Some(auth.token.as_str())
                }
                _ => None,
            };
            if let Some(value) = credentials {
                let secret = Zeroizing::new(format!("Bearer {value}"));
                let mut h =
                    HeaderValue::from_bytes(secret.as_bytes()).map_err(|_| Failure::SessionLost)?;
                h.set_sensitive(true);
                request = request.header(AUTHORIZATION, h);
            }
            if let Call::Recovery(Operation::Change(_, _, proof)) = &call {
                let mut proof = HeaderValue::from_bytes(proof.as_bytes())
                    .map_err(|_| Failure::InvalidIdentifier)?;
                proof.set_sensitive(true);
                request = request.header("X-Security-Proof", proof);
            }
            let requires_json = route.realm == Realm::Legacy
                && matches!(
                    call,
                    Call::Topup(..)
                        | Call::Plans(..)
                        | Call::Orders(..)
                        | Call::Invite(..)
                        | Call::Notices(..)
                );
            let upload = match call {
                Call::Login(body) | Call::Verify(body) | Call::Register(body) => Some(body),
                Call::Recovery(
                    Operation::Reset(body)
                    | Operation::Proof(_, body)
                    | Operation::Change(_, body, _),
                ) => Some(body),
                Call::Tool(_, op) => op.body(),
                Call::Keys(_, op) => op.body(),
                Call::Topup(_, op) => op.body(),
                Call::Plans(_, op) => op.body(),
                Call::Orders(_, op) => op.body(),
                Call::Invite(_, op) => op.body(),
                Call::Personal(_, op) => op.body(),
                _ => None,
            };
            if let Some(body) = upload {
                let len = body.len() as u64;
                request = request
                    .header(CONTENT_TYPE, "application/json")
                    .body(HttpBody::sized(Upload { body, offset: 0 }, len));
            }
            let time_left = deadline
                .checked_duration_since(Instant::now())
                .ok_or(Failure::Timeout)?;
            let response = request.timeout(time_left).send().map_err(network)?;
            if response.status().is_redirection()
                || (requires_json
                    && response.status().is_success()
                    && !legacy_commerce_json(response.headers().get(CONTENT_TYPE)))
                || response.content_length().is_some_and(|n| n > limit as u64)
            {
                return Err(Failure::Network);
            }
            let status = response.status().as_u16();
            let body = bounded(response, limit, deadline)?;
            Ok(Response { status, body })
        }
    }

    #[test]
    fn commerce_legacy_success_requires_json_even_when_the_payload_looks_valid() {
        for content_type in ["application/json", "Application/JSON ; charset=utf-8"] {
            let header = HeaderValue::from_static(content_type);
            assert!(legacy_commerce_json(Some(&header)));
        }
        assert!(!legacy_commerce_json(None));
        for content_type in [
            "text/html",
            "application/jsonp",
            "application/json, text/html",
        ] {
            let header = HeaderValue::from_static(content_type);
            assert!(!legacy_commerce_json(Some(&header)));
        }
    }

    #[test]
    fn commerce_uses_fixed_site_paths_and_encodes_each_order_filter_once() {
        for (realm, history, page, redeem) in [
            (
                Realm::Xingmang,
                "/api/user/topup/self",
                "p",
                "/api/user/topup",
            ),
            (
                Realm::Legacy,
                "/api/v1/payment/orders/my",
                "page",
                "/api/v1/redeem",
            ),
        ] {
            let auth = Bearer {
                account: crate::AccountId::new(realm, 71).unwrap(),
                token: Zeroizing::new("synthetic-login".to_owned()),
                expires_at_ms: None,
            };
            let keyword = "单号 + &page=9#fragment";
            let op = crate::orders::Operation::List {
                account: auth.account,
                keyword,
                page: 2,
                page_size: 10,
                practice: None,
            };
            assert_eq!(op.method(), reqwest::Method::GET);
            let list = Call::Orders(&auth, op);
            let op = crate::topup::test_redeem(auth.account);
            assert_eq!(op.method(), reqwest::Method::POST);
            let write = Call::Topup(&auth, op);
            for line in [Line::Primary, Line::Direct] {
                let route = Route { realm, line };
                let url = destination(route, &list).unwrap();
                assert_eq!(url.host_str(), Some(route.host()));
                assert_eq!(url.path(), history);
                let pairs = url
                    .query_pairs()
                    .collect::<std::collections::HashMap<_, _>>();
                assert_eq!(url.query_pairs().count(), 3);
                assert_eq!(pairs[page], "2");
                assert_eq!(pairs["page_size"], "10");
                assert_eq!(pairs["keyword"], keyword);
                let target = destination(route, &write).unwrap();
                assert_eq!(target.as_str(), format!("https://{}{redeem}", route.host()));
            }
        }
    }

    #[test]
    fn pricing_has_one_https_destination_without_account_data_in_the_url() {
        let login = Bearer {
            account: crate::AccountId::new(Realm::Xingmang, 71).unwrap(),
            token: Zeroizing::new("synthetic-login".to_owned()),
            expires_at_ms: None,
        };
        let call = Call::Pricing(&login);
        for realm in [Realm::Xingmang, Realm::Legacy] {
            for line in [Line::Primary, Line::Direct] {
                let url = destination(Route { realm, line }, &call);
                if (realm, line) == (Realm::Xingmang, Line::Primary) {
                    assert_eq!(url.unwrap().as_str(), "https://xm.solov.cc/api/pricing");
                } else {
                    assert_eq!(url, Err(Failure::WrongRealm));
                }
            }
        }
    }

    #[test]
    fn chat_group_query_is_one_value_and_never_follows_a_login_across_sites() {
        let login = |realm| Bearer {
            account: crate::AccountId::new(realm, 71).unwrap(),
            token: Zeroizing::new("synthetic-login".to_owned()),
            expires_at_ms: None,
        };
        let current = login(Realm::Xingmang);
        let legacy = login(Realm::Legacy);
        let group = "图片模型 + &other=changed#fragment";
        for line in [Line::Primary, Line::Direct] {
            let route = Route {
                realm: Realm::Xingmang,
                line,
            };
            let call = Call::GroupModels(&current, group);
            let url = destination(route, &call).unwrap();
            assert_eq!(url.host_str(), Some(route.host()));
            assert_eq!(url.path(), "/api/user/models");
            assert_eq!(
                url.query_pairs().collect::<Vec<_>>(),
                [("group".into(), group.into())]
            );
            assert!(url.fragment().is_none());
            assert!(destination(route, &Call::GroupModels(&legacy, group)).is_err());
            assert!(destination(route, &Call::GroupModels(&current, "bad\nname")).is_err());
            let old = Route {
                realm: Realm::Legacy,
                line,
            };
            assert!(destination(old, &call).is_err());
            assert!(destination(old, &Call::GroupModels(&legacy, group)).is_err());
        }
    }

    #[test]
    fn address_remains_a_single_query_value_on_an_exact_https_origin() {
        let email = "a+b&x=?#@example.test";
        for line in [Line::Direct, Line::Primary] {
            let route = Route {
                realm: Realm::Xingmang,
                line,
            };
            let url = destination(route, &Call::Mail(email)).unwrap();
            assert_eq!(url.host_str(), Some(route.host()));
            assert_eq!(url.path(), "/api/verification");
            assert_eq!(
                url.query_pairs().collect::<Vec<_>>(),
                [("email".into(), email.into())]
            );
            assert!(url.fragment().is_none());
            assert!(
                destination(
                    Route {
                        realm: Realm::Legacy,
                        line
                    },
                    &Call::Mail(email)
                )
                .is_err()
            );
        }
    }

    #[test]
    fn limit_also_applies_without_content_length() {
        let later = Instant::now() + Duration::from_secs(5);
        assert_eq!(bounded(&b"body"[..], 4, later).unwrap().len(), 4);
        assert!(matches!(
            bounded(&b"extra"[..], 4, later),
            Err(Failure::Network)
        ));
        assert!(matches!(
            bounded(&b""[..], 4, Instant::now()),
            Err(Failure::Timeout)
        ));
    }
}
