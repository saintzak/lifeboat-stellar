use lifeboat_account::types::{
    AccountConfig, LifeboatError, LifeboatSignature, PasskeyAuth, PasskeySigner, PqAuth,
    PqPublicKey, WebAuthnSig,
};
use lifeboat_account::{LifeboatAccount, LifeboatAccountClient};
use p256::ecdsa::{signature::Signer, Signature as P256Sig, SigningKey};
use proptest::prelude::*;
use sha2::{Digest, Sha256};
use soroban_sdk::{
    auth::{Context, ContractContext, CreateContractHostFnContext, CustomAccountInterface},
    crypto::Hash,
    symbol_short,
    testutils::{Address as _, EnvTestConfig, Ledger},
    token,
    xdr::{
        Hash as XdrHash, HashIdPreimage, HashIdPreimageSorobanAuthorization, Int128Parts, Limits,
        ScAddress, ScVal, SorobanAddressCredentials, SorobanAuthorizationEntry,
        SorobanAuthorizedFunction, SorobanAuthorizedInvocation, SorobanCredentials, VecM,
        WriteXdr,
    },
    Address, Bytes, BytesN, ContractExecutable, Env, IntoVal, Symbol, Val, Vec as SorobanVec,
};
#[allow(deprecated)]
use soroban_sdk::TryFromValForCheckAuthPayload;

const B64URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const DAILY_LIMIT: i128 = 100_0000000;
const WINDOW_SECS: u64 = 86_400;
const RECOVERY_DELAY_SECS: u64 = 90;
const GUARDIAN_COOLDOWN_SECS: u64 = 300;

fn b64url_32(input: &[u8; 32]) -> String {
    let mut out = Vec::with_capacity(43);
    let mut i = 0;
    while i < 30 {
        let (b0, b1, b2) = (input[i], input[i + 1], input[i + 2]);
        out.push(B64URL[(b0 >> 2) as usize]);
        out.push(B64URL[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize]);
        out.push(B64URL[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize]);
        out.push(B64URL[(b2 & 0x3f) as usize]);
        i += 3;
    }
    let (b0, b1) = (input[30], input[31]);
    out.push(B64URL[(b0 >> 2) as usize]);
    out.push(B64URL[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize]);
    out.push(B64URL[((b1 & 0x0f) << 2) as usize]);
    String::from_utf8(out).unwrap()
}

fn make_hash(env: &Env, bytes: [u8; 32]) -> Hash<32> {
    #[allow(deprecated)]
    <Hash<32> as TryFromValForCheckAuthPayload<Env, Val>>::try_from_val_for_check_auth_payload(
        env,
        &BytesN::from_array(env, &bytes).to_val(),
    )
    .unwrap()
}

fn call_check_auth(
    h: &Harness,
    payload: [u8; 32],
    sig: LifeboatSignature,
    ctxs: SorobanVec<Context>,
) -> Result<(), LifeboatError> {
    let payload_hash = make_hash(&h.env, payload);
    h.env.as_contract(&h.account_id, || {
        <LifeboatAccount as CustomAccountInterface>::__check_auth(
            h.env.clone(),
            payload_hash,
            sig,
            ctxs,
        )
    })
}

fn p256_signer(seed_byte: u8) -> (SigningKey, [u8; 65]) {
    let sk = SigningKey::from_slice(&[seed_byte; 32]).unwrap();
    let encoded = sk.verifying_key().to_encoded_point(false);
    let pk: [u8; 65] = encoded.as_bytes().try_into().unwrap();
    (sk, pk)
}

fn sign_webauthn(env: &Env, sk: &SigningKey, payload: &[u8; 32]) -> WebAuthnSig {
    let mut auth_data = vec![0x42u8; 32];
    auth_data.push(0x05);
    auth_data.extend_from_slice(&[0u8; 4]);
    let challenge = b64url_32(payload);
    let cd_json = format!(
        "{{\"type\":\"webauthn.get\",\"challenge\":\"{}\",\"origin\":\"https://lifeboat.localhost\"}}",
        challenge
    );
    let cd_hash = Sha256::digest(cd_json.as_bytes());
    let mut signed_msg = auth_data.clone();
    signed_msg.extend_from_slice(&cd_hash);

    let sig: P256Sig = sk.sign(&signed_msg);
    let sig = sig.normalize_s().unwrap_or(sig);
    let sig_bytes: [u8; 64] = sig.to_bytes().into();

    WebAuthnSig {
        authenticator_data: Bytes::from_slice(env, &auth_data),
        client_data_json: Bytes::from_slice(env, cd_json.as_bytes()),
        signature: BytesN::from_array(env, &sig_bytes),
    }
}

fn load_noble_case(env: &Env, tier: &str) -> (PqPublicKey, [u8; 32], PqAuth) {
    let raw = include_str!("../../mldsa-verifier/tests/vectors.json");
    let v: serde_json::Value = serde_json::from_str(raw).unwrap();
    let d = &v[tier];
    let pk_bytes = hex::decode(d["pkHex"].as_str().unwrap()).unwrap();
    let msg_bytes = hex::decode(d["msgHex"].as_str().unwrap()).unwrap();
    let sig_bytes = hex::decode(d["sigHex"].as_str().unwrap()).unwrap();
    if tier == "dsa44" {
        (
            PqPublicKey::Dsa44(BytesN::from_array(env, pk_bytes.as_slice().try_into().unwrap())),
            msg_bytes.as_slice().try_into().unwrap(),
            PqAuth::Dsa44(BytesN::from_array(env, sig_bytes.as_slice().try_into().unwrap())),
        )
    } else {
        (
            PqPublicKey::Dsa65(BytesN::from_array(env, pk_bytes.as_slice().try_into().unwrap())),
            msg_bytes.as_slice().try_into().unwrap(),
            PqAuth::Dsa65(BytesN::from_array(env, sig_bytes.as_slice().try_into().unwrap())),
        )
    }
}

struct Harness {
    env: Env,
    account_id: Address,
    token_id: Address,
    sk: SigningKey,
    noble_payload: [u8; 32],
    noble_sig: PqAuth,
}

fn setup() -> Harness {
    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.ledger().with_mut(|l| {
        l.timestamp = 1_797_000_000;
        l.sequence_number = 100;
    });

    let admin = Address::generate(&env);
    let token_contract = env.register_stellar_asset_contract_v2(admin);
    let token_id = token_contract.address();

    let (sk, pk_bytes) = p256_signer(0x11);
    let passkey = PasskeySigner {
        pubkey: BytesN::from_array(&env, &pk_bytes),
        cred_id: Bytes::from_slice(&env, b"cred-primary-01"),
    };
    let (pq_pk, noble_payload, noble_sig) = load_noble_case(&env, "dsa65");
    let cfg = AccountConfig {
        spend_token: token_id.clone(),
        daily_limit: DAILY_LIMIT,
        window_secs: WINDOW_SECS,
        recovery_delay_secs: RECOVERY_DELAY_SECS,
        guardian_cooldown_secs: GUARDIAN_COOLDOWN_SECS,
    };

    let account_id = env.register(LifeboatAccount, (passkey, pq_pk, cfg));

    let sac_admin = token::StellarAssetClient::new(&env, &token_id);
    env.mock_all_auths();
    sac_admin.mint(&account_id, &10_000_0000000);
    env.set_auths(&[]);

    Harness {
        env,
        account_id,
        token_id,
        sk,
        noble_payload,
        noble_sig,
    }
}

fn transfer_context(env: &Env, token: &Address, from: &Address, to: &Address, amount: i128) -> Context {
    let mut args: SorobanVec<Val> = SorobanVec::new(env);
    args.push_back(from.into_val(env));
    args.push_back(to.into_val(env));
    args.push_back(amount.into_val(env));
    Context::Contract(ContractContext {
        contract: token.clone(),
        fn_name: symbol_short!("transfer"),
        args,
    })
}

fn self_context(env: &Env, account: &Address, fn_name: &str) -> Context {
    Context::Contract(ContractContext {
        contract: account.clone(),
        fn_name: Symbol::new(env, fn_name),
        args: SorobanVec::new(env),
    })
}

fn build_signed_sac_transfer_auth(
    env: &Env,
    token_id: &Address,
    from: &Address,
    to: &Address,
    amount: i128,
    nonce: i64,
    sk: &SigningKey,
) -> SorobanAuthorizationEntry {
    let xdr_token: ScAddress = token_id.clone().try_into().unwrap();
    let xdr_from: ScAddress = from.clone().try_into().unwrap();
    let xdr_to: ScAddress = to.clone().try_into().unwrap();
    let xdr_args: VecM<ScVal> = vec![
        ScVal::Address(xdr_from.clone()),
        ScVal::Address(xdr_to),
        ScVal::I128(Int128Parts {
            hi: (amount >> 64) as i64,
            lo: amount as u64,
        }),
    ]
    .try_into()
    .unwrap();

    let root_invocation = SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(soroban_sdk::xdr::InvokeContractArgs {
            contract_address: xdr_token,
            function_name: "transfer".try_into().unwrap(),
            args: xdr_args,
        }),
        sub_invocations: Default::default(),
    };
    let expiration = env.ledger().sequence() + 100;
    let net_id: [u8; 32] = env.ledger().network_id().into();
    let preimage = HashIdPreimage::SorobanAuthorization(HashIdPreimageSorobanAuthorization {
        network_id: XdrHash(net_id),
        nonce,
        signature_expiration_ledger: expiration,
        invocation: root_invocation.clone(),
    });
    let preimage_bytes = preimage.to_xdr(Limits::none()).unwrap();
    let payload: [u8; 32] = Sha256::digest(&preimage_bytes).into();

    let sig = LifeboatSignature {
        passkey: PasskeyAuth::WebAuthn(sign_webauthn(env, sk, &payload)),
        pq: PqAuth::None,
    };
    let sig_val: ScVal = (&sig).try_into().unwrap();

    SorobanAuthorizationEntry {
        credentials: SorobanCredentials::Address(SorobanAddressCredentials {
            address: xdr_from,
            nonce,
            signature_expiration_ledger: expiration,
            signature: sig_val,
        }),
        root_invocation,
    }
}

#[test]
fn real_sac_transfer_tier1_passkey_only_moves_funds_and_tracks_allowance() {
    let h = setup();
    let recipient = Address::generate(&h.env);
    let token_client = token::Client::new(&h.env, &h.token_id);
    let account_client = LifeboatAccountClient::new(&h.env, &h.account_id);

    let auth_entry = build_signed_sac_transfer_auth(
        &h.env,
        &h.token_id,
        &h.account_id,
        &recipient,
        40_0000000,
        1001,
        &h.sk,
    );
    h.env.set_auths(&[auth_entry]);
    token_client.transfer(&h.account_id, &recipient, &40_0000000);
    h.env.set_auths(&[]);

    assert_eq!(token_client.balance(&recipient), 40_0000000);
    let status = account_client.get_status();
    assert_eq!(status.spent_in_window, 40_0000000);
    assert_eq!(status.remaining_daily_allowance, 60_0000000);
}

#[test]
fn tier2_and_approve_bypass_block_enforce_quantum_cosign_with_noble_mldsa65() {
    let h = setup();
    let recipient = Address::generate(&h.env);
    let account_client = LifeboatAccountClient::new(&h.env, &h.account_id);

    let mut ctxs = SorobanVec::new(&h.env);
    ctxs.push_back(transfer_context(&h.env, &h.token_id, &h.account_id, &recipient, 2_500_0000000));
    let pk_only_sig = LifeboatSignature {
        passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &h.sk, &h.noble_payload)),
        pq: PqAuth::None,
    };
    assert_eq!(
        call_check_auth(&h, h.noble_payload, pk_only_sig.clone(), ctxs.clone()),
        Err(LifeboatError::QuantumCoSignRequired)
    );

    let mut approve_args: SorobanVec<Val> = SorobanVec::new(&h.env);
    approve_args.push_back(h.account_id.into_val(&h.env));
    approve_args.push_back(recipient.into_val(&h.env));
    approve_args.push_back(1i128.into_val(&h.env));
    approve_args.push_back(999_999u32.into_val(&h.env));
    let mut approve_ctxs = SorobanVec::new(&h.env);
    approve_ctxs.push_back(Context::Contract(ContractContext {
        contract: h.token_id.clone(),
        fn_name: symbol_short!("approve"),
        args: approve_args,
    }));
    assert_eq!(
        call_check_auth(&h, h.noble_payload, pk_only_sig.clone(), approve_ctxs),
        Err(LifeboatError::QuantumCoSignRequired)
    );

    let mut batch_ctxs = SorobanVec::new(&h.env);
    batch_ctxs.push_back(transfer_context(&h.env, &h.token_id, &h.account_id, &recipient, 60_0000000));
    batch_ctxs.push_back(transfer_context(&h.env, &h.token_id, &h.account_id, &recipient, 50_0000000));
    assert_eq!(
        call_check_auth(&h, h.noble_payload, pk_only_sig, batch_ctxs),
        Err(LifeboatError::QuantumCoSignRequired)
    );

    let dual_sig = LifeboatSignature {
        passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &h.sk, &h.noble_payload)),
        pq: h.noble_sig.clone(),
    };
    assert_eq!(call_check_auth(&h, h.noble_payload, dual_sig, ctxs), Ok(()));
    assert_eq!(account_client.get_status().spent_in_window, 0);
}

#[test]
fn pq_recovery_timelock_cancel_cooldown_and_finalization_work_end_to_end() {
    let h = setup();
    let account_client = LifeboatAccountClient::new(&h.env, &h.account_id);

    let (sk2, pk2_bytes) = p256_signer(0x22);
    let replacement_passkey = PasskeySigner {
        pubkey: BytesN::from_array(&h.env, &pk2_bytes),
        cred_id: Bytes::from_slice(&h.env, b"cred-backup-02"),
    };

    let mut init_ctxs = SorobanVec::new(&h.env);
    init_ctxs.push_back(self_context(&h.env, &h.account_id, "initiate_recovery"));
    let pq_only = LifeboatSignature {
        passkey: PasskeyAuth::None,
        pq: h.noble_sig.clone(),
    };
    assert_eq!(
        call_check_auth(&h, h.noble_payload, pq_only.clone(), init_ctxs.clone()),
        Ok(())
    );

    h.env.mock_all_auths();
    let pending = account_client.initiate_recovery(&replacement_passkey);
    assert_eq!(pending.eta_timestamp, 1_797_000_000 + RECOVERY_DELAY_SECS);
    h.env.set_auths(&[]);

    assert_eq!(
        account_client.try_finalize_recovery(),
        Err(Ok(LifeboatError::RecoveryTimelockActive))
    );

    let mut cancel_ctxs = SorobanVec::new(&h.env);
    cancel_ctxs.push_back(self_context(&h.env, &h.account_id, "cancel_recovery"));
    let pk_only = LifeboatSignature {
        passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &h.sk, &h.noble_payload)),
        pq: PqAuth::None,
    };
    assert_eq!(
        call_check_auth(&h, h.noble_payload, pk_only, cancel_ctxs),
        Ok(())
    );
    h.env.mock_all_auths();
    let cooldown_until = account_client.cancel_recovery();
    assert_eq!(cooldown_until, 1_797_000_000 + GUARDIAN_COOLDOWN_SECS);
    h.env.set_auths(&[]);

    assert_eq!(
        call_check_auth(&h, h.noble_payload, pq_only.clone(), init_ctxs.clone()),
        Err(LifeboatError::RecoveryInCooldown)
    );

    h.env.ledger().with_mut(|l| l.timestamp = cooldown_until + 1);
    assert_eq!(
        call_check_auth(&h, h.noble_payload, pq_only, init_ctxs),
        Ok(())
    );
    h.env.mock_all_auths();
    account_client.initiate_recovery(&replacement_passkey);
    h.env.set_auths(&[]);

    h.env.ledger().with_mut(|l| l.timestamp += RECOVERY_DELAY_SECS);
    let active = account_client.finalize_recovery();
    assert_eq!(active, replacement_passkey);

    let recipient = Address::generate(&h.env);
    let mut spend_ctxs = SorobanVec::new(&h.env);
    spend_ctxs.push_back(transfer_context(&h.env, &h.token_id, &h.account_id, &recipient, 15_0000000));
    let new_pk_sig = LifeboatSignature {
        passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &sk2, &h.noble_payload)),
        pq: PqAuth::None,
    };
    assert_eq!(
        call_check_auth(&h, h.noble_payload, new_pk_sig, spend_ctxs.clone()),
        Ok(())
    );

    let old_pk_sig = LifeboatSignature {
        passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &h.sk, &h.noble_payload)),
        pq: PqAuth::None,
    };
    let trap_check = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        call_check_auth(&h, h.noble_payload, old_pk_sig, spend_ctxs)
    }));
    assert!(trap_check.is_err());
}

#[test]
fn daily_allowance_resets_after_window_and_dsa44_plus_tier_mismatch_work() {
    let h = setup();
    let recipient = Address::generate(&h.env);
    let account_client = LifeboatAccountClient::new(&h.env, &h.account_id);

    let mut ctxs = SorobanVec::new(&h.env);
    ctxs.push_back(transfer_context(&h.env, &h.token_id, &h.account_id, &recipient, 90_0000000));
    let pk_only = LifeboatSignature {
        passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &h.sk, &h.noble_payload)),
        pq: PqAuth::None,
    };
    assert_eq!(call_check_auth(&h, h.noble_payload, pk_only.clone(), ctxs.clone()), Ok(()));
    assert_eq!(account_client.get_status().remaining_daily_allowance, 10_0000000);

    h.env.ledger().with_mut(|l| l.timestamp += WINDOW_SECS);
    assert_eq!(account_client.get_status().remaining_daily_allowance, DAILY_LIMIT);
    assert_eq!(call_check_auth(&h, h.noble_payload, pk_only, ctxs), Ok(()));
    assert_eq!(account_client.get_status().spent_in_window, 90_0000000);

    let (pk44, p44, sig44) = load_noble_case(&h.env, "dsa44");
    let mut over_ctxs = SorobanVec::new(&h.env);
    over_ctxs.push_back(transfer_context(&h.env, &h.token_id, &h.account_id, &recipient, 200_0000000));
    assert_eq!(
        call_check_auth(
            &h,
            p44,
            LifeboatSignature {
                passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &h.sk, &p44)),
                pq: sig44.clone(),
            },
            over_ctxs.clone()
        ),
        Err(LifeboatError::PqTierMismatch)
    );

    h.env.mock_all_auths();
    account_client.rotate_pq_key(&pk44);
    h.env.set_auths(&[]);
    assert_eq!(account_client.get_status().pq_tier, 44);
    assert_eq!(
        call_check_auth(
            &h,
            p44,
            LifeboatSignature {
                passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &h.sk, &p44)),
                pq: sig44,
            },
            over_ctxs
        ),
        Ok(())
    );
}

#[test]
fn rejects_bad_webauthn_challenge_missing_up_flag_batched_self_calls_and_forbidden_self_calls() {
    let h = setup();
    let recipient = Address::generate(&h.env);

    let mut bad_webauthn = sign_webauthn(&h.env, &h.sk, &[0xffu8; 32]);
    let mut ctxs = SorobanVec::new(&h.env);
    ctxs.push_back(transfer_context(&h.env, &h.token_id, &h.account_id, &recipient, 5_0000000));
    assert_eq!(
        call_check_auth(
            &h,
            h.noble_payload,
            LifeboatSignature {
                passkey: PasskeyAuth::WebAuthn(bad_webauthn),
                pq: PqAuth::None
            },
            ctxs.clone()
        ),
        Err(LifeboatError::WebAuthnChallengeMismatch)
    );

    bad_webauthn = sign_webauthn(&h.env, &h.sk, &h.noble_payload);
    let mut ad = vec![0x42u8; 32];
    ad.push(0x00);
    ad.extend_from_slice(&[0u8; 4]);
    bad_webauthn.authenticator_data = Bytes::from_slice(&h.env, &ad);
    assert_eq!(
        call_check_auth(
            &h,
            h.noble_payload,
            LifeboatSignature {
                passkey: PasskeyAuth::WebAuthn(bad_webauthn),
                pq: PqAuth::None
            },
            ctxs
        ),
        Err(LifeboatError::WebAuthnUserNotPresent)
    );

    let mut mixed = SorobanVec::new(&h.env);
    mixed.push_back(self_context(&h.env, &h.account_id, "initiate_recovery"));
    mixed.push_back(transfer_context(&h.env, &h.token_id, &h.account_id, &recipient, 1_0000000));
    let dual = LifeboatSignature {
        passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &h.sk, &h.noble_payload)),
        pq: h.noble_sig.clone(),
    };
    assert_eq!(
        call_check_auth(&h, h.noble_payload, dual.clone(), mixed),
        Err(LifeboatError::BatchedSelfCallForbidden)
    );

    let mut unknown_self = SorobanVec::new(&h.env);
    unknown_self.push_back(self_context(&h.env, &h.account_id, "nonexistent_admin"));
    assert_eq!(
        call_check_auth(&h, h.noble_payload, dual.clone(), unknown_self),
        Err(LifeboatError::ForbiddenSelfCall)
    );

    let mut policy_ctx = SorobanVec::new(&h.env);
    policy_ctx.push_back(self_context(&h.env, &h.account_id, "update_policy"));
    assert_eq!(
        call_check_auth(
            &h,
            h.noble_payload,
            LifeboatSignature {
                passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &h.sk, &h.noble_payload)),
                pq: PqAuth::None
            },
            policy_ctx.clone()
        ),
        Err(LifeboatError::QuantumCoSignRequired)
    );
    assert_eq!(call_check_auth(&h, h.noble_payload, dual, policy_ctx), Ok(()));
}

#[test]
fn foreign_contract_create_host_fn_cooldown_boundary_and_wrong_passkey_key_enforced() {
    let h = setup();
    let recipient = Address::generate(&h.env);
    let foreign_contract = Address::generate(&h.env);
    let pk_only = LifeboatSignature {
        passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &h.sk, &h.noble_payload)),
        pq: PqAuth::None,
    };

    // 1. Foreign contract calling transfer(...) cannot masquerade as spend_token Tier-1 spend
    let mut foreign_ctxs = SorobanVec::new(&h.env);
    foreign_ctxs.push_back(transfer_context(
        &h.env,
        &foreign_contract,
        &h.account_id,
        &recipient,
        5_0000000,
    ));
    assert_eq!(
        call_check_auth(&h, h.noble_payload, pk_only.clone(), foreign_ctxs),
        Err(LifeboatError::QuantumCoSignRequired)
    );

    // 2. Host CreateContract invocation forces Tier-2 quantum co-sign
    let mut create_ctxs = SorobanVec::new(&h.env);
    create_ctxs.push_back(Context::CreateContractHostFn(CreateContractHostFnContext {
        executable: ContractExecutable::Wasm(BytesN::from_array(&h.env, &[0xabu8; 32])),
        salt: BytesN::from_array(&h.env, &[0x01u8; 32]),
    }));
    assert_eq!(
        call_check_auth(&h, h.noble_payload, pk_only.clone(), create_ctxs),
        Err(LifeboatError::QuantumCoSignRequired)
    );

    // 3. Cooldown exact boundary: rejected at cooldown_until - 1, allowed at cooldown_until
    let account_client = LifeboatAccountClient::new(&h.env, &h.account_id);
    let (_sk2, pk2_bytes) = p256_signer(0x22);
    let replacement = PasskeySigner {
        pubkey: BytesN::from_array(&h.env, &pk2_bytes),
        cred_id: Bytes::from_slice(&h.env, b"cred-boundary-02"),
    };
    h.env.mock_all_auths();
    account_client.initiate_recovery(&replacement);
    let cooldown_until = account_client.cancel_recovery();
    h.env.set_auths(&[]);

    let pq_only = LifeboatSignature {
        passkey: PasskeyAuth::None,
        pq: h.noble_sig.clone(),
    };
    let mut init_ctxs = SorobanVec::new(&h.env);
    init_ctxs.push_back(self_context(&h.env, &h.account_id, "initiate_recovery"));

    h.env.ledger().with_mut(|l| l.timestamp = cooldown_until - 1);
    assert_eq!(
        call_check_auth(&h, h.noble_payload, pq_only.clone(), init_ctxs.clone()),
        Err(LifeboatError::RecoveryInCooldown)
    );

    h.env.ledger().with_mut(|l| l.timestamp = cooldown_until);
    assert_eq!(
        call_check_auth(&h, h.noble_payload, pq_only, init_ctxs),
        Ok(())
    );

    // 4. Valid WebAuthn structure signed by wrong P-256 private key traps in secp256r1_verify
    let (wrong_sk, _) = p256_signer(0x99);
    let wrong_sig = LifeboatSignature {
        passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &wrong_sk, &h.noble_payload)),
        pq: PqAuth::None,
    };
    let mut spend_ctxs = SorobanVec::new(&h.env);
    spend_ctxs.push_back(transfer_context(
        &h.env,
        &h.token_id,
        &h.account_id,
        &recipient,
        5_0000000,
    ));
    let trap_check = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        call_check_auth(&h, h.noble_payload, wrong_sig, spend_ctxs)
    }));
    assert!(trap_check.is_err());
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: 256,
        failure_persistence: None,
        .. ProptestConfig::default()
    })]
    #[test]
    fn passkey_only_spend_never_exceeds_daily_limit_within_any_window(
        ops in proptest::collection::vec((1i128..=150_0000000i128, 0u64..=50_000u64), 1..14)
    ) {
        let h = setup();
        let recipient = Address::generate(&h.env);
        let account_client = LifeboatAccountClient::new(&h.env, &h.account_id);
        let payload = [0x33u8; 32];
        let pk_sig = LifeboatSignature {
            passkey: PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &h.sk, &payload)),
            pq: PqAuth::None,
        };

        let mut stored_window_start = 1_797_000_000u64;
        let mut stored_spent = 0i128;
        let mut accepted_spends: Vec<(u64, i128)> = Vec::new();

        for (amount, dt) in ops {
            h.env.ledger().with_mut(|l| l.timestamp += dt);
            let now = h.env.ledger().timestamp();
            let (eff_start, eff_spent) = if now >= stored_window_start + WINDOW_SECS {
                (now, 0i128)
            } else {
                (stored_window_start, stored_spent)
            };

            let mut ctxs = SorobanVec::new(&h.env);
            ctxs.push_back(transfer_context(&h.env, &h.token_id, &h.account_id, &recipient, amount));
            let res = call_check_auth(&h, payload, pk_sig.clone(), ctxs);
            if eff_spent + amount <= DAILY_LIMIT {
                prop_assert_eq!(res, Ok(()));
                stored_window_start = eff_start;
                stored_spent = eff_spent + amount;
                accepted_spends.push((now, amount));
            } else {
                prop_assert_eq!(res, Err(LifeboatError::QuantumCoSignRequired));
            }
            prop_assert!(stored_spent <= DAILY_LIMIT);

            // Fixed-window bound: across any 24h interval [now - WINDOW_SECS, now], total Tier-1 spend <= 2x daily_limit.
            let sliding_sum: i128 = accepted_spends
                .iter()
                .filter(|(ts, _)| *ts >= now.saturating_sub(WINDOW_SECS) && *ts <= now)
                .map(|(_, a)| *a)
                .sum();
            prop_assert!(sliding_sum <= DAILY_LIMIT * 2);

            let expected_view_spent = if now >= stored_window_start + WINDOW_SECS {
                0
            } else {
                stored_spent
            };
            prop_assert_eq!(account_client.get_status().spent_in_window, expected_view_spent);
        }
    }
}
