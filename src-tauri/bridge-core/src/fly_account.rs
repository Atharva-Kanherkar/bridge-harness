//! The person's Fly.io token, for the machines Bridge makes on their account.
//! It can spend their money, so like the Bridge account's token its only
//! reader is the app itself: `bridged`'s Keychain helper does not serve it.

use crate::{account_secrets::keychain, BridgeError};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

pub const KEYCHAIN_SERVICE: &str = "dev.bridge.deck.fly";
const ITEM: &str = "account";

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FlyAccount {
    /// The organization the token is for.
    pub org: String,
    pub token: String,
}

pub fn save(account: &FlyAccount) -> Result<(), BridgeError> {
    let value = Zeroizing::new(serde_json::to_string(account).map_err(|error| BridgeError::Invalid(error.to_string()))?);
    // Replacing in place needs the old item's access list to name this
    // binary; a delete does not.
    keychain::delete(KEYCHAIN_SERVICE, ITEM).ok();
    keychain::save(KEYCHAIN_SERVICE, ITEM, &value)
}

pub fn delete() -> Result<(), BridgeError> {
    keychain::delete(KEYCHAIN_SERVICE, ITEM)
}

pub fn read() -> Option<FlyAccount> {
    serde_json::from_str(&stored()?).ok()
}

#[cfg(all(target_os = "macos", not(test)))]
fn stored() -> Option<Zeroizing<String>> {
    crate::provider_usage::credentials::keychain_in_process(KEYCHAIN_SERVICE, ITEM)
        .ok()
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .map(Zeroizing::new)
}

#[cfg(not(all(target_os = "macos", not(test))))]
fn stored() -> Option<Zeroizing<String>> {
    keychain::read(KEYCHAIN_SERVICE, ITEM).ok().flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_account_is_kept_replaced_and_forgotten() {
        assert!(read().is_none());
        for token in ["FlyV1 one", "FlyV1 two"] {
            let account = FlyAccount { org: "personal".into(), token: token.into() };
            save(&account).unwrap();
            assert!(read() == Some(account));
        }
        delete().unwrap();
        assert!(read().is_none());
    }
}
