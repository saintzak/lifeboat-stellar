use lifeboat_types::{
    DataKey, LifeboatError, LifeboatPendingState, PendingLifeboatChange, PolicyConfigV2,
    MAX_SWEEP_TOKENS,
};
use soroban_sdk::{symbol_short, vec, Address, Env, IntoVal, InvokeError, Val, Vec};

pub fn validate_sweep_tokens(tokens: &Vec<Address>) -> Result<Vec<Address>, LifeboatError> {
    if tokens.len() > MAX_SWEEP_TOKENS {
        return Err(LifeboatError::TooManySweepTokens);
    }
    let mut unique = Vec::new(&tokens.env());
    for addr in tokens.iter() {
        let mut seen = false;
        for u in unique.iter() {
            if u == addr {
                seen = true;
                break;
            }
        }
        if !seen {
            unique.push_back(addr);
        }
    }
    Ok(unique)
}

pub fn set_frozen(env: &Env, frozen: bool) {
    env.storage().instance().set(&DataKey::Frozen, &frozen);
}

pub fn propose_lifeboat(env: &Env, new_lifeboat: Address) -> Result<(), LifeboatError> {
    if new_lifeboat == env.current_contract_address() {
        return Err(LifeboatError::InvalidLifeboatAddress);
    }
    let policy: PolicyConfigV2 = env
        .storage()
        .instance()
        .get(&DataKey::Policy)
        .ok_or(LifeboatError::InvalidConfig)?;
    let now = env.ledger().timestamp();
    let pending = PendingLifeboatChange {
        new_lifeboat,
        initiated_at: now,
        eta_timestamp: now.saturating_add(policy.lifeboat_delay_secs),
    };
    env.storage()
        .instance()
        .set(&DataKey::PendingLifeboat, &LifeboatPendingState::Pending(pending));
    Ok(())
}

pub fn cancel_lifeboat_change(env: &Env) -> Result<(), LifeboatError> {
    let state: LifeboatPendingState = env
        .storage()
        .instance()
        .get(&DataKey::PendingLifeboat)
        .unwrap_or(LifeboatPendingState::None);
    if matches!(state, LifeboatPendingState::None) {
        return Err(LifeboatError::NoPendingLifeboat);
    }
    env.storage()
        .instance()
        .set(&DataKey::PendingLifeboat, &LifeboatPendingState::None);
    Ok(())
}

pub fn apply_lifeboat_change(env: &Env) -> Result<(), LifeboatError> {
    let state: LifeboatPendingState = env
        .storage()
        .instance()
        .get(&DataKey::PendingLifeboat)
        .unwrap_or(LifeboatPendingState::None);
    let LifeboatPendingState::Pending(pending) = state else {
        return Err(LifeboatError::NoPendingLifeboat);
    };
    if env.ledger().timestamp() < pending.eta_timestamp {
        return Err(LifeboatError::LifeboatTimelockActive);
    }
    env.storage()
        .instance()
        .set(&DataKey::Lifeboat, &pending.new_lifeboat);
    env.storage()
        .instance()
        .set(&DataKey::PendingLifeboat, &LifeboatPendingState::None);
    Ok(())
}

pub fn evacuate(env: &Env) -> Result<Vec<(Address, i128)>, LifeboatError> {
    let self_addr = env.current_contract_address();
    let lifeboat_addr: Address = env
        .storage()
        .instance()
        .get(&DataKey::Lifeboat)
        .ok_or(LifeboatError::InvalidLifeboatAddress)?;
    if lifeboat_addr == self_addr {
        return Err(LifeboatError::InvalidLifeboatAddress);
    }

    // Freeze immediately before sweeping so passkey spending stays blocked post-evacuation.
    set_frozen(env, true);

    let policy: PolicyConfigV2 = env
        .storage()
        .instance()
        .get(&DataKey::Policy)
        .ok_or(LifeboatError::InvalidConfig)?;
    let extra_tokens: Vec<Address> = env
        .storage()
        .instance()
        .get(&DataKey::SweepTokens)
        .unwrap_or_else(|| Vec::new(env));

    let mut sweep_list = vec![env, policy.spend_token];
    for tok in extra_tokens.iter() {
        let mut exists = false;
        for s in sweep_list.iter() {
            if s == tok {
                exists = true;
                break;
            }
        }
        if !exists {
            sweep_list.push_back(tok);
        }
    }

    let mut evacuated = Vec::new(env);
    for tok in sweep_list.iter() {
        let bal_res = env.try_invoke_contract::<i128, InvokeError>(
            &tok,
            &symbol_short!("balance"),
            vec![env, self_addr.into_val(env)],
        );
        let Ok(Ok(bal)) = bal_res else {
            continue;
        };
        if bal <= 0 {
            continue;
        }
        let xfer_res = env.try_invoke_contract::<Val, InvokeError>(
            &tok,
            &symbol_short!("transfer"),
            vec![
                env,
                self_addr.into_val(env),
                lifeboat_addr.into_val(env),
                bal.into_val(env),
            ],
        );
        if matches!(xfer_res, Ok(Ok(_))) {
            evacuated.push_back((tok, bal));
        }
    }
    Ok(evacuated)
}
