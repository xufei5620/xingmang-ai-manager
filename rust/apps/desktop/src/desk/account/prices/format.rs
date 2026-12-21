//! The service has applied account/group ratios. Never multiply displayed prices again.
use super::PriceKind;

fn money(value: f64) -> String {
    if !(0.0..=10_000.0).contains(&value) {
        return "—".into();
    }
    if value > 0.0 && value < 0.000001 {
        return "< $0.000001".into();
    }
    // The service normalizes to ten decimals. Round half-up to six decimals
    // before grouping thousands, including carry across the decimal point.
    let micros = ((value * 10_000_000_000.).round() as u64 + 5_000) / 10_000;
    let whole = micros / 1_000_000;
    let whole = if whole < 1_000 {
        whole.to_string()
    } else {
        format!("{},{:03}", whole / 1_000, whole % 1_000)
    };
    let decimal = format!("{:06}", micros % 1_000_000);
    let precision = decimal.trim_end_matches('0').len().max(2);
    format!("${whole}.{}", &decimal[..precision])
}

pub(super) fn cells(kind: PriceKind) -> (String, String) {
    match kind {
        PriceKind::Token { input, output } => (money(input), money(output)),
        PriceKind::Call { per_call } => (format!("{} / 次", money(per_call)), "—".into()),
        PriceKind::Tiered => ("分档计价".into(), "—".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prices_keep_two_to_six_digits_and_distinguish_tiny_prices_from_zero() {
        for (value, text) in [
            (0., "$0.00"),
            (1e-8, "< $0.000001"),
            (1e-6, "$0.000001"),
            (0.075, "$0.075"),
            (1.2345675, "$1.234568"),
            (999.9999995, "$1,000.00"),
            (10_000., "$10,000.00"),
            (f64::NAN, "—"),
            (f64::INFINITY, "—"),
            (-1., "—"),
        ] {
            assert_eq!(money(value), text);
        }
    }

    #[test]
    fn charges_keep_their_original_units() {
        assert_eq!(
            cells(PriceKind::Token {
                input: 1.25,
                output: 10.0
            }),
            ("$1.25".into(), "$10.00".into())
        );
        assert_eq!(
            cells(PriceKind::Call { per_call: 0.04 }),
            ("$0.04 / 次".into(), "—".into())
        );
        assert_eq!(cells(PriceKind::Tiered), ("分档计价".into(), "—".into()));
    }
}
