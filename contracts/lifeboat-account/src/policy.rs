use lifeboat_types::{LifeboatError, PolicyConfigV2, RollingSpendTracker};
use soroban_sdk::{auth::Context, symbol_short, Address, Env, Symbol, TryFromVal, Vec};

use crate::allowance::{rolling_spent, sync_tracker};

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum AuthRequirement {
    EitherPasskeyOrPq,
    PasskeyRequired,
    PqRequired,
    DualPasskeyAndPq,
    FrozenRequiresDual,
    PasskeyWithinAllowance { new_tracker: RollingSpendTracker },
}

pub fn classify_auth_contexts(
    env: &Env,
    self_addr: &Address,
    policy: &PolicyConfigV2,
    bucket_secs: u64,
    tracker: &RollingSpendTracker,
    frozen: bool,
    now: u64,
    auth_contexts: &Vec<Context>,
    has_pq_auth: bool,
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
                } else if contract_ctx.contract == policy.spend_token
                    && contract_ctx.fn_name == symbol_short!("transfer")
                {
                    match extract_self_transfer_amount(env, self_addr, &contract_ctx.args)? {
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
                    // Any token approve(), non-transfer call, foreign contract, or secondary asset requires offline key co-sign.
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
        if fn_name == symbol_short!("freeze")
            || fn_name == symbol_short!("evacuate")
            || fn_name == Symbol::new(env, "cancel_lifeboat_change")
        {
            return Ok(AuthRequirement::EitherPasskeyOrPq);
        }
        if fn_name == Symbol::new(env, "initiate_recovery") {
            return Ok(AuthRequirement::PqRequired);
        }
        if fn_name == Symbol::new(env, "veto_recovery") {
            return Ok(AuthRequirement::PasskeyRequired);
        }
        if fn_name == symbol_short!("unfreeze")
            || fn_name == Symbol::new(env, "rotate_passkey")
            || fn_name == Symbol::new(env, "rotate_offline_key")
            || fn_name == Symbol::new(env, "update_policy")
            || fn_name == Symbol::new(env, "set_sweep_tokens")
            || fn_name == Symbol::new(env, "propose_lifeboat")
        {
            return Ok(AuthRequirement::DualPasskeyAndPq);
        }
        return Err(LifeboatError::ForbiddenSelfCall);
    }

    if frozen {
        return Ok(AuthRequirement::FrozenRequiresDual);
    }

    let synced = sync_tracker(env, tracker, bucket_secs, now);
    let spent_before = rolling_spent(&synced)?;
    let projected = spent_before
        .checked_add(tx_spend)
        .ok_or(LifeboatError::MathOverflow)?;

    if !requires_pq && projected <= policy.daily_limit {
        if has_pq_auth {
            return Ok(AuthRequirement::DualPasskeyAndPq);
        }
        let next = crate::allowance::record_spend(env, &synced, bucket_secs, now, tx_spend)?;
        return Ok(AuthRequirement::PasskeyWithinAllowance { new_tracker: next });
    }

    Ok(AuthRequirement::DualPasskeyAndPq)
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
