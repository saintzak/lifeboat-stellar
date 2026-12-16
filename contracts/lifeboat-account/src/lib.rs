#![no_std]
mod allowance;
mod lifeboat;
mod policy;
mod recovery;
pub mod types {
    pub use lifeboat_types::*;
}
mod webauthn;

use allowance::{rolling_spent, sync_tracker};
use lifeboat::{validate_sweep_tokens};
use policy::{classify_auth_contexts, AuthRequirement};
use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contractimpl,
    crypto::Hash,
    Address, Bytes, BytesN, Env, Vec,
};
use types::{
    pq_key_digest, validate_passkey_signer, validate_policy_config, AccountStatusV2, DataKey,
    LifeboatError, LifeboatPendingState, LifeboatSignatureV2, PasskeyAuth, PasskeySignerV2,
    PolicyConfigV2, PqAuthV2, PqPublicKeyV2, RecoveryStateV2, RollingSpendTracker, AUTH_CONTEXT,
    INSTANCE_TTL_EXTEND_TO, INSTANCE_TTL_THRESHOLD,
};
use webauthn::verify_webauthn;

#[contract]
pub struct LifeboatAccount;

fn extend_ttl(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND_TO);
}

fn require_passkey(
    env: &Env,
    stored_passkey: &PasskeySignerV2,
    signature_payload: &Hash<32>,
    auth: &PasskeyAuth,
) -> Result<u32, LifeboatError> {
    match auth {
        PasskeyAuth::None => Err(LifeboatError::MissingPasskeySig),
        PasskeyAuth::WebAuthn(sig) => {
            verify_webauthn(env, stored_passkey, signature_payload, sig)
        }
    }
}

fn verify_pq(
    env: &Env,
    stored_pq: &PqPublicKeyV2,
    signature_payload: &Hash<32>,
    auth: &PqAuthV2,
    missing_err: LifeboatError,
) -> Result<(), LifeboatError> {
    let msg = Bytes::from_array(env, &signature_payload.to_array());
    let ctx = Bytes::from_slice(env, AUTH_CONTEXT);
    match (stored_pq, auth) {
        (_, PqAuthV2::None) => Err(missing_err),
        (PqPublicKeyV2::Dsa44(pk), PqAuthV2::Dsa44(s)) => {
            env.crypto().ml_dsa_44_verify(pk, &msg, s, &ctx);
            Ok(())
        }
        (PqPublicKeyV2::Dsa65(pk), PqAuthV2::Dsa65(s)) => {
            env.crypto().ml_dsa_65_verify(pk, &msg, s, &ctx);
            Ok(())
        }
        (PqPublicKeyV2::Dsa87(pk), PqAuthV2::Dsa87(s)) => {
            env.crypto().ml_dsa_87_verify(pk, &msg, s, &ctx);
            Ok(())
        }
        _ => Err(LifeboatError::PqTierMismatch),
    }
}

fn update_passkey_sign_count(env: &Env, passkey: &mut PasskeySignerV2, next_count: u32) {
    if next_count > passkey.sign_count {
        passkey.sign_count = next_count;
        env.storage().instance().set(&DataKey::Passkey, passkey);
    }
}

#[contractimpl]
impl LifeboatAccount {
    pub fn __constructor(
        env: Env,
        passkey: PasskeySignerV2,
        pq_key: PqPublicKeyV2,
        policy: PolicyConfigV2,
        lifeboat_address: Address,
        sweep_tokens: Vec<Address>,
    ) -> Result<(), LifeboatError> {
        validate_passkey_signer(&passkey)?;
        let bucket_secs = validate_policy_config(&policy)?;
        if lifeboat_address == env.current_contract_address() {
            return Err(LifeboatError::InvalidLifeboatAddress);
        }
        let clean_sweep = validate_sweep_tokens(&sweep_tokens)?;
        let (_, pq_sha256) = pq_key_digest(&env, &pq_key);
        let now = env.ledger().timestamp();
        let tracker = allowance::empty_tracker(&env, bucket_secs, now);

        let st = env.storage().instance();
        st.set(&DataKey::Passkey, &passkey);
        st.set(&DataKey::PqKey, &pq_key);
        st.set(&DataKey::PqSha256, &pq_sha256);
        st.set(&DataKey::Policy, &policy);
        st.set(&DataKey::SpendTracker, &tracker);
        st.set(&DataKey::Frozen, &false);
        st.set(&DataKey::Recovery, &RecoveryStateV2::None);
        st.set(&DataKey::Lifeboat, &lifeboat_address);
        st.set(&DataKey::PendingLifeboat, &LifeboatPendingState::None);
        st.set(&DataKey::SweepTokens, &clean_sweep);
        extend_ttl(&env);
        Ok(())
    }

    pub fn freeze(env: Env) -> Result<(), LifeboatError> {
        env.current_contract_address().require_auth();
        lifeboat::set_frozen(&env, true);
        extend_ttl(&env);
        Ok(())
    }

    pub fn unfreeze(env: Env) -> Result<(), LifeboatError> {
        env.current_contract_address().require_auth();
        lifeboat::set_frozen(&env, false);
        extend_ttl(&env);
        Ok(())
    }

    pub fn evacuate(env: Env) -> Result<Vec<(Address, i128)>, LifeboatError> {
        env.current_contract_address().require_auth();
        let res = lifeboat::evacuate(&env)?;
        extend_ttl(&env);
        Ok(res)
    }

    pub fn initiate_recovery(env: Env, new_passkey: PasskeySignerV2) -> Result<(), LifeboatError> {
        env.current_contract_address().require_auth();
        recovery::initiate_recovery(&env, new_passkey)?;
        extend_ttl(&env);
        Ok(())
    }

    pub fn veto_recovery(env: Env) -> Result<(), LifeboatError> {
        env.current_contract_address().require_auth();
        recovery::veto_recovery(&env)?;
        extend_ttl(&env);
        Ok(())
    }

    pub fn finalize_recovery(env: Env) -> Result<(), LifeboatError> {
        recovery::finalize_recovery(&env)?;
        extend_ttl(&env);
        Ok(())
    }

    pub fn rotate_passkey(env: Env, new_passkey: PasskeySignerV2) -> Result<(), LifeboatError> {
        env.current_contract_address().require_auth();
        recovery::rotate_passkey(&env, new_passkey)?;
        extend_ttl(&env);
        Ok(())
    }

    pub fn rotate_offline_key(env: Env, new_pq_key: PqPublicKeyV2) -> Result<(), LifeboatError> {
        env.current_contract_address().require_auth();
        recovery::rotate_offline_key(&env, new_pq_key)?;
        extend_ttl(&env);
        Ok(())
    }

    pub fn update_policy(
        env: Env,
        daily_limit: i128,
        window_secs: u64,
        recovery_delay_secs: u64,
        lifeboat_delay_secs: u64,
    ) -> Result<(), LifeboatError> {
        env.current_contract_address().require_auth();
        let current: PolicyConfigV2 = env
            .storage()
            .instance()
            .get(&DataKey::Policy)
            .ok_or(LifeboatError::InvalidConfig)?;
        let updated = PolicyConfigV2 {
            spend_token: current.spend_token,
            daily_limit,
            window_secs,
            recovery_delay_secs,
            lifeboat_delay_secs,
        };
        let new_bucket_secs = validate_policy_config(&updated)?;
        if updated.window_secs != current.window_secs {
            let tracker = allowance::empty_tracker(&env, new_bucket_secs, env.ledger().timestamp());
            env.storage().instance().set(&DataKey::SpendTracker, &tracker);
        }
        env.storage().instance().set(&DataKey::Policy, &updated);
        extend_ttl(&env);
        Ok(())
    }

    pub fn set_sweep_tokens(env: Env, sweep_tokens: Vec<Address>) -> Result<(), LifeboatError> {
        env.current_contract_address().require_auth();
        let clean = validate_sweep_tokens(&sweep_tokens)?;
        env.storage().instance().set(&DataKey::SweepTokens, &clean);
        extend_ttl(&env);
        Ok(())
    }

    pub fn propose_lifeboat(env: Env, new_lifeboat: Address) -> Result<(), LifeboatError> {
        env.current_contract_address().require_auth();
        lifeboat::propose_lifeboat(&env, new_lifeboat)?;
        extend_ttl(&env);
        Ok(())
    }

    pub fn cancel_lifeboat_change(env: Env) -> Result<(), LifeboatError> {
        env.current_contract_address().require_auth();
        lifeboat::cancel_lifeboat_change(&env)?;
        extend_ttl(&env);
        Ok(())
    }

    pub fn apply_lifeboat_change(env: Env) -> Result<(), LifeboatError> {
        lifeboat::apply_lifeboat_change(&env)?;
        extend_ttl(&env);
        Ok(())
    }

    pub fn get_status(env: Env) -> Result<AccountStatusV2, LifeboatError> {
        let st = env.storage().instance();
        let passkey: PasskeySignerV2 = st
            .get(&DataKey::Passkey)
            .ok_or(LifeboatError::InvalidConfig)?;
        let pq_key: PqPublicKeyV2 = st.get(&DataKey::PqKey).ok_or(LifeboatError::InvalidConfig)?;
        let pq_sha256: BytesN<32> = st
            .get(&DataKey::PqSha256)
            .ok_or(LifeboatError::InvalidConfig)?;
        let policy: PolicyConfigV2 = st
            .get(&DataKey::Policy)
            .ok_or(LifeboatError::InvalidConfig)?;
        let bucket_secs = policy.window_secs / 24;
        let raw_tracker: RollingSpendTracker = st
            .get(&DataKey::SpendTracker)
            .unwrap_or_else(|| allowance::empty_tracker(&env, bucket_secs, env.ledger().timestamp()));
        let active_tracker = sync_tracker(&env, &raw_tracker, bucket_secs, env.ledger().timestamp());
        let spent_rolling = rolling_spent(&active_tracker)?;
        let remaining_allowance = if policy.daily_limit > spent_rolling {
            policy.daily_limit - spent_rolling
        } else {
            0
        };
        let frozen: bool = st.get(&DataKey::Frozen).unwrap_or(false);
        let recovery: RecoveryStateV2 = st.get(&DataKey::Recovery).unwrap_or(RecoveryStateV2::None);
        let lifeboat_address: Address = st
            .get(&DataKey::Lifeboat)
            .ok_or(LifeboatError::InvalidConfig)?;
        let pending_lifeboat: LifeboatPendingState = st
            .get(&DataKey::PendingLifeboat)
            .unwrap_or(LifeboatPendingState::None);
        let sweep_tokens: Vec<Address> = st
            .get(&DataKey::SweepTokens)
            .unwrap_or_else(|| Vec::new(&env));

        let (pq_tier, _) = pq_key_digest(&env, &pq_key);
        extend_ttl(&env);

        Ok(AccountStatusV2 {
            version: 2,
            passkey,
            pq_tier,
            pq_pubkey_sha256: pq_sha256,
            policy,
            bucket_secs,
            head_bucket: active_tracker.head_bucket,
            buckets: active_tracker.buckets,
            spent_rolling,
            remaining_allowance,
            frozen,
            recovery,
            lifeboat_address,
            pending_lifeboat,
            sweep_tokens,
        })
    }
}

#[contractimpl]
impl CustomAccountInterface for LifeboatAccount {
    type Signature = LifeboatSignatureV2;
    type Error = LifeboatError;

    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signatures: LifeboatSignatureV2,
        auth_contexts: Vec<Context>,
    ) -> Result<(), LifeboatError> {
        let st = env.storage().instance();
        let mut passkey: PasskeySignerV2 = st
            .get(&DataKey::Passkey)
            .ok_or(LifeboatError::InvalidConfig)?;
        let pq_key: PqPublicKeyV2 = st.get(&DataKey::PqKey).ok_or(LifeboatError::InvalidConfig)?;
        let policy: PolicyConfigV2 = st
            .get(&DataKey::Policy)
            .ok_or(LifeboatError::InvalidConfig)?;
        let bucket_secs = policy.window_secs / 24;
        let now = env.ledger().timestamp();
        let tracker: RollingSpendTracker = st
            .get(&DataKey::SpendTracker)
            .unwrap_or_else(|| allowance::empty_tracker(&env, bucket_secs, now));
        let frozen: bool = st.get(&DataKey::Frozen).unwrap_or(false);

        let has_pq_auth = !matches!(signatures.pq, PqAuthV2::None);
        let requirement = classify_auth_contexts(
            &env,
            &env.current_contract_address(),
            &policy,
            bucket_secs,
            &tracker,
            frozen,
            now,
            &auth_contexts,
            has_pq_auth,
        )?;

        match requirement {
            AuthRequirement::EitherPasskeyOrPq => {
                let has_passkey = !matches!(signatures.passkey, PasskeyAuth::None);
                if !has_passkey && !has_pq_auth {
                    return Err(LifeboatError::MissingPasskeySig);
                }
                if has_passkey {
                    let next_sc = require_passkey(&env, &passkey, &signature_payload, &signatures.passkey)?;
                    update_passkey_sign_count(&env, &mut passkey, next_sc);
                }
                if has_pq_auth {
                    verify_pq(
                        &env,
                        &pq_key,
                        &signature_payload,
                        &signatures.pq,
                        LifeboatError::QuantumCoSignRequired,
                    )?;
                }
            }
            AuthRequirement::PasskeyRequired => {
                let next_sc = require_passkey(&env, &passkey, &signature_payload, &signatures.passkey)?;
                if has_pq_auth {
                    verify_pq(
                        &env,
                        &pq_key,
                        &signature_payload,
                        &signatures.pq,
                        LifeboatError::QuantumCoSignRequired,
                    )?;
                }
                update_passkey_sign_count(&env, &mut passkey, next_sc);
            }
            AuthRequirement::PqRequired => {
                verify_pq(
                    &env,
                    &pq_key,
                    &signature_payload,
                    &signatures.pq,
                    LifeboatError::QuantumCoSignRequired,
                )?;
                if !matches!(signatures.passkey, PasskeyAuth::None) {
                    let next_sc = require_passkey(&env, &passkey, &signature_payload, &signatures.passkey)?;
                    update_passkey_sign_count(&env, &mut passkey, next_sc);
                }
            }
            AuthRequirement::DualPasskeyAndPq => {
                let next_sc = require_passkey(&env, &passkey, &signature_payload, &signatures.passkey)?;
                verify_pq(
                    &env,
                    &pq_key,
                    &signature_payload,
                    &signatures.pq,
                    LifeboatError::QuantumCoSignRequired,
                )?;
                update_passkey_sign_count(&env, &mut passkey, next_sc);
            }
            AuthRequirement::FrozenRequiresDual => {
                let next_sc = require_passkey(&env, &passkey, &signature_payload, &signatures.passkey)?;
                verify_pq(
                    &env,
                    &pq_key,
                    &signature_payload,
                    &signatures.pq,
                    LifeboatError::PasskeyFrozen,
                )?;
                update_passkey_sign_count(&env, &mut passkey, next_sc);
            }
            AuthRequirement::PasskeyWithinAllowance { new_tracker } => {
                let next_sc = require_passkey(&env, &passkey, &signature_payload, &signatures.passkey)?;
                update_passkey_sign_count(&env, &mut passkey, next_sc);
                env.storage()
                    .instance()
                    .set(&DataKey::SpendTracker, &new_tracker);
            }
        }

        extend_ttl(&env);
        Ok(())
    }
}
