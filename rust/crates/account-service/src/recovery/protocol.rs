//! Decode only the expected object envelopes. Never pass response text,
//! server descriptions, email addresses or credentials into error messages.
use super::{Error, Secret, now};
use crate::{Bearer, Body, Call, Client, Failure, Realm, Response, encode};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use xingmang_account_core::is_email;

const SCOPE: &str = "account.password.change";

pub(crate) enum Operation<'a> {
    Mail(&'a str),
    Reset(Body),
    Proof(&'a Bearer, Body),
    Change(&'a Bearer, Body, &'a str),
}

impl Operation<'_> {
    pub(crate) fn path(&self) -> Result<&'static str, Failure> {
        if let Self::Proof(auth, _) | Self::Change(auth, ..) = self
            && auth.account.realm() != Realm::Xingmang
        {
            return Err(Failure::WrongRealm);
        }
        Ok(match self {
            Self::Mail(_) => "/api/reset_password",
            Self::Reset(_) => "/api/user/reset",
            Self::Proof(..) => "/api/verify",
            Self::Change(..) => "/api/user/self",
        })
    }

    pub(crate) fn validate(&self) -> Result<(), Failure> {
        if let Self::Proof(auth, _) | Self::Change(auth, ..) = self
            && (!opaque(&auth.token) || auth.expires_at_ms.is_some_and(|end| end <= now()))
        {
            return Err(Failure::SessionLost);
        }
        match self {
            Self::Mail(value)
                if !is_email(value) || value.len() > 320 || value.chars().any(char::is_control) =>
            {
                Err(Failure::InvalidRecoveryEmail)
            }
            Self::Change(_, _, proof) if !opaque(proof) => Err(Failure::InvalidIdentifier),
            Self::Reset(body) | Self::Proof(_, body) | Self::Change(_, body, _)
                if body.is_empty() || body.len() > 64 * 1024 =>
            {
                Err(Failure::InvalidIdentifier)
            }
            _ => Ok(()),
        }
    }
}

fn opaque(value: &str) -> bool {
    (1..=8192).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_graphic())
}

#[derive(Deserialize)]
struct Envelope<'a> {
    success: bool,
    code: Option<&'a str>,
    #[serde(borrow)]
    message_key: Option<&'a RawValue>,
    #[serde(borrow)]
    message: Option<&'a RawValue>,
    #[serde(borrow)]
    data: Option<&'a RawValue>,
}

fn envelope(res: &Response) -> Option<Envelope<'_>> {
    if res.body.iter().find(|c| !c.is_ascii_whitespace()) != Some(&b'{') {
        return None;
    }
    serde_json::from_slice(&res.body).ok()
}

fn text(raw: &RawValue) -> Option<Secret> {
    serde_json::from_str(raw.get()).ok().map(Secret::new)
}

fn rejection(status: u16, reply: Option<&Envelope<'_>>, default: Failure) -> Failure {
    if status == 429 {
        return Failure::RateLimited;
    }
    if matches!(status, 408 | 504) {
        return Failure::Timeout;
    }
    if status >= 500 {
        return Failure::Network;
    }
    let Some(reply) = reply else {
        return Failure::Network;
    };
    match reply.code {
        Some("SECURITY_VERIFICATION_FAILED" | "CURRENT_PASSWORD_INVALID") => {
            return Failure::Credentials;
        }
        Some("SECURITY_PROOF_METHOD_MISMATCH" | "SECURITY_PROOF_REQUIRED") => {
            return Failure::WebsiteRequired;
        }
        _ => {}
    }
    for mut message in [reply.message_key, reply.message]
        .into_iter()
        .flatten()
        .filter_map(text)
    {
        message.make_ascii_lowercase();
        if ["turnstile", "captcha", "人机验证", "人機驗證"]
            .iter()
            .any(|s| message.contains(s))
        {
            return Failure::WebsiteRequired;
        }
        if [
            "too many requests",
            "rate limit",
            "too frequent",
            "操作频繁",
            "过于频繁",
            "限流",
        ]
        .iter()
        .any(|s| message.contains(s))
        {
            return Failure::RateLimited;
        }
    }
    default
}

fn accepted(status: u16, reply: &Envelope<'_>) -> bool {
    (200..300).contains(&status) && reply.success && reply.code.is_none()
}

pub(super) fn mail(res: Response) -> Result<(), Failure> {
    let reply = envelope(&res);
    if reply.as_ref().is_some_and(|r| accepted(res.status, r)) {
        Ok(())
    } else {
        Err(rejection(res.status, reply.as_ref(), Failure::MailRejected))
    }
}

pub(super) fn reset(owner: &Client, email: &str, token: &str) -> Result<Secret, Error> {
    #[derive(Serialize)]
    struct Reset<'a> {
        email: &'a str,
        token: &'a str,
    }
    let body = encode(&Reset { email, token }).map_err(Error::Service)?;
    let res = owner
        .request(Call::Recovery(Operation::Reset(body)))
        .map_err(|_| Error::Unconfirmed)?;
    let reply = envelope(&res);
    if res.status == 429 {
        return Err(Error::Service(Failure::RateLimited));
    }
    let reply = reply.ok_or(Error::Unconfirmed)?;
    if accepted(res.status, &reply) {
        return reply
            .data
            .and_then(text)
            .filter(|pass| {
                !pass.trim().is_empty()
                    && pass.encode_utf16().count() <= 256
                    && !pass.chars().any(char::is_control)
            })
            .ok_or(Error::Unconfirmed);
    }
    if reply.success || res.status >= 500 || res.status == 408 {
        return Err(Error::Unconfirmed);
    }
    match rejection(res.status, Some(&reply), Failure::Unknown) {
        Failure::Unknown => Err(Error::Rejected),
        reason => Err(Error::Service(reason)),
    }
}

#[derive(Deserialize)]
struct Proof<'a> {
    proof_token: crate::reply::PrivateText,
    method: Option<&'a str>,
    scope: Option<&'a str>,
    expires_at: Option<u64>,
}

fn verify(owner: &Client, auth: &Bearer, password: &str) -> Result<Secret, Failure> {
    #[derive(Serialize)]
    struct Check<'a> {
        method: &'a str,
        scope: &'a str,
        password: &'a str,
    }
    let body = encode(&Check {
        method: "password",
        scope: SCOPE,
        password,
    })?;
    let res = owner.request(Call::Recovery(Operation::Proof(auth, body)))?;
    let reply = envelope(&res);
    let Some(data) = reply
        .as_ref()
        .filter(|r| accepted(res.status, r))
        .and_then(|r| r.data)
    else {
        return Err(rejection(res.status, reply.as_ref(), Failure::Unknown));
    };
    let proof: Proof<'_> = object(data).ok_or(Failure::Network)?;
    if proof.method.is_some_and(|v| v != "password")
        || proof.scope.is_some_and(|v| v != SCOPE)
        || proof
            .expires_at
            .is_some_and(|v| v.saturating_mul(1000) <= now())
    {
        return Err(Failure::WebsiteRequired);
    }
    proof.proof_token.opaque(8192).ok_or(Failure::Network)
}

fn object<'a, T: Deserialize<'a>>(raw: &'a RawValue) -> Option<T> {
    if !raw.get().starts_with('{') {
        return None;
    }
    serde_json::from_str(raw.get()).ok()
}

pub(crate) enum Change {
    Confirmed(Option<Bearer>),
    Refused(Failure),
    Unconfirmed,
}

pub(crate) fn change(
    owner: &Client,
    auth: &Bearer,
    original_password: &str,
    password: &str,
) -> Change {
    #[derive(Serialize)]
    struct Update<'a> {
        original_password: &'a str,
        password: &'a str,
    }
    let body = match encode(&Update {
        original_password,
        password,
    }) {
        Ok(body) => body,
        Err(reason) => return Change::Refused(reason),
    };
    let proof = match verify(owner, auth, original_password) {
        Ok(proof) => proof,
        Err(reason) => return Change::Refused(reason),
    };
    let res = match owner.request(Call::Recovery(Operation::Change(auth, body, &proof))) {
        Ok(response) => response,
        Err(_) => return Change::Unconfirmed,
    };
    // AUTH_* can also occur when the server refreshes the session *after*
    // storing a new password. No timeout, 5xx, or malformed success may be
    // interpreted as permission to keep using the temporary password.
    let reply = envelope(&res);
    match reply.as_ref() {
        Some(r) if accepted(res.status, r) => {
            Change::Confirmed(r.data.and_then(|data| rotation(auth, data)))
        }
        Some(r)
            if !r.success
                && res.status < 500
                && res.status != 408
                && !r.code.is_some_and(|code| code.starts_with("AUTH_")) =>
        {
            Change::Refused(rejection(res.status, Some(r), Failure::Unknown))
        }
        None if res.status == 429 => Change::Refused(Failure::RateLimited),
        _ => Change::Unconfirmed,
    }
}

fn rotation(auth: &Bearer, data: &RawValue) -> Option<Bearer> {
    #[derive(Deserialize)]
    struct Rotation<'a> {
        access_token: crate::reply::PrivateText,
        token_type: Option<&'a str>,
        access_expires_at: Option<crate::reply::Expiry>,
    }
    let rotation: Rotation<'_> = object(data)?;
    if rotation
        .token_type
        .is_some_and(|kind| !kind.eq_ignore_ascii_case("bearer"))
    {
        return None;
    }
    let expires_at_ms = rotation
        .access_expires_at
        .map(crate::reply::Expiry::millis)
        .transpose()
        .ok()?;
    Some(Bearer {
        account: auth.account,
        token: rotation.access_token.opaque(8192)?,
        expires_at_ms,
    })
}

#[cfg(any(feature = "sample", test))]
pub(crate) fn sample(op: Operation<'_>) -> Result<String, Failure> {
    Ok(match op {
        Operation::Mail("preview@example.test") => r#"{"success":true}"#,
        Operation::Reset(body) => {
            #[derive(Deserialize)]
            struct Exercise<'a> { email: &'a str, token: &'a str }
            if serde_json::from_slice::<Exercise<'_>>(&body)
                .is_ok_and(|form| form.email == "preview@example.test" && form.token == "sample-reset") {
                r#"{"success":true,"data":"sample-temporary"}"#
            } else {
                r#"{"success":false}"#
            }
        }
        Operation::Proof(auth, _) if auth.account.user_id() == 71 =>
            r#"{"success":true,"data":{"method":"password","scope":"account.password.change","proof_token":"sample-only"}}"#,
        Operation::Change(auth, _, "sample-only") if auth.account.user_id() == 71 =>
            r#"{"success":true,"data":{"access_token":"local-example"}}"#,
        _ => return Err(Failure::Offline),
    }.to_owned())
}
