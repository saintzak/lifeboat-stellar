use lifeboat_factory::{FactoryError, LifeboatFactory, LifeboatFactoryClient};
use lifeboat_types::{PasskeySigner, PqPublicKey};
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig},
    Address, Bytes, BytesN, Env,
};

#[test]
fn deterministic_account_address_and_policy_validation() {
    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    let wasm_hash = BytesN::from_array(&env, &[0x12u8; 32]);
    let spend_token = Address::generate(&env);

    let factory_id = env.register(LifeboatFactory, (wasm_hash.clone(), spend_token.clone()));
    let client = LifeboatFactoryClient::new(&env, &factory_id);

    assert_eq!(client.total_deployed(), 0);
    assert_eq!(client.account_wasm_hash(), wasm_hash);
    assert_eq!(client.default_spend_token(), spend_token);

    let salt_a = BytesN::from_array(&env, &[0x01u8; 32]);
    let salt_b = BytesN::from_array(&env, &[0x02u8; 32]);
    let addr_a1 = client.get_account_address(&salt_a);
    let addr_a2 = client.get_account_address(&salt_a);
    let addr_b = client.get_account_address(&salt_b);
    assert_eq!(addr_a1, addr_a2);
    assert_ne!(addr_a1, addr_b);

    let passkey = PasskeySigner {
        pubkey: BytesN::from_array(&env, &[0x04u8; 65]),
        cred_id: Bytes::from_slice(&env, b"cred-factory-test"),
    };
    let pq = PqPublicKey::Dsa65(BytesN::from_array(&env, &[0x55u8; 1952]));

    // Reject negative daily_limit or sub-minimum window/delay/cooldown
    assert_eq!(
        client.try_deploy_account(&salt_a, &passkey, &pq, &-1, &86_400, &90, &300),
        Err(Ok(FactoryError::InvalidPolicy))
    );
    assert_eq!(
        client.try_deploy_account(&salt_a, &passkey, &pq, &100_0000000, &10, &90, &300),
        Err(Ok(FactoryError::InvalidPolicy))
    );
    assert_eq!(
        client.try_deploy_account(&salt_a, &passkey, &pq, &100_0000000, &86_400, &5, &300),
        Err(Ok(FactoryError::InvalidPolicy))
    );
    assert_eq!(
        client.try_deploy_account(&salt_a, &passkey, &pq, &100_0000000, &86_400, &90, &5),
        Err(Ok(FactoryError::InvalidPolicy))
    );
}
