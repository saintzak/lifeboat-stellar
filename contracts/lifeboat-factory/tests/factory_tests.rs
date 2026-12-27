use lifeboat_factory::LifeboatFactory;
use lifeboat_factory::LifeboatFactoryClient;
use lifeboat_types::{
    LifeboatError, OptionalBytes32, PasskeySignerV2, PolicyConfigV2, PqPublicKeyV2,
};
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig},
    Address, Bytes, BytesN, Env, Vec as SorobanVec,
};

fn sample_passkey(env: &Env, byte: u8) -> PasskeySignerV2 {
    PasskeySignerV2 {
        pubkey: BytesN::from_array(env, &[0x04u8; 65]),
        cred_id: Bytes::from_slice(env, &[byte; 16]),
        rp_id_hash: OptionalBytes32::None,
        sign_count: 0,
        require_uv: true,
    }
}

fn sample_policy(spend_token: &Address) -> PolicyConfigV2 {
    PolicyConfigV2 {
        spend_token: spend_token.clone(),
        daily_limit: 100_0000000,
        window_secs: 86_400,
        recovery_delay_secs: 90,
        lifeboat_delay_secs: 90,
    }
}

#[test]
fn bound_salt_prevents_squatting_and_predict_matches_deploy() {
    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    let wasm_hash = BytesN::from_array(&env, &[0x12u8; 32]);
    let spend_token = Address::generate(&env);
    let lifeboat_a = Address::generate(&env);
    let lifeboat_b = Address::generate(&env);

    let factory_id = env.register(LifeboatFactory, (wasm_hash.clone(),));
    let client = LifeboatFactoryClient::new(&env, &factory_id);

    assert_eq!(client.total_deployed(), 0);
    assert_eq!(client.account_wasm_hash(), wasm_hash);

    let salt = BytesN::from_array(&env, &[0x01u8; 32]);
    let pk_a = sample_passkey(&env, 0xAA);
    let pk_b = sample_passkey(&env, 0xBB);
    let pq_65 = PqPublicKeyV2::Dsa65(BytesN::from_array(&env, &[0x55u8; 1952]));
    let pq_65_other = PqPublicKeyV2::Dsa65(BytesN::from_array(&env, &[0x56u8; 1952]));
    let policy_a = sample_policy(&spend_token);
    let mut policy_higher = policy_a.clone();
    policy_higher.daily_limit = 200_0000000;

    let addr_1 = client.predict_address(&salt, &pk_a, &pq_65, &policy_a, &lifeboat_a);
    let addr_2 = client.predict_address(&salt, &pk_a, &pq_65, &policy_a, &lifeboat_a);
    assert_eq!(addr_1, addr_2);

    // Changing any bound identity, policy, or lifeboat destination changes the predicted address.
    assert_ne!(addr_1, client.predict_address(&salt, &pk_b, &pq_65, &policy_a, &lifeboat_a));
    assert_ne!(addr_1, client.predict_address(&salt, &pk_a, &pq_65_other, &policy_a, &lifeboat_a));
    assert_ne!(addr_1, client.predict_address(&salt, &pk_a, &pq_65, &policy_higher, &lifeboat_a));
    assert_ne!(addr_1, client.predict_address(&salt, &pk_a, &pq_65, &policy_a, &lifeboat_b));

    let s1 = client.compute_bound_salt(&salt, &pk_a, &pq_65, &policy_a, &lifeboat_a);
    let s2 = client.compute_bound_salt(&salt, &pk_a, &pq_65, &policy_a, &lifeboat_b);
    assert_ne!(s1, s2);

    // Real WASM deployment proves predict_address matches deployed address and updates count.
    let wasm_bytes: &[u8] = include_bytes!("../../../target/wasm32v1-none/release/lifeboat_account.wasm");
    let uploaded_wasm = env.deployer().upload_contract_wasm(wasm_bytes);
    let real_factory_id = env.register(LifeboatFactory, (uploaded_wasm,));
    let real_factory = LifeboatFactoryClient::new(&env, &real_factory_id);
    let predicted = real_factory.predict_address(&salt, &pk_a, &pq_65, &policy_a, &lifeboat_a);
    let deployed = real_factory.deploy(
        &salt,
        &pk_a,
        &pq_65,
        &policy_a,
        &lifeboat_a,
        &SorobanVec::new(&env),
    );
    assert_eq!(deployed, predicted);
    assert_eq!(real_factory.total_deployed(), 1);
}

#[test]
fn rejects_invalid_policy_floors_non_divisible_windows_and_excess_sweep_tokens() {
    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    let wasm_hash = BytesN::from_array(&env, &[0x12u8; 32]);
    let spend_token = Address::generate(&env);
    let lifeboat = Address::generate(&env);

    let factory_id = env.register(LifeboatFactory, (wasm_hash,));
    let client = LifeboatFactoryClient::new(&env, &factory_id);

    let salt = BytesN::from_array(&env, &[0x01u8; 32]);
    let passkey = sample_passkey(&env, 0x11);
    let pq = PqPublicKeyV2::Dsa65(BytesN::from_array(&env, &[0x55u8; 1952]));
    let base = sample_policy(&spend_token);
    let empty_sweep = SorobanVec::new(&env);

    let mut bad_limit = base.clone();
    bad_limit.daily_limit = -1;
    assert_eq!(
        client.try_deploy(&salt, &passkey, &pq, &bad_limit, &lifeboat, &empty_sweep),
        Err(Ok(LifeboatError::InvalidConfig))
    );

    let mut bad_window_min = base.clone();
    bad_window_min.window_secs = 120;
    assert_eq!(
        client.try_deploy(&salt, &passkey, &pq, &bad_window_min, &lifeboat, &empty_sweep),
        Err(Ok(LifeboatError::InvalidConfig))
    );

    let mut bad_window_div = base.clone();
    bad_window_div.window_secs = 250;
    assert_eq!(
        client.try_deploy(&salt, &passkey, &pq, &bad_window_div, &lifeboat, &empty_sweep),
        Err(Ok(LifeboatError::InvalidConfig))
    );

    let mut bad_rec_delay = base.clone();
    bad_rec_delay.recovery_delay_secs = 59;
    assert_eq!(
        client.try_deploy(&salt, &passkey, &pq, &bad_rec_delay, &lifeboat, &empty_sweep),
        Err(Ok(LifeboatError::InvalidConfig))
    );

    let mut bad_lb_delay = base.clone();
    bad_lb_delay.lifeboat_delay_secs = 59;
    assert_eq!(
        client.try_deploy(&salt, &passkey, &pq, &bad_lb_delay, &lifeboat, &empty_sweep),
        Err(Ok(LifeboatError::InvalidConfig))
    );

    let mut too_many = SorobanVec::new(&env);
    for _ in 0..9 {
        too_many.push_back(Address::generate(&env));
    }
    assert_eq!(
        client.try_deploy(&salt, &passkey, &pq, &base, &lifeboat, &too_many),
        Err(Ok(LifeboatError::TooManySweepTokens))
    );
}
