mod common;

use common::{
    call_check_auth, client, invoke_self_no_args, make_self_ctx, make_transfer_ctx, p256_signer,
    setup, sign_webauthn, TestPqKeypair, TestPqTier,
};
use lifeboat_account::types::{
    LifeboatError, LifeboatSignatureV2, OptionalBytes32, PasskeyAuth, PasskeySignerV2, PqAuthV2,
};
use soroban_sdk::{
    auth::{Context, ContractContext, CreateContractHostFnContext},
    symbol_short,
    testutils::{Address as _, Ledger},
    Address, Bytes, BytesN, ContractExecutable, IntoVal, Symbol, Val, Vec as SorobanVec,
};

#[derive(Clone, Copy)]
enum SignerMode {
    None,
    PasskeyOnly,
    OfflineOnly,
    BothKeys,
}

fn error_code_from_name(name: &str) -> Option<u32> {
    match name {
        "OK" => None,
        "InvalidConfig" => Some(LifeboatError::InvalidConfig as u32),
        "InvalidPasskeyFormat" => Some(LifeboatError::InvalidPasskeyFormat as u32),
        "EmptyAuthContexts" => Some(LifeboatError::EmptyAuthContexts as u32),
        "BatchedSelfCallForbidden" => Some(LifeboatError::BatchedSelfCallForbidden as u32),
        "ForbiddenSelfCall" => Some(LifeboatError::ForbiddenSelfCall as u32),
        "MissingPasskeySig" => Some(LifeboatError::MissingPasskeySig as u32),
        "QuantumCoSignRequired" => Some(LifeboatError::QuantumCoSignRequired as u32),
        "PqTierMismatch" => Some(LifeboatError::PqTierMismatch as u32),
        "WebAuthnAuthDataTooShort" => Some(LifeboatError::WebAuthnAuthDataTooShort as u32),
        "WebAuthnUserNotPresent" => Some(LifeboatError::WebAuthnUserNotPresent as u32),
        "WebAuthnUserNotVerified" => Some(LifeboatError::WebAuthnUserNotVerified as u32),
        "WebAuthnRpIdMismatch" => Some(LifeboatError::WebAuthnRpIdMismatch as u32),
        "WebAuthnChallengeMismatch" => Some(LifeboatError::WebAuthnChallengeMismatch as u32),
        "PasskeyCloneSuspected" => Some(LifeboatError::PasskeyCloneSuspected as u32),
        "RecoveryAlreadyPending" => Some(LifeboatError::RecoveryAlreadyPending as u32),
        "NoPendingRecovery" => Some(LifeboatError::NoPendingRecovery as u32),
        "RecoveryTimelockActive" => Some(LifeboatError::RecoveryTimelockActive as u32),
        "StaleRecoveryKey" => Some(LifeboatError::StaleRecoveryKey as u32),
        "SamePasskeyRecovery" => Some(LifeboatError::SamePasskeyRecovery as u32),
        "PasskeyFrozen" => Some(LifeboatError::PasskeyFrozen as u32),
        "InvalidLifeboatAddress" => Some(LifeboatError::InvalidLifeboatAddress as u32),
        "NoPendingLifeboat" => Some(LifeboatError::NoPendingLifeboat as u32),
        "LifeboatTimelockActive" => Some(LifeboatError::LifeboatTimelockActive as u32),
        "TooManySweepTokens" => Some(LifeboatError::TooManySweepTokens as u32),
        "MathOverflow" => Some(LifeboatError::MathOverflow as u32),
        other => panic!("Unknown error name in policy-matrix.json: {other}"),
    }
}

fn build_sig(h: &common::Harness, payload: &[u8; 32], mode: SignerMode) -> LifeboatSignatureV2 {
    LifeboatSignatureV2 {
        passkey: match mode {
            SignerMode::PasskeyOnly | SignerMode::BothKeys => {
                PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &h.sk, payload))
            }
            SignerMode::None | SignerMode::OfflineOnly => PasskeyAuth::None,
        },
        pq: match mode {
            SignerMode::OfflineOnly | SignerMode::BothKeys => h.pq.sign(&h.env, payload),
            SignerMode::None | SignerMode::PasskeyOnly => PqAuthV2::None,
        },
    }
}

fn new_passkey_v2(h: &common::Harness, seed_byte: u8) -> PasskeySignerV2 {
    let (_, pk) = p256_signer(seed_byte);
    PasskeySignerV2 {
        pubkey: BytesN::from_array(&h.env, &pk),
        cred_id: Bytes::from_slice(&h.env, &[seed_byte; 16]),
        rp_id_hash: OptionalBytes32::None,
        sign_count: 0,
        require_uv: true,
    }
}

fn run_matrix_cell(row_id: &str, mode: SignerMode) -> Result<(), LifeboatError> {
    let h = setup();
    let payload = [0x42u8; 32];
    let sig = build_sig(&h, &payload, mode);
    let empty_args: SorobanVec<Val> = SorobanVec::new(&h.env);

    match row_id {
        "transfer_within_allowance" => {
            call_check_auth(&h, payload, sig, make_transfer_ctx(&h, 35_0000000))
        }
        "transfer_over_allowance" => {
            call_check_auth(&h, payload, sig, make_transfer_ctx(&h, 150_0000000))
        }
        "transfer_while_frozen" => {
            invoke_self_no_args(&h, "freeze", 1, false, true);
            client(&h).freeze();
            call_check_auth(&h, payload, sig, make_transfer_ctx(&h, 10_0000000))
        }
        "token_approve" => {
            let mut args = SorobanVec::new(&h.env);
            args.push_back(h.account_id.to_val());
            args.push_back(h.recipient_id.to_val());
            args.push_back(10_0000000i128.into_val(&h.env));
            args.push_back(500u32.into_val(&h.env));
            let mut ctxs = SorobanVec::new(&h.env);
            ctxs.push_back(Context::Contract(ContractContext {
                contract: h.token_id.clone(),
                fn_name: Symbol::new(&h.env, "approve"),
                args,
            }));
            call_check_auth(&h, payload, sig, ctxs)
        }
        "foreign_contract_call" => {
            let mut args = SorobanVec::new(&h.env);
            args.push_back(h.account_id.to_val());
            args.push_back(h.recipient_id.to_val());
            args.push_back(10_0000000i128.into_val(&h.env));
            let mut ctxs = SorobanVec::new(&h.env);
            ctxs.push_back(Context::Contract(ContractContext {
                contract: h.extra_token_id.clone(),
                fn_name: symbol_short!("transfer"),
                args,
            }));
            call_check_auth(&h, payload, sig, ctxs)
        }
        "create_contract_host_fn" => {
            let mut ctxs = SorobanVec::new(&h.env);
            ctxs.push_back(Context::CreateContractHostFn(CreateContractHostFnContext {
                executable: ContractExecutable::Wasm(BytesN::from_array(&h.env, &[0x99u8; 32])),
                salt: BytesN::from_array(&h.env, &[0x12u8; 32]),
            }));
            call_check_auth(&h, payload, sig, ctxs)
        }
        "freeze" => call_check_auth(&h, payload, sig, make_self_ctx(&h, "freeze", empty_args)),
        "unfreeze" => call_check_auth(&h, payload, sig, make_self_ctx(&h, "unfreeze", empty_args)),
        "evacuate" => call_check_auth(&h, payload, sig, make_self_ctx(&h, "evacuate", empty_args)),
        "initiate_recovery" => {
            let mut args = SorobanVec::new(&h.env);
            args.push_back(new_passkey_v2(&h, 0x22).into_val(&h.env));
            call_check_auth(&h, payload, sig, make_self_ctx(&h, "initiate_recovery", args))
        }
        "veto_recovery" => {
            invoke_self_no_args(&h, "freeze", 1, false, true);
            client(&h).freeze();
            call_check_auth(&h, payload, sig, make_self_ctx(&h, "veto_recovery", empty_args))
        }
        "finalize_recovery" => {
            let np = new_passkey_v2(&h, 0x22);
            h.env.mock_all_auths();
            client(&h).initiate_recovery(&np);
            h.env.set_auths(&[]);
            h.env.ledger().with_mut(|l| l.timestamp += 95);
            client(&h).finalize_recovery();
            Ok(())
        }
        "rotate_passkey" => {
            let mut args = SorobanVec::new(&h.env);
            args.push_back(new_passkey_v2(&h, 0x33).into_val(&h.env));
            call_check_auth(&h, payload, sig, make_self_ctx(&h, "rotate_passkey", args))
        }
        "rotate_offline_key" => {
            let new_pq = TestPqKeypair::from_seed(TestPqTier::Dsa65, 0x77).public_key(&h.env);
            let mut args = SorobanVec::new(&h.env);
            args.push_back(new_pq.into_val(&h.env));
            call_check_auth(&h, payload, sig, make_self_ctx(&h, "rotate_offline_key", args))
        }
        "update_policy" => {
            let mut args = SorobanVec::new(&h.env);
            args.push_back(200_0000000i128.into_val(&h.env));
            args.push_back(86_400u64.into_val(&h.env));
            args.push_back(90u64.into_val(&h.env));
            args.push_back(90u64.into_val(&h.env));
            call_check_auth(&h, payload, sig, make_self_ctx(&h, "update_policy", args))
        }
        "set_sweep_tokens" => {
            let mut list = SorobanVec::new(&h.env);
            list.push_back(h.extra_token_id.clone());
            let mut args = SorobanVec::new(&h.env);
            args.push_back(list.into_val(&h.env));
            call_check_auth(&h, payload, sig, make_self_ctx(&h, "set_sweep_tokens", args))
        }
        "propose_lifeboat" => {
            let mut args = SorobanVec::new(&h.env);
            args.push_back(Address::generate(&h.env).into_val(&h.env));
            call_check_auth(&h, payload, sig, make_self_ctx(&h, "propose_lifeboat", args))
        }
        "cancel_lifeboat_change" => {
            call_check_auth(&h, payload, sig, make_self_ctx(&h, "cancel_lifeboat_change", empty_args))
        }
        "apply_lifeboat_change" => {
            let next_lb = Address::generate(&h.env);
            h.env.mock_all_auths();
            client(&h).propose_lifeboat(&next_lb);
            h.env.set_auths(&[]);
            h.env.ledger().with_mut(|l| l.timestamp += 95);
            client(&h).apply_lifeboat_change();
            Ok(())
        }
        "batched_self_call" => {
            let mut ctxs = make_self_ctx(&h, "freeze", empty_args);
            let t = make_transfer_ctx(&h, 10_0000000);
            ctxs.push_back(t.get(0).unwrap());
            call_check_auth(&h, payload, sig, ctxs)
        }
        "unknown_self_call" => {
            call_check_auth(&h, payload, sig, make_self_ctx(&h, "get_status", empty_args))
        }
        other => panic!("Unhandled policy-matrix row id: {other}"),
    }
}

#[test]
fn policy_matrix_errors_and_all_84_cells_match_contract() {
    let raw = include_str!("../../../policy-matrix.json");
    let json: serde_json::Value = serde_json::from_str(raw).expect("valid policy-matrix.json");

    let errors = json["errors"].as_array().expect("errors array");
    assert_eq!(errors.len(), 25);
    for entry in errors {
        let code = entry["code"].as_u64().unwrap() as u32;
        let name = entry["name"].as_str().unwrap();
        assert_eq!(error_code_from_name(name), Some(code), "Error mismatch for {name}");
    }

    let rows = json["rows"].as_array().expect("rows array");
    assert_eq!(rows.len(), 21);

    let combos = [
        ("none", SignerMode::None),
        ("passkey_only", SignerMode::PasskeyOnly),
        ("offline_only", SignerMode::OfflineOnly),
        ("both_keys", SignerMode::BothKeys),
    ];

    for row in rows {
        let id = row["id"].as_str().unwrap();
        for (col_key, mode) in combos {
            let expected_name = row[col_key].as_str().unwrap();
            let expected_code = error_code_from_name(expected_name);
            let actual = run_matrix_cell(id, mode);
            let actual_code = actual.err().map(|e| e as u32);
            assert_eq!(
                actual_code, expected_code,
                "Policy matrix mismatch at row='{id}', col='{col_key}': expected={expected_name}"
            );
        }
    }
}
