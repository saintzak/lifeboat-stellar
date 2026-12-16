use lifeboat_types::{
    DataKey, LifeboatError, PasskeySignerV2, PendingRecoveryV2, PolicyConfigV2, PqPublicKeyV2,
    RecoveryStateV2, validate_passkey_signer, pq_key_digest,
};
use soroban_sdk::{BytesN, Env};

pub fn initiate_recovery(env: &Env, new_passkey: PasskeySignerV2) -> Result<(), LifeboatError> {
    validate_passkey_signer(&new_passkey)?;

    let existing: RecoveryStateV2 = env
        .storage()
        .instance()
        .get(&DataKey::Recovery)
        .unwrap_or(RecoveryStateV2::None);
    if !matches!(existing, RecoveryStateV2::None) {
        return Err(LifeboatError::RecoveryAlreadyPending);
    }

    let current_passkey: PasskeySignerV2 = env
        .storage()
        .instance()
        .get(&DataKey::Passkey)
        .ok_or(LifeboatError::InvalidConfig)?;
    if new_passkey.pubkey == current_passkey.pubkey {
        return Err(LifeboatError::SamePasskeyRecovery);
    }

    let policy: PolicyConfigV2 = env
        .storage()
        .instance()
        .get(&DataKey::Policy)
        .ok_or(LifeboatError::InvalidConfig)?;
    let offline_key_sha256: BytesN<32> = env
        .storage()
        .instance()
        .get(&DataKey::PqSha256)
        .ok_or(LifeboatError::InvalidConfig)?;

    let now = env.ledger().timestamp();
    let pending = PendingRecoveryV2 {
        new_passkey,
        initiated_at: now,
        eta_timestamp: now.saturating_add(policy.recovery_delay_secs),
        offline_key_sha256,
    };
    env.storage()
        .instance()
        .set(&DataKey::Recovery, &RecoveryStateV2::Pending(pending));
    Ok(())
}

pub fn veto_recovery(env: &Env) -> Result<(), LifeboatError> {
    let state: RecoveryStateV2 = env
        .storage()
        .instance()
        .get(&DataKey::Recovery)
        .unwrap_or(RecoveryStateV2::None);
    if matches!(state, RecoveryStateV2::None) {
        return Err(LifeboatError::NoPendingRecovery);
    }
    env.storage()
        .instance()
        .set(&DataKey::Recovery, &RecoveryStateV2::None);
    Ok(())
}

pub fn finalize_recovery(env: &Env) -> Result<(), LifeboatError> {
    let state: RecoveryStateV2 = env
        .storage()
        .instance()
        .get(&DataKey::Recovery)
        .unwrap_or(RecoveryStateV2::None);
    let RecoveryStateV2::Pending(pending) = state else {
        return Err(LifeboatError::NoPendingRecovery);
    };

    if env.ledger().timestamp() < pending.eta_timestamp {
        return Err(LifeboatError::RecoveryTimelockActive);
    }

    let current_pq_sha256: BytesN<32> = env
        .storage()
        .instance()
        .get(&DataKey::PqSha256)
        .ok_or(LifeboatError::InvalidConfig)?;
    if pending.offline_key_sha256 != current_pq_sha256 {
        return Err(LifeboatError::StaleRecoveryKey);
    }

    // Replace active passkey ONLY. Preserve DataKey::Frozen and DataKey::SpendTracker untouched (Invariants I5 & I7).
    env.storage()
        .instance()
        .set(&DataKey::Passkey, &pending.new_passkey);
    env.storage()
        .instance()
        .set(&DataKey::Recovery, &RecoveryStateV2::None);
    Ok(())
}

pub fn rotate_passkey(env: &Env, new_passkey: PasskeySignerV2) -> Result<(), LifeboatError> {
    validate_passkey_signer(&new_passkey)?;
    env.storage()
        .instance()
        .set(&DataKey::Passkey, &new_passkey);
    env.storage()
        .instance()
        .set(&DataKey::Recovery, &RecoveryStateV2::None);
    Ok(())
}

pub fn rotate_offline_key(env: &Env, new_pq_key: PqPublicKeyV2) -> Result<(), LifeboatError> {
    let (_, sha256) = pq_key_digest(env, &new_pq_key);
    env.storage().instance().set(&DataKey::PqKey, &new_pq_key);
    env.storage().instance().set(&DataKey::PqSha256, &sha256);
    env.storage()
        .instance()
        .set(&DataKey::Recovery, &RecoveryStateV2::None);
    Ok(())
}
