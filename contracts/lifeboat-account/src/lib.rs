#![no_std]
mod policy;
pub mod types;
mod webauthn;

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contractimpl,
    crypto::Hash,
    Bytes, BytesN, Env, Vec,
};

use policy::{classify_auth_contexts, effective_tracker, AuthRequirement};
use types::{
    AccountConfig, AccountStatus, DataKey, LifeboatError, LifeboatSignature, PasskeyAuth,
    PasskeySigner, PendingRecovery, PqAuth, PqPublicKey, RecoveryState, SpendTracker, AUTH_CONTEXT,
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

fn validate_passkey(passkey: &PasskeySigner) -> Result<(), LifeboatError> {
    if passkey.pubkey.get(0) != Some(0x04) {
        return Err(LifeboatError::InvalidPasskeyFormat);
    }
    if passkey.cred_id.is_empty() || passkey.cred_id.len() > 256 {
        return Err(LifeboatError::InvalidPasskeyFormat);
    }
    Ok(())
}

fn validate_config(cfg: &AccountConfig) -> Result<(), LifeboatError> {
    if cfg.daily_limit < 0
        || cfg.window_secs < 60
        || cfg.recovery_delay_secs < 10
        || cfg.guardian_cooldown_secs < 10
    {
        return Err(LifeboatError::InvalidConfig);
    }
    Ok(())
}

fn pq_key_digest(env: &Env, pq_key: &PqPublicKey) -> (u32, BytesN<32>) {
    match pq_key {
        PqPublicKey::Dsa44(pk) => {
            let mut b = Bytes::new(env);
            b.extend_from_array(&pk.to_array());
            (44, env.crypto().sha256(&b).into())
        }
        PqPublicKey::Dsa65(pk) => {
            let mut b = Bytes::new(env);
            b.extend_from_array(&pk.to_array());
            (65, env.crypto().sha256(&b).into())
        }
    }
}

fn verify_pq(
    env: &Env,
    stored_pq: &PqPublicKey,
    signature_payload: &Hash<32>,
    auth: &PqAuth,
) -> Result<(), LifeboatError> {
    let msg = Bytes::from_array(env, &signature_payload.to_array());
    let ctx = Bytes::from_slice(env, AUTH_CONTEXT);
    match (stored_pq, auth) {
        (_, PqAuth::None) => Err(LifeboatError::QuantumCoSignRequired),
        (PqPublicKey::Dsa44(pk), PqAuth::Dsa44(s)) => {
            env.crypto().ml_dsa_44_verify(pk, &msg, s, &ctx);
            Ok(())
        }
        (PqPublicKey::Dsa65(pk), PqAuth::Dsa65(s)) => {
            env.crypto().ml_dsa_65_verify(pk, &msg, s, &ctx);
            Ok(())
        }
        _ => Err(LifeboatError::PqTierMismatch),
    }
}

fn require_passkey(
    env: &Env,
    stored_passkey: &PasskeySigner,
    signature_payload: &Hash<32>,
    auth: &PasskeyAuth,
) -> Result<(), LifeboatError> {
    match auth {
        PasskeyAuth::None => Err(LifeboatError::MissingPasskeySig),
        PasskeyAuth::WebAuthn(sig) => {
            verify_webauthn(env, &stored_passkey.pubkey, signature_payload, sig)
        }
    }
}

#[contractimpl]
impl LifeboatAccount {
    pub fn __constructor(
        env: Env,
        passkey: PasskeySigner,
        pq_pubkey: PqPublicKey,
        config: AccountConfig,
    ) -> Result<(), LifeboatError> {
        validate_passkey(&passkey)?;
        validate_config(&config)?;

        let now = env.ledger().timestamp();
        let store = env.storage().instance();
        store.set(&DataKey::Passkey, &passkey);
        store.set(&DataKey::PqKey, &pq_pubkey);
        store.set(&DataKey::Config, &config);
        store.set(
            &DataKey::SpendTracker,
            &SpendTracker {
                window_start: now,
                spent_in_window: 0,
            },
        );
        store.set(&DataKey::CooldownUntil, &0u64);
        extend_ttl(&env);
        Ok(())
    }

    pub fn initiate_recovery(
        env: Env,
        new_passkey: PasskeySigner,
    ) -> Result<PendingRecovery, LifeboatError> {
        env.current_contract_address().require_auth();
        validate_passkey(&new_passkey)?;

        let store = env.storage().instance();
        if store.has(&DataKey::PendingRecovery) {
            return Err(LifeboatError::RecoveryAlreadyPending);
        }
        let now = env.ledger().timestamp();
        let cooldown_until: u64 = store.get(&DataKey::CooldownUntil).unwrap_or(0);
        if now < cooldown_until {
            return Err(LifeboatError::RecoveryInCooldown);
        }
        let cfg: AccountConfig = store.get(&DataKey::Config).unwrap();
        let pending = PendingRecovery {
            new_passkey,
            initiated_at: now,
            eta_timestamp: now.saturating_add(cfg.recovery_delay_secs),
        };
        store.set(&DataKey::PendingRecovery, &pending);
        extend_ttl(&env);
        Ok(pending)
    }

    pub fn cancel_recovery(env: Env) -> Result<u64, LifeboatError> {
        env.current_contract_address().require_auth();

        let store = env.storage().instance();
        if !store.has(&DataKey::PendingRecovery) {
            return Err(LifeboatError::NoPendingRecovery);
        }
        let cfg: AccountConfig = store.get(&DataKey::Config).unwrap();
        let now = env.ledger().timestamp();
        let cooldown_until = now.saturating_add(cfg.guardian_cooldown_secs);

        store.remove(&DataKey::PendingRecovery);
        store.set(&DataKey::CooldownUntil, &cooldown_until);
        extend_ttl(&env);
        Ok(cooldown_until)
    }

    pub fn finalize_recovery(env: Env) -> Result<PasskeySigner, LifeboatError> {
        let store = env.storage().instance();
        let pending: PendingRecovery = store
            .get(&DataKey::PendingRecovery)
            .ok_or(LifeboatError::NoPendingRecovery)?;
        let now = env.ledger().timestamp();
        if now < pending.eta_timestamp {
            return Err(LifeboatError::RecoveryTimelockActive);
        }
        let replacement = pending.new_passkey;
        store.set(&DataKey::Passkey, &replacement);
        store.remove(&DataKey::PendingRecovery);
        store.set(
            &DataKey::SpendTracker,
            &SpendTracker {
                window_start: now,
                spent_in_window: 0,
            },
        );
        extend_ttl(&env);
        Ok(replacement)
    }

    pub fn update_policy(
        env: Env,
        daily_limit: i128,
        recovery_delay_secs: u64,
        guardian_cooldown_secs: u64,
    ) -> Result<AccountConfig, LifeboatError> {
        env.current_contract_address().require_auth();
        let store = env.storage().instance();
        let mut cfg: AccountConfig = store.get(&DataKey::Config).unwrap();
        cfg.daily_limit = daily_limit;
        cfg.recovery_delay_secs = recovery_delay_secs;
        cfg.guardian_cooldown_secs = guardian_cooldown_secs;
        validate_config(&cfg)?;
        store.set(&DataKey::Config, &cfg);
        extend_ttl(&env);
        Ok(cfg)
    }

    pub fn rotate_pq_key(env: Env, new_pq_pubkey: PqPublicKey) -> Result<(), LifeboatError> {
        env.current_contract_address().require_auth();
        env.storage().instance().set(&DataKey::PqKey, &new_pq_pubkey);
        extend_ttl(&env);
        Ok(())
    }

    pub fn extend_account_ttl(env: Env) {
        extend_ttl(&env);
    }

    pub fn get_status(env: Env) -> AccountStatus {
        let store = env.storage().instance();
        let passkey: PasskeySigner = store.get(&DataKey::Passkey).unwrap();
        let pq_key: PqPublicKey = store.get(&DataKey::PqKey).unwrap();
        let config: AccountConfig = store.get(&DataKey::Config).unwrap();
        let tracker: SpendTracker = store.get(&DataKey::SpendTracker).unwrap();
        let recovery = match store.get::<_, PendingRecovery>(&DataKey::PendingRecovery) {
            Some(p) => RecoveryState::Pending(p),
            None => RecoveryState::None,
        };
        let recovery_cooldown_until: u64 = store.get(&DataKey::CooldownUntil).unwrap_or(0);

        let now = env.ledger().timestamp();
        let active_tracker = effective_tracker(&tracker, &config, now);
        let remaining = (config.daily_limit - active_tracker.spent_in_window).max(0);
        let window_resets_at = active_tracker.window_start.saturating_add(config.window_secs);
        let (pq_tier, pq_pubkey_sha256) = pq_key_digest(&env, &pq_key);

        AccountStatus {
            passkey,
            pq_tier,
            pq_pubkey_sha256,
            config,
            spent_in_window: active_tracker.spent_in_window,
            remaining_daily_allowance: remaining,
            window_resets_at,
            recovery,
            recovery_cooldown_until,
        }
    }
}

#[contractimpl]
impl CustomAccountInterface for LifeboatAccount {
    type Signature = LifeboatSignature;
    type Error = LifeboatError;

    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signatures: Self::Signature,
        auth_contexts: Vec<Context>,
    ) -> Result<(), Self::Error> {
        let store = env.storage().instance();
        let passkey: PasskeySigner = store.get(&DataKey::Passkey).unwrap();
        let pq_key: PqPublicKey = store.get(&DataKey::PqKey).unwrap();
        let config: AccountConfig = store.get(&DataKey::Config).unwrap();
        let tracker: SpendTracker = store.get(&DataKey::SpendTracker).unwrap();
        let cooldown_until: u64 = store.get(&DataKey::CooldownUntil).unwrap_or(0);
        let now = env.ledger().timestamp();

        let requirement = classify_auth_contexts(
            &env,
            &env.current_contract_address(),
            &config,
            &tracker,
            cooldown_until,
            now,
            &auth_contexts,
        )?;

        match requirement {
            AuthRequirement::PasskeyOnly { new_spent_in_window } => {
                require_passkey(&env, &passkey, &signature_payload, &signatures.passkey)?;
                if let Some((window_start, spent_in_window)) = new_spent_in_window {
                    store.set(
                        &DataKey::SpendTracker,
                        &SpendTracker {
                            window_start,
                            spent_in_window,
                        },
                    );
                }
            }
            AuthRequirement::PqOnlyRecovery => {
                verify_pq(&env, &pq_key, &signature_payload, &signatures.pq)?;
            }
            AuthRequirement::DualPasskeyAndPq => {
                if matches!(signatures.passkey, PasskeyAuth::None) {
                    return Err(LifeboatError::MissingPasskeySig);
                }
                if matches!(signatures.pq, PqAuth::None) {
                    return Err(LifeboatError::QuantumCoSignRequired);
                }
                require_passkey(&env, &passkey, &signature_payload, &signatures.passkey)?;
                verify_pq(&env, &pq_key, &signature_payload, &signatures.pq)?;
            }
        }

        extend_ttl(&env);
        Ok(())
    }
}
