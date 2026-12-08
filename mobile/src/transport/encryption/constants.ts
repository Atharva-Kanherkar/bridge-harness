// The phone link contract's constants. Each mirrors the Rust crate
// src-tauri/bridge-phone-link; the golden vectors keep the two in step.

/** Names the protocol in every handshake context and transcript. */
export const PHONE_LINK_PROTOCOL = 'bridge-phone-link'

/** Pairing offer, handshake and frame format version. The SwiftUI app's link was version 1. */
export const LINK_VERSION = 2

/** The phone API this app speaks. Bump only for breaking changes. */
export const PHONE_API_VERSION = 1

/** The oldest Mac phone API this app still works with. */
export const MIN_MAC_API_VERSION = 1

/** Every text message before the session is keyed, and the sealed sign-in. */
export const MAX_HANDSHAKE_TEXT_BYTES = 4096

export const MAX_DEVICE_NAME_CHARS = 100
