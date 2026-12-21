//! A single dispatch for a payment, subscription or order operation. The
//! caller owns the domain-specific envelope and any uncertain write outcome.
use crate::{Call, Failure, installation::Installation};

pub(crate) fn request(permit: &Installation, call: Call<'_>) -> Result<String, Failure> {
    let issued = match &call {
        Call::Topup(auth, _)
        | Call::Plans(auth, _)
        | Call::Orders(auth, _)
        | Call::Invite(auth, _) => *auth,
        _ => return Err(Failure::WrongRealm),
    };
    let current = permit.authorized()?;
    // Even an identical account ID and site can belong to a different login.
    if !std::ptr::eq(issued, current.as_ref()) {
        return Err(Failure::Stale);
    }
    // Do not repeat mutations after a lost reply. The existing client keeps
    // the selected line, caps the response and rejects all redirects.
    let answer = permit.owner.request(call);
    permit.authorized()?;
    let response = answer?;
    match response.status {
        200..=299 => std::str::from_utf8(&response.body)
            .map(str::to_owned)
            .map_err(|_| Failure::Network),
        401 => Err(Failure::SessionLost),
        408 | 504 => Err(Failure::Timeout),
        429 => Err(Failure::RateLimited),
        400..=499 => Err(Failure::Restricted),
        _ => Err(Failure::Network),
    }
}

#[cfg(test)]
mod tests;
