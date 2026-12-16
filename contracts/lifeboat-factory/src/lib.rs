#![no_std]

use lifeboat_types::{
    AccountConfig, PasskeySigner, PqPublicKey, INSTANCE_TTL_EXTEND_TO, INSTANCE_TTL_THRESHOLD,
};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, Address, BytesN,
    ContractExecutable, Env,
};

#[contracttype]
#[derive(Clone)]
enum DataKey {
    AccountWasmHash,
    DefaultSpendToken,
    TotalDeployed,
}

#[contractevent]
pub struct AccountDeployed {
    pub account: Address,
    pub index: u32,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum FactoryError {
    InvalidPolicy = 1,
}

#[contract]
pub struct LifeboatFactory;

fn extend_ttl(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND_TO);
}

#[contractimpl]
impl LifeboatFactory {
    pub fn __constructor(env: Env, account_wasm_hash: BytesN<32>, default_spend_token: Address) {
        let store = env.storage().instance();
        store.set(&DataKey::AccountWasmHash, &account_wasm_hash);
        store.set(&DataKey::DefaultSpendToken, &default_spend_token);
        store.set(&DataKey::TotalDeployed, &0u32);
        extend_ttl(&env);
    }

    pub fn deploy_account(
        env: Env,
        salt: BytesN<32>,
        passkey: PasskeySigner,
        pq_pubkey: PqPublicKey,
        daily_limit: i128,
        window_secs: u64,
        recovery_delay_secs: u64,
        guardian_cooldown_secs: u64,
    ) -> Result<Address, FactoryError> {
        if daily_limit < 0
            || window_secs < 60
            || recovery_delay_secs < 10
            || guardian_cooldown_secs < 10
        {
            return Err(FactoryError::InvalidPolicy);
        }

        let store = env.storage().instance();
        let wasm_hash: BytesN<32> = store.get(&DataKey::AccountWasmHash).unwrap();
        let spend_token: Address = store.get(&DataKey::DefaultSpendToken).unwrap();
        let cfg = AccountConfig {
            spend_token,
            daily_limit,
            window_secs,
            recovery_delay_secs,
            guardian_cooldown_secs,
        };

        let deployed = env
            .deployer()
            .with_current_contract(salt)
            .deploy_contract(ContractExecutable::Wasm(wasm_hash), (passkey, pq_pubkey, cfg));

        let next_count: u32 = store
            .get::<_, u32>(&DataKey::TotalDeployed)
            .unwrap_or(0)
            .saturating_add(1);
        store.set(&DataKey::TotalDeployed, &next_count);
        extend_ttl(&env);

        AccountDeployed {
            account: deployed.clone(),
            index: next_count,
        }
        .publish(&env);

        Ok(deployed)
    }

    pub fn get_account_address(env: Env, salt: BytesN<32>) -> Address {
        env.deployer().with_current_contract(salt).deployed_address()
    }

    pub fn total_deployed(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::TotalDeployed)
            .unwrap_or(0)
    }

    pub fn account_wasm_hash(env: Env) -> BytesN<32> {
        env.storage()
            .instance()
            .get(&DataKey::AccountWasmHash)
            .unwrap()
    }

    pub fn default_spend_token(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::DefaultSpendToken)
            .unwrap()
    }

    pub fn extend_factory_ttl(env: Env) {
        extend_ttl(&env);
    }
}
