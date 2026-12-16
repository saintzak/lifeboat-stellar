use soroban_sdk::{crypto::Hash, BytesN, Env};

use crate::types::{LifeboatError, WebAuthnSig};

const B64URL_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const MAX_CLIENT_DATA_BYTES: usize = 1024;
const WEBAUTHN_FLAG_UP: u8 = 0x01;

pub fn encode_b64url_32(input: &[u8; 32]) -> [u8; 43] {
    let mut out = [0u8; 43];
    let mut i = 0;
    let mut j = 0;
    while i < 30 {
        let b0 = input[i];
        let b1 = input[i + 1];
        let b2 = input[i + 2];
        out[j] = B64URL_ALPHABET[(b0 >> 2) as usize];
        out[j + 1] = B64URL_ALPHABET[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize];
        out[j + 2] = B64URL_ALPHABET[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize];
        out[j + 3] = B64URL_ALPHABET[(b2 & 0x3f) as usize];
        i += 3;
        j += 4;
    }
    let b0 = input[30];
    let b1 = input[31];
    out[40] = B64URL_ALPHABET[(b0 >> 2) as usize];
    out[41] = B64URL_ALPHABET[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize];
    out[42] = B64URL_ALPHABET[((b1 & 0x0f) << 2) as usize];
    out
}

fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || haystack.len() < needle.len() {
        return false;
    }
    haystack.windows(needle.len()).any(|w| w == needle)
}

pub fn verify_webauthn(
    env: &Env,
    stored_pubkey: &BytesN<65>,
    signature_payload: &Hash<32>,
    sig: &WebAuthnSig,
) -> Result<(), LifeboatError> {
    if sig.authenticator_data.len() < 37 {
        return Err(LifeboatError::WebAuthnAuthDataTooShort);
    }
    let flags = sig
        .authenticator_data
        .get(32)
        .ok_or(LifeboatError::WebAuthnAuthDataTooShort)?;
    if (flags & WEBAUTHN_FLAG_UP) == 0 {
        return Err(LifeboatError::WebAuthnUserNotPresent);
    }

    let cd_len = sig.client_data_json.len() as usize;
    if cd_len < 57 || cd_len > MAX_CLIENT_DATA_BYTES {
        return Err(LifeboatError::WebAuthnChallengeMismatch);
    }
    let mut cd_buf = [0u8; MAX_CLIENT_DATA_BYTES];
    sig.client_data_json.copy_into_slice(&mut cd_buf[..cd_len]);
    let cd_slice = &cd_buf[..cd_len];

    // Enforce authentication ceremony type so registration assertions cannot be replayed.
    if !contains_subslice(cd_slice, b"\"type\":\"webauthn.get\"") {
        return Err(LifeboatError::WebAuthnChallengeMismatch);
    }

    let challenge_b64 = encode_b64url_32(&signature_payload.to_array());
    let mut needle = [0u8; 57];
    needle[..13].copy_from_slice(b"\"challenge\":\"");
    needle[13..56].copy_from_slice(&challenge_b64);
    needle[56] = b'"';
    if !contains_subslice(cd_slice, &needle) {
        return Err(LifeboatError::WebAuthnChallengeMismatch);
    }

    let cd_hash = env.crypto().sha256(&sig.client_data_json);
    let mut signed_msg = sig.authenticator_data.clone();
    signed_msg.extend_from_array(&cd_hash.to_array());
    let digest = env.crypto().sha256(&signed_msg);

    env.crypto()
        .secp256r1_verify(stored_pubkey, &digest, &sig.signature);
    Ok(())
}
