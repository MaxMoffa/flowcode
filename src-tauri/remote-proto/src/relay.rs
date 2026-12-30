//! A relay server of the user's own, as the settings link and the messages carry it: `flowcode://relay?t=<base64url(JSON)>`.

use data_encoding::BASE64URL_NOPAD;
use serde::{Deserialize, Serialize};

const PREFIX: &str = "flowcode://relay?t=";

fn yes() -> bool {
    true
}

/// How to reach a self-hosted iroh relay.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct RelaySpec {
    pub url: String,
    /// The access token the relay asks for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    /// Whether it also answers address discovery on UDP 7842 (not behind a plain HTTP proxy).
    #[serde(default = "yes")]
    pub udp: bool,
}

/// Without the token, so a stray `{:?}` cannot leak it.
impl std::fmt::Debug for RelaySpec {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelaySpec").field("url", &self.url).field("token", &self.token.as_ref().map(|_| "...")).field("udp", &self.udp).finish()
    }
}

impl RelaySpec {
    pub fn encode(&self) -> String {
        let json = serde_json::to_vec(self).unwrap_or_default();
        format!("{PREFIX}{}", BASE64URL_NOPAD.encode(&json))
    }

    /// Reads a relay link, or a bare `https://` address (a relay open to everyone).
    pub fn parse(text: &str) -> Option<RelaySpec> {
        let text = text.trim();
        if text.starts_with("https://") || text.starts_with("http://") {
            return Some(RelaySpec { url: text.to_string(), token: None, udp: true });
        }
        let json = BASE64URL_NOPAD.decode(text.strip_prefix(PREFIX)?.as_bytes()).ok()?;
        serde_json::from_slice(&json).ok()
    }

    /// Tells two specs apart without revealing the token.
    pub fn fingerprint(&self) -> String {
        use sha2::{Digest, Sha256};
        let hash = Sha256::digest(serde_json::to_vec(self).unwrap_or_default());
        data_encoding::HEXLOWER.encode(&hash[..8])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_round_trip_and_bare_addresses_are_accepted() {
        let spec = RelaySpec { url: "https://relay.example.org".into(), token: Some("secret".into()), udp: false };
        assert_eq!(RelaySpec::parse(&format!(" {}\n", spec.encode())), Some(spec.clone()));
        assert_eq!(RelaySpec::parse("https://r.example").unwrap().token, None);
        assert_eq!(RelaySpec::parse("flowcode://pair?t=abc"), None);
        assert_eq!(RelaySpec::parse("relay.example.org"), None);
        assert!(!format!("{spec:?}").contains("secret"));
        assert_ne!(spec.fingerprint(), RelaySpec { token: Some("other".into()), ..spec.clone() }.fingerprint());
    }

    #[test]
    fn udp_defaults_to_on() {
        assert!(serde_json::from_str::<RelaySpec>(r#"{"url":"https://r"}"#).unwrap().udp);
    }
}
