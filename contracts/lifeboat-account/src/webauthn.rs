use lifeboat_types::{LifeboatError, OptionalBytes32, PasskeySignerV2, WebAuthnSig};
use soroban_sdk::crypto::Hash;
use soroban_sdk::Env;

const B64URL_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const MAX_CLIENT_DATA_BYTES: usize = 1024;
const WEBAUTHN_FLAG_UP: u8 = 0x01;
const WEBAUTHN_FLAG_UV: u8 = 0x04;
const CLIENT_DATA_PREFIX: &[u8; 36] = b"{\"type\":\"webauthn.get\",\"challenge\":\"";
const CLIENT_DATA_ORIGIN_KEY: &[u8; 12] = b"\",\"origin\":\"";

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

pub fn verify_webauthn(
    env: &Env,
    stored_passkey: &PasskeySignerV2,
    signature_payload: &Hash<32>,
    sig: &WebAuthnSig,
) -> Result<u32, LifeboatError> {
    if sig.authenticator_data.len() < 37 {
        return Err(LifeboatError::WebAuthnAuthDataTooShort);
    }

    if let OptionalBytes32::Some(expected_rp) = &stored_passkey.rp_id_hash {
        let mut actual_rp = [0u8; 32];
        sig.authenticator_data.slice(0..32).copy_into_slice(&mut actual_rp);
        if actual_rp != expected_rp.to_array() {
            return Err(LifeboatError::WebAuthnRpIdMismatch);
        }
    }

    let flags = sig
        .authenticator_data
        .get(32)
        .ok_or(LifeboatError::WebAuthnAuthDataTooShort)?;
    if (flags & WEBAUTHN_FLAG_UP) == 0 {
        return Err(LifeboatError::WebAuthnUserNotPresent);
    }
    if stored_passkey.require_uv && (flags & WEBAUTHN_FLAG_UV) == 0 {
        return Err(LifeboatError::WebAuthnUserNotVerified);
    }

    let mut count_bytes = [0u8; 4];
    sig.authenticator_data
        .slice(33..37)
        .copy_into_slice(&mut count_bytes);
    let incoming_sign_count = u32::from_be_bytes(count_bytes);
    if stored_passkey.sign_count > 0 && incoming_sign_count <= stored_passkey.sign_count {
        return Err(LifeboatError::PasskeyCloneSuspected);
    }
    let next_sign_count = if incoming_sign_count > stored_passkey.sign_count {
        incoming_sign_count
    } else {
        stored_passkey.sign_count
    };

    // Strict W3C WebAuthn L3 JSON prefix verification: prevents JSON field injection before "type"/"challenge".
    let cd_len = sig.client_data_json.len() as usize;
    if cd_len < 93 || cd_len > MAX_CLIENT_DATA_BYTES {
        return Err(LifeboatError::WebAuthnChallengeMismatch);
    }
    let mut cd_buf = [0u8; MAX_CLIENT_DATA_BYTES];
    sig.client_data_json.copy_into_slice(&mut cd_buf[..cd_len]);
    let cd_slice = &cd_buf[..cd_len];

    let expected_challenge = encode_b64url_32(&signature_payload.to_array());
    if &cd_slice[0..36] != CLIENT_DATA_PREFIX
        || &cd_slice[36..79] != &expected_challenge
        || &cd_slice[79..91] != CLIENT_DATA_ORIGIN_KEY
    {
        return Err(LifeboatError::WebAuthnChallengeMismatch);
    }

    let cd_hash = env.crypto().sha256(&sig.client_data_json);
    let mut signed_msg = sig.authenticator_data.clone();
    signed_msg.extend_from_array(&cd_hash.to_array());
    let digest = env.crypto().sha256(&signed_msg);

    env.crypto()
        .secp256r1_verify(&stored_passkey.pubkey, &digest, &sig.signature);
    Ok(next_sign_count)
}
