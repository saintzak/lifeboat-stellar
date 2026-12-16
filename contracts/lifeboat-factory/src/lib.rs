#![no_std]
use lifeboat_types::{
    validate_passkey_signer, validate_policy_config, LifeboatError, PasskeySignerV2,
    PolicyConfigV2, PqPublicKeyV2, INSTANCE_TTL_EXTEND_TO, INSTANCE_TTL_THRESHOLD,
    MAX_SWEEP_TOKENS,
};
use soroban_sdk::{
    contract, contractimpl, contracttype, xdr::ToXdr, Address, Bytes, BytesN, ContractExecutable,
    Env, Vec,
};

#[contracttype]
#[derive(Clone)]
enum FactoryKey {
    AccountWasmHash,
    DeployedCount,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct BoundSaltInput {
    pub domain: Bytes,
    pub user_salt: BytesN<32>,
    pub passkey: PasskeySignerV2,
    pub pq_key: PqPublicKeyV2,
    pub policy: PolicyConfigV2,
    pub lifeboat_address: Address,
}

#[contract]
pub struct LifeboatFactory;

fn bump_factory_ttl(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND_TO);
}

fn bound_salt(
    env: &Env,
    user_salt: BytesN<32>,
    passkey: PasskeySignerV2,
    pq_key: PqPublicKeyV2,
    policy: PolicyConfigV2,
    lifeboat_address: Address,
) -> BytesN<32> {
    let input = BoundSaltInput {
        domain: Bytes::from_slice(env, b"lifeboat:factory:v2"),
        user_salt,
        passkey,
        pq_key,
        policy,
        lifeboat_address,
    };
    env.crypto().sha256(&input.to_xdr(env)).into()
}

#[contractimpl]
impl LifeboatFactory {
    pub fn __constructor(env: Env, account_wasm_hash: BytesN<32>) {
        env.storage()
            .instance()
            .set(&FactoryKey::AccountWasmHash, &account_wasm_hash);
        env.storage()
            .instance()
            .set(&FactoryKey::DeployedCount, &0u64);
        bump_factory_ttl(&env);
    }

    pub fn account_wasm_hash(env: Env) -> BytesN<32> {
        bump_factory_ttl(&env);
        env.storage()
            .instance()
            .get(&FactoryKey::AccountWasmHash)
            .expect("missing account wasm hash")
    }

    pub fn total_deployed(env: Env) -> u64 {
        bump_factory_ttl(&env);
        env.storage()
            .instance()
            .get(&FactoryKey::DeployedCount)
            .unwrap_or(0)
    }

    pub fn compute_bound_salt(
        env: Env,
        user_salt: BytesN<32>,
        passkey: PasskeySignerV2,
        pq_key: PqPublicKeyV2,
        policy: PolicyConfigV2,
        lifeboat_address: Address,
    ) -> BytesN<32> {
        bound_salt(&env, user_salt, passkey, pq_key, policy, lifeboat_address)
    }

    pub fn predict_address(
        env: Env,
        user_salt: BytesN<32>,
        passkey: PasskeySignerV2,
        pq_key: PqPublicKeyV2,
        policy: PolicyConfigV2,
        lifeboat_address: Address,
    ) -> Address {
        bump_factory_ttl(&env);
        let salt = bound_salt(&env, user_salt, passkey, pq_key, policy, lifeboat_address);
        env.deployer()
            .with_current_contract(salt)
            .deployed_address()
    }

    pub fn deploy(
        env: Env,
        user_salt: BytesN<32>,
        passkey: PasskeySignerV2,
        pq_key: PqPublicKeyV2,
        policy: PolicyConfigV2,
        lifeboat_address: Address,
        sweep_tokens: Vec<Address>,
    ) -> Result<Address, LifeboatError> {
        validate_passkey_signer(&passkey)?;
        let _ = validate_policy_config(&policy)?;
        if sweep_tokens.len() > MAX_SWEEP_TOKENS {
            return Err(LifeboatError::TooManySweepTokens);
        }

        let wasm_hash: BytesN<32> = env
            .storage()
            .instance()
            .get(&FactoryKey::AccountWasmHash)
            .ok_or(LifeboatError::InvalidConfig)?;

        let salt = bound_salt(
            &env,
            user_salt,
            passkey.clone(),
            pq_key.clone(),
            policy.clone(),
            lifeboat_address.clone(),
        );
        let deployer = env.deployer().with_current_contract(salt);
        if lifeboat_address == deployer.deployed_address() {
            return Err(LifeboatError::InvalidLifeboatAddress);
        }

        let deployed = deployer.deploy_contract(
            ContractExecutable::Wasm(wasm_hash),
            (passkey, pq_key, policy, lifeboat_address, sweep_tokens),
        );
        env.deployer().extend_ttl(
            deployed.clone(),
            INSTANCE_TTL_THRESHOLD,
            INSTANCE_TTL_EXTEND_TO,
        );

        let count: u64 = env
            .storage()
            .instance()
            .get(&FactoryKey::DeployedCount)
            .unwrap_or(0);
        env.storage()
            .instance()
            .set(&FactoryKey::DeployedCount, &(count + 1));
        bump_factory_ttl(&env);

        Ok(deployed)
    }
}
