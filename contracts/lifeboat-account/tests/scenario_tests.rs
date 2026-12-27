mod common;

use common::{
    build_auth_entry_and_sign, call_check_auth, client, invoke_self_no_args, make_self_ctx,
    make_transfer_ctx, p256_signer, setup, setup_with_options, sign_webauthn,
    sign_webauthn_with_opts, TestPqKeypair, TestPqTier, DAILY_LIMIT, LIFEBOAT_DELAY_SECS,
    RECOVERY_DELAY_SECS, WINDOW_SECS,
};
use lifeboat_account::types::{
    LifeboatError, LifeboatSignatureV2, OptionalBytes32, PasskeyAuth, PasskeySignerV2, PqAuthV2,
    RecoveryStateV2, WebAuthnSig,
};
use proptest::prelude::*;
use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contractimpl, symbol_short,
    testutils::{Address as _, Ledger},
    token, Address, Bytes, BytesN, Env, IntoVal, Vec as SorobanVec,
};

#[contract]
pub struct BrokenToken;

#[contractimpl]
impl BrokenToken {
    pub fn balance(_env: Env, _id: Address) -> i128 {
        500_0000000
    }

    pub fn transfer(_env: Env, _from: Address, _to: Address, _amount: i128) {
        panic!("broken secondary token paused/panics");
    }
}

#[test]
fn cpu_instruction_budgets_stay_below_protocol30_limit_for_all_tiers() {
    for tier in [TestPqTier::Dsa44, TestPqTier::Dsa65, TestPqTier::Dsa87] {
        let h = setup_with_options(tier, WINDOW_SECS, None, 0, true);
        let payload = [0x17u8; 32];

        // Tier 1 (Passkey only)
        h.env.cost_estimate().budget().reset_unlimited();
        let sig_t1 = LifeboatSignatureV2 {
            passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &h.sk, &payload)),
            pq: PqAuthV2::None,
        };
        call_check_auth(&h, payload, sig_t1, make_transfer_ctx(&h, 10_0000000)).unwrap();
        let t1_cpu = h.env.cost_estimate().budget().cpu_instruction_cost();
        let t1_mem = h.env.cost_estimate().budget().memory_bytes_cost();

        // Tier 2 (Passkey + ML-DSA)
        h.env.cost_estimate().budget().reset_unlimited();
        let sig_t2 = LifeboatSignatureV2 {
            passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &h.sk, &payload)),
            pq: h.pq.sign(&h.env, &payload),
        };
        call_check_auth(&h, payload, sig_t2, make_transfer_ctx(&h, 2_500_0000000)).unwrap();
        let t2_cpu = h.env.cost_estimate().budget().cpu_instruction_cost();
        let t2_mem = h.env.cost_estimate().budget().memory_bytes_cost();

        println!(
            "BENCHMARK {:?}: passkey_only cpu={} mem={} | dual_key cpu={} mem={}",
            match tier {
                TestPqTier::Dsa44 => "ML-DSA-44",
                TestPqTier::Dsa65 => "ML-DSA-65",
                TestPqTier::Dsa87 => "ML-DSA-87",
            },
            t1_cpu,
            t1_mem,
            t2_cpu,
            t2_mem
        );
        assert!(t1_cpu < 50_000_000);
        assert!(t2_cpu < 300_000_000, "Dual-key exceeded 75% of Testnet 400M cap: {t2_cpu}");
        assert!(t2_mem < 41_943_040);
    }
}

#[test]
fn case1_stolen_phone_offline_freeze_and_evacuate() {
    let h = setup();
    let token_client = token::Client::new(&h.env, &h.token_id);
    let extra_client = token::Client::new(&h.env, &h.extra_token_id);

    // Offline key freezes stolen phone immediately in 1 transaction.
    invoke_self_no_args(&h, "freeze", 1, false, true);
    client(&h).freeze();
    assert!(client(&h).get_status().frozen);

    // Even a tiny 1 XLM spend with the stolen passkey is refused with #20 PasskeyFrozen.
    let res = call_check_auth(
        &h,
        [0x51u8; 32],
        LifeboatSignatureV2 {
            passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &h.sk, &[0x51u8; 32])),
            pq: PqAuthV2::None,
        },
        make_transfer_ctx(&h, 1_0000000),
    );
    assert_eq!(res, Err(LifeboatError::PasskeyFrozen));

    // Offline key abandons ship, sweeping XLM + secondary EURC into Lifeboat address.
    invoke_self_no_args(&h, "evacuate", 2, false, true);
    let swept = client(&h).evacuate();
    assert_eq!(swept.len(), 2);
    assert_eq!(token_client.balance(&h.account_id), 0);
    assert_eq!(extra_client.balance(&h.account_id), 0);
    assert_eq!(token_client.balance(&h.lifeboat_id), 10_000_0000000);
    assert_eq!(extra_client.balance(&h.lifeboat_id), 420_0000000);
}

#[test]
fn case2_compromised_offline_sheet_veto_and_rotate() {
    let h = setup();
    let (att_sk, att_pk) = p256_signer(0x99);
    let attacker_passkey = PasskeySignerV2 {
        pubkey: BytesN::from_array(&h.env, &att_pk),
        cred_id: Bytes::from_slice(&h.env, b"attacker-cred"),
        rp_id_hash: OptionalBytes32::None,
        sign_count: 0,
        require_uv: true,
    };

    // Attacker uses compromised offline sheet to initiate passkey recovery.
    let mut init_args = SorobanVec::new(&h.env);
    init_args.push_back(attacker_passkey.clone().into_val(&h.env));
    build_auth_entry_and_sign(
        &h,
        &h.account_id,
        "initiate_recovery",
        init_args,
        1,
        h.env.ledger().sequence() + 100,
        |payload| LifeboatSignatureV2 {
            passkey: PasskeyAuth::None,
            pq: h.pq.sign(&h.env, payload),
        },
    );
    client(&h).initiate_recovery(&attacker_passkey);
    assert!(matches!(
        client(&h).get_status().recovery,
        RecoveryStateV2::Pending(_)
    ));

    // Owner vetoes with active passkey.
    invoke_self_no_args(&h, "veto_recovery", 2, true, false);
    client(&h).veto_recovery();
    assert!(matches!(
        client(&h).get_status().recovery,
        RecoveryStateV2::None
    ));

    // Start recovery again: rotating the offline key must clear it.
    h.env.mock_all_auths();
    client(&h).initiate_recovery(&attacker_passkey);
    h.env.set_auths(&[]);

    let new_pq = TestPqKeypair::from_seed(TestPqTier::Dsa65, 0x88);
    let new_pq_pk = new_pq.public_key(&h.env);
    let mut rot_args = SorobanVec::new(&h.env);
    rot_args.push_back(new_pq_pk.clone().into_val(&h.env));
    build_auth_entry_and_sign(
        &h,
        &h.account_id,
        "rotate_offline_key",
        rot_args,
        3,
        h.env.ledger().sequence() + 100,
        |payload| LifeboatSignatureV2 {
            passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &h.sk, payload)),
            pq: h.pq.sign(&h.env, payload),
        },
    );
    client(&h).rotate_offline_key(&new_pq_pk);
    assert!(matches!(
        client(&h).get_status().recovery,
        RecoveryStateV2::None
    ));

    // The replaced ML-DSA-65 key signs a valid message, but it no longer opens the reserve.
    let reserve_payload = [0x20u8; 32];
    let replaced_key_sig = LifeboatSignatureV2 {
        passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &h.sk, &reserve_payload)),
        pq: h.pq.sign(&h.env, &reserve_payload),
    };
    let replaced_key_result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        call_check_auth(&h, reserve_payload, replaced_key_sig, make_transfer_ctx(&h, 500_0000000))
    }));
    assert!(!matches!(replaced_key_result, Ok(Ok(()))));

    // The new key signs the same transfer successfully, so the refusal above is about the key.
    let new_key_sig = LifeboatSignatureV2 {
        passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &h.sk, &reserve_payload)),
        pq: new_pq.sign(&h.env, &reserve_payload),
    };
    call_check_auth(&h, reserve_payload, new_key_sig, make_transfer_ctx(&h, 500_0000000)).unwrap();

    // A signature from another ML-DSA tier is refused before verification (#8).
    let other_tier_sig = LifeboatSignatureV2 {
        passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &h.sk, &[0x21u8; 32])),
        pq: PqAuthV2::Dsa44(BytesN::from_array(&h.env, &[0u8; 2420])),
    };
    assert_eq!(
        call_check_auth(&h, [0x21u8; 32], other_tier_sig, make_transfer_ctx(&h, 500_0000000)),
        Err(LifeboatError::PqTierMismatch)
    );

    // Ensure attacker passkey was never activated.
    let spoof = LifeboatSignatureV2 {
        passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &att_sk, &[0x22u8; 32])),
        pq: new_pq.sign(&h.env, &[0x22u8; 32]),
    };
    let check_att = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = call_check_auth(&h, [0x22u8; 32], spoof, make_transfer_ctx(&h, 10_0000000));
    }));
    assert!(check_att.is_err());
}

#[test]
fn case3_lost_phone_legitimate_recovery_preserves_freeze_and_allowance() {
    let h = setup();

    // Spend 65 XLM of 100 XLM daily passkey limit -> 35 XLM remains.
    let p_spend = [0x61u8; 32];
    call_check_auth(
        &h,
        p_spend,
        LifeboatSignatureV2 {
            passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &h.sk, &p_spend)),
            pq: PqAuthV2::None,
        },
        make_transfer_ctx(&h, 65_0000000),
    )
    .unwrap();
    assert_eq!(client(&h).get_status().remaining_allowance, 35_0000000);

    // Offline key freezes vault and queues replacement passkey.
    invoke_self_no_args(&h, "freeze", 1, false, true);
    client(&h).freeze();

    // Reusing current passkey must fail with SamePasskeyRecovery (#19).
    let same_pk = client(&h).get_status().passkey;
    h.env.mock_all_auths();
    assert_eq!(
        client(&h).try_initiate_recovery(&same_pk),
        Err(Ok(LifeboatError::SamePasskeyRecovery))
    );

    let (new_sk, new_pk_bytes) = p256_signer(0x22);
    let replacement = PasskeySignerV2 {
        pubkey: BytesN::from_array(&h.env, &new_pk_bytes),
        cred_id: Bytes::from_slice(&h.env, b"cred-replacement"),
        rp_id_hash: OptionalBytes32::None,
        sign_count: 0,
        require_uv: true,
    };
    h.env.set_auths(&[]);
    let mut init_args = SorobanVec::new(&h.env);
    init_args.push_back(replacement.clone().into_val(&h.env));
    build_auth_entry_and_sign(
        &h,
        &h.account_id,
        "initiate_recovery",
        init_args,
        2,
        h.env.ledger().sequence() + 100,
        |payload| LifeboatSignatureV2 {
            passkey: PasskeyAuth::None,
            pq: h.pq.sign(&h.env, payload),
        },
    );
    client(&h).initiate_recovery(&replacement);

    // Duplicate recovery must fail (#15), and early finalize before ETA must fail (#17).
    h.env.mock_all_auths();
    assert_eq!(
        client(&h).try_initiate_recovery(&replacement),
        Err(Ok(LifeboatError::RecoveryAlreadyPending))
    );
    h.env.set_auths(&[]);
    assert_eq!(
        client(&h).try_finalize_recovery(),
        Err(Ok(LifeboatError::RecoveryTimelockActive))
    );

    // Advance past timelock and finalize permissionlessly.
    h.env.ledger().with_mut(|l| l.timestamp += RECOVERY_DELAY_SECS);
    client(&h).finalize_recovery();

    let after = client(&h).get_status();
    assert_eq!(after.passkey.cred_id, replacement.cred_id);
    assert!(after.frozen, "Invariant I5: finalize_recovery MUST preserve frozen");
    assert_eq!(
        after.remaining_allowance, 35_0000000,
        "Invariant I7: finalize_recovery MUST preserve rolling allowance"
    );

    // New passkey alone is still blocked while frozen (#20), until unfreeze with both keys.
    assert_eq!(
        call_check_auth(
            &h,
            [0x62u8; 32],
            LifeboatSignatureV2 {
                passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &new_sk, &[0x62u8; 32])),
                pq: PqAuthV2::None,
            },
            make_transfer_ctx(&h, 10_0000000),
        ),
        Err(LifeboatError::PasskeyFrozen)
    );

    build_auth_entry_and_sign(
        &h,
        &h.account_id,
        "unfreeze",
        SorobanVec::new(&h.env),
        3,
        h.env.ledger().sequence() + 100,
        |payload| LifeboatSignatureV2 {
            passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &new_sk, payload)),
            pq: h.pq.sign(&h.env, payload),
        },
    );
    client(&h).unfreeze();
    assert!(!client(&h).get_status().frozen);
    assert_eq!(client(&h).get_status().remaining_allowance, 35_0000000);
}

#[test]
fn case4_evacuate_resilient_to_broken_secondary_token() {
    let h = setup();
    let broken_id = h.env.register(BrokenToken, ());

    let mut sweep = SorobanVec::new(&h.env);
    sweep.push_back(broken_id.clone());
    sweep.push_back(h.extra_token_id.clone());
    let mut args = SorobanVec::new(&h.env);
    args.push_back(sweep.into_val(&h.env));

    build_auth_entry_and_sign(
        &h,
        &h.account_id,
        "set_sweep_tokens",
        args,
        1,
        h.env.ledger().sequence() + 100,
        |payload| LifeboatSignatureV2 {
            passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &h.sk, payload)),
            pq: h.pq.sign(&h.env, payload),
        },
    );
    client(&h).set_sweep_tokens(&sweep);

    // Single passkey evacuates: BrokenToken failure must NOT abort XLM + EURC evacuation!
    invoke_self_no_args(&h, "evacuate", 2, true, false);
    let swept = client(&h).evacuate();
    assert!(client(&h).get_status().frozen);
    assert_eq!(swept.len(), 2);
    assert_eq!(token::Client::new(&h.env, &h.token_id).balance(&h.lifeboat_id), 10_000_0000000);
    assert_eq!(token::Client::new(&h.env, &h.extra_token_id).balance(&h.lifeboat_id), 420_0000000);
}

#[test]
fn case5_multi_transfer_batch_accumulation_and_approve_block() {
    let h = setup();

    // Two 60 XLM transfers in one tx sum to 120 XLM > 100 XLM limit -> #7 QuantumCoSignRequired.
    let mut a1 = SorobanVec::new(&h.env);
    a1.push_back(h.account_id.to_val());
    a1.push_back(h.recipient_id.to_val());
    a1.push_back(60_0000000i128.into_val(&h.env));
    let mut a2 = SorobanVec::new(&h.env);
    a2.push_back(h.account_id.to_val());
    a2.push_back(Address::generate(&h.env).to_val());
    a2.push_back(60_0000000i128.into_val(&h.env));
    let mut ctxs = SorobanVec::new(&h.env);
    ctxs.push_back(Context::Contract(ContractContext {
        contract: h.token_id.clone(),
        fn_name: symbol_short!("transfer"),
        args: a1,
    }));
    ctxs.push_back(Context::Contract(ContractContext {
        contract: h.token_id.clone(),
        fn_name: symbol_short!("transfer"),
        args: a2,
    }));

    assert_eq!(
        call_check_auth(
            &h,
            [0x71u8; 32],
            LifeboatSignatureV2 {
                passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &h.sk, &[0x71u8; 32])),
                pq: PqAuthV2::None,
            },
            ctxs,
        ),
        Err(LifeboatError::QuantumCoSignRequired)
    );

    // Dual-key 2,500 XLM reserve spend succeeds AND keeps 100 XLM daily passkey limit intact.
    call_check_auth(
        &h,
        [0x72u8; 32],
        LifeboatSignatureV2 {
            passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &h.sk, &[0x72u8; 32])),
            pq: h.pq.sign(&h.env, &[0x72u8; 32]),
        },
        make_transfer_ctx(&h, 2_500_0000000),
    )
    .unwrap();
    assert_eq!(client(&h).get_status().remaining_allowance, DAILY_LIMIT);
}

#[test]
fn case6_webauthn_strict_l3_prefix_uv_rpid_and_clone_counter() {
    let h = setup_with_options(
        TestPqTier::Dsa65,
        WINDOW_SECS,
        Some("lifeboat.localhost"),
        5,
        true,
    );
    let p = [0x81u8; 32];
    let b64 = common::b64url_32(&p);

    // 1. Short authenticatorData (< 37 bytes) -> #9
    let short_sig = WebAuthnSig {
        authenticator_data: Bytes::from_slice(&h.env, &[0u8; 36]),
        client_data_json: Bytes::from_slice(&h.env, b"{}"),
        signature: BytesN::from_array(&h.env, &[0u8; 64]),
    };
    assert_eq!(
        call_check_auth(
            &h,
            p,
            LifeboatSignatureV2 { passkey: PasskeyAuth::WebAuthn(short_sig), pq: PqAuthV2::None },
            make_transfer_ctx(&h, 1_0000000),
        ),
        Err(LifeboatError::WebAuthnAuthDataTooShort)
    );

    // 2. Wrong rpIdHash -> #12
    let wrong_rp = sign_webauthn_with_opts(&h.env, &h.sk, &p, "evil.example", 0x05, 6, None);
    assert_eq!(
        call_check_auth(
            &h,
            p,
            LifeboatSignatureV2 { passkey: PasskeyAuth::WebAuthn(wrong_rp), pq: PqAuthV2::None },
            make_transfer_ctx(&h, 1_0000000),
        ),
        Err(LifeboatError::WebAuthnRpIdMismatch)
    );

    // 3. Missing UV when require_uv=true -> #11
    let no_uv = sign_webauthn_with_opts(&h.env, &h.sk, &p, "lifeboat.localhost", 0x01, 6, None);
    assert_eq!(
        call_check_auth(
            &h,
            p,
            LifeboatSignatureV2 { passkey: PasskeyAuth::WebAuthn(no_uv), pq: PqAuthV2::None },
            make_transfer_ctx(&h, 1_0000000),
        ),
        Err(LifeboatError::WebAuthnUserNotVerified)
    );

    // Missing user-present flag (UV set, UP clear) -> #10
    let no_up = sign_webauthn_with_opts(&h.env, &h.sk, &p, "lifeboat.localhost", 0x04, 6, None);
    assert_eq!(
        call_check_auth(
            &h,
            p,
            LifeboatSignatureV2 { passkey: PasskeyAuth::WebAuthn(no_up), pq: PqAuthV2::None },
            make_transfer_ctx(&h, 1_0000000),
        ),
        Err(LifeboatError::WebAuthnUserNotPresent)
    );

    // 4. Stalled signCount (5 <= 5) -> #14 PasskeyCloneSuspected
    let stalled = sign_webauthn_with_opts(&h.env, &h.sk, &p, "lifeboat.localhost", 0x05, 5, None);
    assert_eq!(
        call_check_auth(
            &h,
            p,
            LifeboatSignatureV2 { passkey: PasskeyAuth::WebAuthn(stalled), pq: PqAuthV2::None },
            make_transfer_ctx(&h, 1_0000000),
        ),
        Err(LifeboatError::PasskeyCloneSuspected)
    );

    // 5. Prefix injection before "type" in clientDataJSON -> #13 WebAuthnChallengeMismatch
    let injected_cd = format!(
        "{{\"extra\":1,\"type\":\"webauthn.get\",\"challenge\":\"{}\",\"origin\":\"https://lifeboat.localhost\"}}",
        b64
    );
    let injected = sign_webauthn_with_opts(
        &h.env,
        &h.sk,
        &p,
        "lifeboat.localhost",
        0x05,
        6,
        Some(injected_cd.as_bytes()),
    );
    assert_eq!(
        call_check_auth(
            &h,
            p,
            LifeboatSignatureV2 { passkey: PasskeyAuth::WebAuthn(injected), pq: PqAuthV2::None },
            make_transfer_ctx(&h, 1_0000000),
        ),
        Err(LifeboatError::WebAuthnChallengeMismatch)
    );

    // 6. Valid assertion with signCount=6 succeeds and ratchets stored signCount to 6.
    let valid_6 = sign_webauthn_with_opts(&h.env, &h.sk, &p, "lifeboat.localhost", 0x05, 6, None);
    call_check_auth(
        &h,
        p,
        LifeboatSignatureV2 { passkey: PasskeyAuth::WebAuthn(valid_6), pq: PqAuthV2::None },
        make_transfer_ctx(&h, 1_0000000),
    )
    .unwrap();
    assert_eq!(client(&h).get_status().passkey.sign_count, 6);

    // Replaying signCount=6 again is rejected as a clone!
    let replay_6 = sign_webauthn_with_opts(&h.env, &h.sk, &p, "lifeboat.localhost", 0x05, 6, None);
    assert_eq!(
        call_check_auth(
            &h,
            p,
            LifeboatSignatureV2 { passkey: PasskeyAuth::WebAuthn(replay_6), pq: PqAuthV2::None },
            make_transfer_ctx(&h, 1_0000000),
        ),
        Err(LifeboatError::PasskeyCloneSuspected)
    );
}

#[test]
fn case7_lifeboat_destination_timelock_and_single_key_cancel() {
    let h = setup();

    // Reject self-referential lifeboat address (#21).
    h.env.mock_all_auths();
    assert_eq!(
        client(&h).try_propose_lifeboat(&h.account_id),
        Err(Ok(LifeboatError::InvalidLifeboatAddress))
    );

    let next_lb = Address::generate(&h.env);
    client(&h).propose_lifeboat(&next_lb);
    assert_eq!(
        client(&h).try_apply_lifeboat_change(),
        Err(Ok(LifeboatError::LifeboatTimelockActive))
    );

    // Single passkey cancels pending lifeboat change.
    h.env.set_auths(&[]);
    invoke_self_no_args(&h, "cancel_lifeboat_change", 1, true, false);
    client(&h).cancel_lifeboat_change();
    assert_eq!(
        client(&h).try_apply_lifeboat_change(),
        Err(Ok(LifeboatError::NoPendingLifeboat))
    );

    // Propose again, wait delay, apply permissionlessly.
    h.env.mock_all_auths();
    client(&h).propose_lifeboat(&next_lb);
    h.env.set_auths(&[]);
    h.env.ledger().with_mut(|l| l.timestamp += LIFEBOAT_DELAY_SECS);
    client(&h).apply_lifeboat_change();
    assert_eq!(client(&h).get_status().lifeboat_address, next_lb);

    // Keep unused helper check clean
    let _ = make_self_ctx(&h, "freeze", SorobanVec::new(&h.env));
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(1000))]
    #[test]
    fn proptest_25_bucket_rolling_window_never_allows_burst(
        steps in proptest::collection::vec((0u64..=120u64, 1i128..=45_0000000i128), 1..18)
    ) {
        let window_secs = 240u64;
        let bucket_secs = window_secs / 24;
        let h = setup_with_options(TestPqTier::Dsa44, window_secs, None, 0, false);

        let mut accepted_log: Vec<(u64, i128)> = Vec::new();
        let mut now = h.env.ledger().timestamp();

        for (idx, (dt, amt)) in steps.into_iter().enumerate() {
            now += dt;
            h.env.ledger().with_mut(|l| l.timestamp = now);

            let mut payload = [0u8; 32];
            payload[0] = (idx & 0xff) as u8;
            payload[1] = 0x5A;
            let sig = LifeboatSignatureV2 {
                passkey: PasskeyAuth::WebAuthn(sign_webauthn_with_opts(
                    &h.env,
                    &h.sk,
                    &payload,
                    "lifeboat.localhost",
                    0x05,
                    0,
                    None,
                )),
                pq: PqAuthV2::None,
            };

            let res = call_check_auth(&h, payload, sig, make_transfer_ctx(&h, amt));
            if res.is_ok() {
                accepted_log.push((now, amt));
                // Invariant: strictly all accepted passkey spends within (now - window_secs, now] never exceed DAILY_LIMIT!
                let rolling_exact: i128 = accepted_log
                    .iter()
                    .filter(|(t, _)| now - *t <= window_secs)
                    .map(|(_, a)| *a)
                    .sum();
                prop_assert!(
                    rolling_exact <= DAILY_LIMIT,
                    "25-bucket rolling window violated: rolling_exact={rolling_exact} > {DAILY_LIMIT}"
                );
            } else {
                prop_assert_eq!(res, Err(LifeboatError::QuantumCoSignRequired));
            }
        }

        // After window_secs + bucket_secs of idle time, full daily_limit must be available again!
        now += window_secs + bucket_secs;
        h.env.ledger().with_mut(|l| l.timestamp = now);
        prop_assert_eq!(client(&h).get_status().remaining_allowance, DAILY_LIMIT);
    }
}
