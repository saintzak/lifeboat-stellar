#![no_std]
use soroban_sdk::{contract, contracterror, contractimpl, Bytes, BytesN, Env};

const MAX_CONTEXT_BYTES: u32 = 255;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum VerifierError {
    ContextTooLong = 1,
}

/// Stateless NIST FIPS 204 ML-DSA verifier wrapping Stellar Protocol 30 host functions.
#[contract]
pub struct MldsaVerifier;

#[contractimpl]
impl MldsaVerifier {
    pub fn version(_env: Env) -> u32 {
        1
    }

    pub fn verify_44(
        env: Env,
        public_key: BytesN<1312>,
        message: Bytes,
        signature: BytesN<2420>,
        context: Bytes,
    ) -> Result<bool, VerifierError> {
        if context.len() > MAX_CONTEXT_BYTES {
            return Err(VerifierError::ContextTooLong);
        }
        env.crypto()
            .ml_dsa_44_verify(&public_key, &message, &signature, &context);
        Ok(true)
    }

    pub fn verify_65(
        env: Env,
        public_key: BytesN<1952>,
        message: Bytes,
        signature: BytesN<3309>,
        context: Bytes,
    ) -> Result<bool, VerifierError> {
        if context.len() > MAX_CONTEXT_BYTES {
            return Err(VerifierError::ContextTooLong);
        }
        env.crypto()
            .ml_dsa_65_verify(&public_key, &message, &signature, &context);
        Ok(true)
    }

    pub fn verify_87(
        env: Env,
        public_key: BytesN<2592>,
        message: Bytes,
        signature: BytesN<4627>,
        context: Bytes,
    ) -> Result<bool, VerifierError> {
        if context.len() > MAX_CONTEXT_BYTES {
            return Err(VerifierError::ContextTooLong);
        }
        env.crypto()
            .ml_dsa_87_verify(&public_key, &message, &signature, &context);
        Ok(true)
    }
}

#[cfg(test)]
mod test {
    extern crate std;
    use super::*;
    use soroban_sdk::{testutils::EnvTestConfig, Bytes, BytesN, Env};

    fn test_env() -> Env {
        Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        })
    }

    fn load_vectors() -> serde_json::Value {
        serde_json::from_str(include_str!("../tests/vectors.json")).expect("valid vectors.json")
    }

    fn dec(v: &serde_json::Value, key: &str) -> std::vec::Vec<u8> {
        hex::decode(v[key].as_str().expect("hex field")).expect("valid hex")
    }

    #[test]
    fn verifies_all_three_nist_parameter_sets_from_noble() {
        let all = load_vectors();
        let env = test_env();
        let id = env.register(MldsaVerifier, ());
        let client = MldsaVerifierClient::new(&env, &id);
        assert_eq!(client.version(), 1);

        let d44 = &all["dsa44"];
        let pk44: BytesN<1312> = BytesN::from_array(&env, dec(d44, "pkHex").as_slice().try_into().unwrap());
        let sig44: BytesN<2420> = BytesN::from_array(&env, dec(d44, "sigHex").as_slice().try_into().unwrap());
        let msg44 = Bytes::from_slice(&env, &dec(d44, "msgHex"));
        let ctx44 = Bytes::from_slice(&env, &dec(d44, "ctxHex"));
        assert!(client.verify_44(&pk44, &msg44, &sig44, &ctx44));

        let d65 = &all["dsa65"];
        let pk65: BytesN<1952> = BytesN::from_array(&env, dec(d65, "pkHex").as_slice().try_into().unwrap());
        let sig65: BytesN<3309> = BytesN::from_array(&env, dec(d65, "sigHex").as_slice().try_into().unwrap());
        let msg65 = Bytes::from_slice(&env, &dec(d65, "msgHex"));
        let ctx65 = Bytes::from_slice(&env, &dec(d65, "ctxHex"));
        assert!(client.verify_65(&pk65, &msg65, &sig65, &ctx65));

        let d87 = &all["dsa87"];
        let pk87: BytesN<2592> = BytesN::from_array(&env, dec(d87, "pkHex").as_slice().try_into().unwrap());
        let sig87: BytesN<4627> = BytesN::from_array(&env, dec(d87, "sigHex").as_slice().try_into().unwrap());
        let msg87 = Bytes::from_slice(&env, &dec(d87, "msgHex"));
        let ctx87 = Bytes::from_slice(&env, &dec(d87, "ctxHex"));
        assert!(client.verify_87(&pk87, &msg87, &sig87, &ctx87));
    }

    #[test]
    fn rejects_mutated_sig_pubkey_message_context_and_oversized_context() {
        let all = load_vectors();
        let d65 = &all["dsa65"];
        let pk_raw = dec(d65, "pkHex");
        let msg_raw = dec(d65, "msgHex");
        let sig_raw = dec(d65, "sigHex");
        let ctx_raw = dec(d65, "ctxHex");

        let env = test_env();
        let id = env.register(MldsaVerifier, ());
        let client = MldsaVerifierClient::new(&env, &id);

        let pk: BytesN<1952> = BytesN::from_array(&env, pk_raw.as_slice().try_into().unwrap());
        let sig: BytesN<3309> = BytesN::from_array(&env, sig_raw.as_slice().try_into().unwrap());
        let msg = Bytes::from_slice(&env, &msg_raw);
        let ctx = Bytes::from_slice(&env, &ctx_raw);

        // Mutated signature
        let mut bad_sig_raw = sig_raw.clone();
        bad_sig_raw[42] ^= 0x80;
        let bad_sig: BytesN<3309> = BytesN::from_array(&env, bad_sig_raw.as_slice().try_into().unwrap());
        assert!(client.try_verify_65(&pk, &msg, &bad_sig, &ctx).is_err());

        // Mutated public key
        let mut bad_pk_raw = pk_raw.clone();
        bad_pk_raw[10] ^= 0x01;
        let bad_pk: BytesN<1952> = BytesN::from_array(&env, bad_pk_raw.as_slice().try_into().unwrap());
        assert!(client.try_verify_65(&bad_pk, &msg, &sig, &ctx).is_err());

        // Mutated message
        let mut bad_msg_raw = msg_raw.clone();
        bad_msg_raw[0] ^= 0x01;
        let bad_msg = Bytes::from_slice(&env, &bad_msg_raw);
        assert!(client.try_verify_65(&pk, &bad_msg, &sig, &ctx).is_err());

        // Wrong context
        let wrong_ctx = Bytes::from_slice(&env, b"wrong:context");
        assert!(client.try_verify_65(&pk, &msg, &sig, &wrong_ctx).is_err());

        // Context exceeding FIPS 204 255-byte limit returns contract error
        let long_ctx = Bytes::from_slice(&env, &[0x41u8; 256]);
        assert_eq!(
            client.try_verify_65(&pk, &msg, &sig, &long_ctx),
            Err(Ok(VerifierError::ContextTooLong))
        );
    }
}
