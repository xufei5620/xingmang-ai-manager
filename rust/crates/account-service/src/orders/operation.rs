use crate::{AccountId, Failure, Realm, checkout, provision::decode::label};
use std::borrow::Cow;

pub(crate) enum Operation<'a> {
    List {
        account: AccountId,
        keyword: &'a str,
        page: u64,
        page_size: u64,
        #[cfg(any(test, feature = "sample"))]
        practice: Option<&'a super::State>,
    },
    Verify {
        account: AccountId,
        trade_no: &'a str,
        #[cfg(any(test, feature = "sample"))]
        practice: Option<&'a super::State>,
    },
}

impl Operation<'_> {
    pub(crate) fn path(&self, realm: Realm, auth: AccountId) -> Result<Cow<'static, str>, Failure> {
        let (Self::List { account, .. } | Self::Verify { account, .. }) = self;
        if *account != auth || auth.realm() != realm {
            return Err(Failure::WrongRealm);
        }
        Ok(Cow::Borrowed(match self {
            Self::List {
                keyword,
                page,
                page_size,
                ..
            } => {
                if !(1..=1_000_000).contains(page)
                    || !(1..=100).contains(page_size)
                    || (!keyword.is_empty() && (!label(keyword, 128) || keyword.trim() != *keyword))
                {
                    return Err(Failure::InvalidIdentifier);
                }
                match realm {
                    Realm::Xingmang => "/api/user/topup/self",
                    Realm::Legacy => "/api/v1/payment/orders/my",
                }
            }
            Self::Verify { trade_no, .. } => {
                if realm != Realm::Legacy {
                    return Err(Failure::WrongRealm);
                }
                if !checkout::valid_legacy_trade_no(trade_no) {
                    return Err(Failure::InvalidIdentifier);
                }
                "/api/v1/payment/orders/verify"
            }
        }))
    }

    #[cfg(any(test, feature = "https"))]
    pub(crate) fn query(&self) -> Vec<(&'static str, String)> {
        let Self::List {
            account,
            keyword,
            page,
            page_size,
            ..
        } = self
        else {
            return vec![];
        };
        let page_key = if account.realm() == Realm::Xingmang {
            "p"
        } else {
            "page"
        };
        let mut params = vec![
            (page_key, page.to_string()),
            ("page_size", page_size.to_string()),
        ];
        if !keyword.is_empty() {
            params.push(("keyword", (*keyword).to_owned()));
        }
        params
    }

    #[cfg(feature = "https")]
    pub(crate) fn method(&self) -> reqwest::Method {
        match self {
            Self::List { .. } => reqwest::Method::GET,
            Self::Verify { .. } => reqwest::Method::POST,
        }
    }

    #[cfg(feature = "https")]
    pub(crate) fn body(self) -> Option<crate::Body> {
        match self {
            Self::List { .. } => None,
            Self::Verify { trade_no, .. } => {
                // Path validation accepts only short, ASCII order identifiers.
                let body = serde_json::json!({"out_trade_no": trade_no});
                Some(crate::Body::new(body.to_string().into_bytes()))
            }
        }
    }
}
