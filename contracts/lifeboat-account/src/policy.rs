use soroban_sdk::{auth::Context, symbol_short, Address, Env, Symbol, TryFromVal, Vec};

use crate::types::{AccountConfig, LifeboatError, SpendTracker};

#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum AuthRequirement {
    PasskeyOnly { new_spent_in_window: Option<(u64, i128)> },
    PqOnlyRecovery,
    DualPasskeyAndPq,
}

pub fn effective_tracker(tracker: &SpendTracker, config: &AccountConfig, now: u64) -> SpendTracker {
    if now >= tracker.window_start.saturating_add(config.window_secs) {
        SpendTracker {
            window_start: now,
            spent_in_window: 0,
        }
    } else {
        tracker.clone()
    }
}

pub fn classify_auth_contexts(
    env: &Env,
    self_addr: &Address,
    config: &AccountConfig,
    tracker: &SpendTracker,
    cooldown_until: u64,
    now: u64,
    auth_contexts: &Vec<Context>,
) -> Result<AuthRequirement, LifeboatError> {
    if auth_contexts.is_empty() {
        return Err(LifeboatError::EmptyAuthContexts);
    }

    let mut self_fn: Option<Symbol> = None;
    let mut tx_spend: i128 = 0;
    let mut requires_pq = false;

    for ctx in auth_contexts.iter() {
        match ctx {
            Context::Contract(contract_ctx) => {
                if &contract_ctx.contract == self_addr {
                    self_fn = Some(contract_ctx.fn_name);
                } else if contract_ctx.contract == config.spend_token
                    && contract_ctx.fn_name == symbol_short!("transfer")
                {
                    let parsed_amount = extract_self_transfer_amount(env, self_addr, &contract_ctx.args)?;
                    match parsed_amount {
                        Some(amt) => {
                            tx_spend = tx_spend
                                .checked_add(amt)
                                .ok_or(LifeboatError::MathOverflow)?;
                        }
                        None => {
                            requires_pq = true;
                        }
                    }
                } else {
                    // Any non-transfer call (e.g. token approve, burn, DeFi, or secondary token)
                    // forces Quantum co-sign so allowance-bypass exploits cannot drain the vault.
                    requires_pq = true;
                }
            }
            Context::CreateContractHostFn(_) | Context::CreateContractWithCtorHostFn(_) => {
                requires_pq = true;
            }
        }
    }

    if let Some(fn_name) = self_fn {
        if auth_contexts.len() != 1 {
            return Err(LifeboatError::BatchedSelfCallForbidden);
        }
        let init_sym = Symbol::new(env, "initiate_recovery");
        let cancel_sym = Symbol::new(env, "cancel_recovery");
        let policy_sym = Symbol::new(env, "update_policy");
        let rotate_sym = Symbol::new(env, "rotate_pq_key");

        if fn_name == init_sym {
            if now < cooldown_until {
                return Err(LifeboatError::RecoveryInCooldown);
            }
            return Ok(AuthRequirement::PqOnlyRecovery);
        }
        if fn_name == cancel_sym {
            return Ok(AuthRequirement::PasskeyOnly {
                new_spent_in_window: None,
            });
        }
        if fn_name == policy_sym || fn_name == rotate_sym {
            return Ok(AuthRequirement::DualPasskeyAndPq);
        }
        return Err(LifeboatError::ForbiddenSelfCall);
    }

    let active_tracker = effective_tracker(tracker, config, now);
    let projected = active_tracker
        .spent_in_window
        .checked_add(tx_spend)
        .ok_or(LifeboatError::MathOverflow)?;

    if !requires_pq && projected <= config.daily_limit {
        Ok(AuthRequirement::PasskeyOnly {
            new_spent_in_window: Some((active_tracker.window_start, projected)),
        })
    } else {
        Ok(AuthRequirement::DualPasskeyAndPq)
    }
}

fn extract_self_transfer_amount(
    env: &Env,
    self_addr: &Address,
    args: &Vec<soroban_sdk::Val>,
) -> Result<Option<i128>, LifeboatError> {
    if args.len() != 3 {
        return Ok(None);
    }
    let from_val = args.get(0).ok_or(LifeboatError::MathOverflow)?;
    let amt_val = args.get(2).ok_or(LifeboatError::MathOverflow)?;

    let Ok(from_addr) = Address::try_from_val(env, &from_val) else {
        return Ok(None);
    };
    if &from_addr != self_addr {
        return Ok(None);
    }
    let Ok(amount) = i128::try_from_val(env, &amt_val) else {
        return Ok(None);
    };
    if amount <= 0 {
        return Ok(None);
    }
    Ok(Some(amount))
}
