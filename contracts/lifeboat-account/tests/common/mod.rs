#![allow(dead_code)]

use lifeboat_account::types::{
    LifeboatError, LifeboatSignatureV2, OptionalBytes32, PasskeyAuth, PasskeySignerV2,
    PolicyConfigV2, PqAuthV2, PqPublicKeyV2, WebAuthnSig,
};
use lifeboat_account::{LifeboatAccount, LifeboatAccountClient};
use ml_dsa::{Keypair, MlDsa44, MlDsa65, MlDsa87, SigningKey};
use p256::ecdsa::{signature::Signer, Signature as P256Sig, SigningKey as P256Sk};
use sha2::{Digest, Sha256};
use soroban_sdk::{
    auth::{Context, ContractContext, CustomAccountInterface},
    crypto::Hash,
    testutils::{Address as _, EnvTestConfig, Ledger},
    token,
    xdr::{
        Hash as XdrHash, HashIdPreimage, HashIdPreimageSorobanAuthorization, Limits, ScAddress,
        ScVal, SorobanAddressCredentials, SorobanAuthorizationEntry, SorobanAuthorizedFunction,
        SorobanAuthorizedInvocation, SorobanCredentials, VecM, WriteXdr,
    },
    Address, Bytes, BytesN, Env, IntoVal, Symbol, TryFromVal, Val, Vec as SorobanVec,
};
#[allow(deprecated)]
use soroban_sdk::TryFromValForCheckAuthPayload;

pub const B64URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
pub const DAILY_LIMIT: i128 = 100_0000000;
pub const WINDOW_SECS: u64 = 86_400;
pub const RECOVERY_DELAY_SECS: u64 = 90;
pub const LIFEBOAT_DELAY_SECS: u64 = 90;

pub fn b64url_32(input: &[u8; 32]) -> String {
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

pub fn make_hash(env: &Env, bytes: [u8; 32]) -> Hash<32> {
    #[allow(deprecated)]
    <Hash<32> as TryFromValForCheckAuthPayload<Env, Val>>::try_from_val_for_check_auth_payload(
        env,
        &BytesN::from_array(env, &bytes).to_val(),
    )
    .unwrap()
}

pub fn p256_signer(seed_byte: u8) -> (P256Sk, [u8; 65]) {
    let sk = P256Sk::from_slice(&[seed_byte; 32]).unwrap();
    let encoded = sk.verifying_key().to_encoded_point(false);
    let pk: [u8; 65] = encoded.as_bytes().try_into().unwrap();
    (sk, pk)
}

pub fn sign_webauthn_with_opts(
    env: &Env,
    sk: &P256Sk,
    payload: &[u8; 32],
    rp_id: &str,
    flags: u8,
    sign_count: u32,
    cd_json_override: Option<&[u8]>,
) -> WebAuthnSig {
    let rp_hash = Sha256::digest(rp_id.as_bytes());
    let mut auth_data = rp_hash.to_vec();
    auth_data.push(flags);
    auth_data.extend_from_slice(&sign_count.to_be_bytes());

    let default_cd = format!(
        "{{\"type\":\"webauthn.get\",\"challenge\":\"{}\",\"origin\":\"https://{}\"}}",
        b64url_32(payload),
        rp_id
    );
    let cd_bytes = cd_json_override.unwrap_or_else(|| default_cd.as_bytes());
    let cd_hash = Sha256::digest(cd_bytes);
    let mut signed_msg = auth_data.clone();
    signed_msg.extend_from_slice(&cd_hash);

    let sig: P256Sig = sk.sign(&signed_msg);
    let sig = sig.normalize_s().unwrap_or(sig);
    let sig_bytes: [u8; 64] = sig.to_bytes().into();

    WebAuthnSig {
        authenticator_data: Bytes::from_slice(env, &auth_data),
        client_data_json: Bytes::from_slice(env, cd_bytes),
        signature: BytesN::from_array(env, &sig_bytes),
    }
}

pub fn sign_webauthn(env: &Env, sk: &P256Sk, payload: &[u8; 32]) -> WebAuthnSig {
    sign_webauthn_with_opts(env, sk, payload, "lifeboat.localhost", 0x05, 0, None)
}

#[derive(Clone, Copy)]
pub enum TestPqTier {
    Dsa44,
    Dsa65,
    Dsa87,
}

pub enum TestPqKeypair {
    Dsa44(SigningKey<MlDsa44>),
    Dsa65(SigningKey<MlDsa65>),
    Dsa87(SigningKey<MlDsa87>),
}

impl TestPqKeypair {
    pub fn from_seed(tier: TestPqTier, seed_byte: u8) -> Self {
        let seed = [seed_byte; 32].into();
        match tier {
            TestPqTier::Dsa44 => Self::Dsa44(SigningKey::<MlDsa44>::from_seed(&seed)),
            TestPqTier::Dsa65 => Self::Dsa65(SigningKey::<MlDsa65>::from_seed(&seed)),
            TestPqTier::Dsa87 => Self::Dsa87(SigningKey::<MlDsa87>::from_seed(&seed)),
        }
    }

    pub fn public_key(&self, env: &Env) -> PqPublicKeyV2 {
        match self {
            Self::Dsa44(sk) => {
                let raw: [u8; 1312] = sk.verifying_key().encode().as_slice().try_into().unwrap();
                PqPublicKeyV2::Dsa44(BytesN::from_array(env, &raw))
            }
            Self::Dsa65(sk) => {
                let raw: [u8; 1952] = sk.verifying_key().encode().as_slice().try_into().unwrap();
                PqPublicKeyV2::Dsa65(BytesN::from_array(env, &raw))
            }
            Self::Dsa87(sk) => {
                let raw: [u8; 2592] = sk.verifying_key().encode().as_slice().try_into().unwrap();
                PqPublicKeyV2::Dsa87(BytesN::from_array(env, &raw))
            }
        }
    }

    pub fn sign(&self, env: &Env, payload: &[u8; 32]) -> PqAuthV2 {
        let ctx = lifeboat_account::types::AUTH_CONTEXT;
        match self {
            Self::Dsa44(sk) => {
                let sig = sk.expanded_key().sign_deterministic(payload, ctx).unwrap();
                let raw: [u8; 2420] = sig.encode().as_slice().try_into().unwrap();
                PqAuthV2::Dsa44(BytesN::from_array(env, &raw))
            }
            Self::Dsa65(sk) => {
                let sig = sk.expanded_key().sign_deterministic(payload, ctx).unwrap();
                let raw: [u8; 3309] = sig.encode().as_slice().try_into().unwrap();
                PqAuthV2::Dsa65(BytesN::from_array(env, &raw))
            }
            Self::Dsa87(sk) => {
                let sig = sk.expanded_key().sign_deterministic(payload, ctx).unwrap();
                let raw: [u8; 4627] = sig.encode().as_slice().try_into().unwrap();
                PqAuthV2::Dsa87(BytesN::from_array(env, &raw))
            }
        }
    }
}

pub struct Harness {
    pub env: Env,
    pub account_id: Address,
    pub token_id: Address,
    pub extra_token_id: Address,
    pub lifeboat_id: Address,
    pub recipient_id: Address,
    pub sk: P256Sk,
    pub pq: TestPqKeypair,
}

pub fn setup_with_options(
    tier: TestPqTier,
    window_secs: u64,
    rp_id_pin: Option<&str>,
    initial_sign_count: u32,
    require_uv: bool,
) -> Harness {
    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.ledger().with_mut(|l| {
        l.timestamp = 1_797_000_000;
        l.sequence_number = 100;
    });

    let admin_a = Address::generate(&env);
    let token_id = env.register_stellar_asset_contract_v2(admin_a).address();
    let admin_b = Address::generate(&env);
    let extra_token_id = env.register_stellar_asset_contract_v2(admin_b).address();
    let lifeboat_id = Address::generate(&env);
    let recipient_id = Address::generate(&env);

    let (sk, pk_bytes) = p256_signer(0x11);
    let rp_id_hash = match rp_id_pin {
        Some(rp) => {
            let h: [u8; 32] = Sha256::digest(rp.as_bytes()).into();
            OptionalBytes32::Some(BytesN::from_array(&env, &h))
        }
        None => OptionalBytes32::None,
    };
    let passkey = PasskeySignerV2 {
        pubkey: BytesN::from_array(&env, &pk_bytes),
        cred_id: Bytes::from_slice(&env, b"cred-primary-01"),
        rp_id_hash,
        sign_count: initial_sign_count,
        require_uv,
    };
    let pq = TestPqKeypair::from_seed(tier, 0x65);
    let pq_pk = pq.public_key(&env);
    let cfg = PolicyConfigV2 {
        spend_token: token_id.clone(),
        daily_limit: DAILY_LIMIT,
        window_secs,
        recovery_delay_secs: RECOVERY_DELAY_SECS,
        lifeboat_delay_secs: LIFEBOAT_DELAY_SECS,
    };

    let mut sweep = SorobanVec::new(&env);
    sweep.push_back(extra_token_id.clone());

    let account_id = env.register(
        LifeboatAccount,
        (passkey, pq_pk, cfg, lifeboat_id.clone(), sweep),
    );

    env.mock_all_auths();
    token::StellarAssetClient::new(&env, &token_id).mint(&account_id, &10_000_0000000);
    token::StellarAssetClient::new(&env, &extra_token_id).mint(&account_id, &420_0000000);
    env.set_auths(&[]);

    Harness {
        env,
        account_id,
        token_id,
        extra_token_id,
        lifeboat_id,
        recipient_id,
        sk,
        pq,
    }
}

pub fn setup() -> Harness {
    setup_with_options(TestPqTier::Dsa65, WINDOW_SECS, None, 0, true)
}

pub fn call_check_auth(
    h: &Harness,
    payload: [u8; 32],
    sig: LifeboatSignatureV2,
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

pub fn build_auth_entry_and_sign<F>(
    h: &Harness,
    contract_id: &Address,
    fn_name: &str,
    args: SorobanVec<Val>,
    nonce: i64,
    sig_expiry: u32,
    signer: F,
) where
    F: FnOnce(&[u8; 32]) -> LifeboatSignatureV2,
{
    let network_id = XdrHash(h.env.ledger().network_id().to_array());
    let sc_addr = ScAddress::try_from(&h.account_id).unwrap();
    let sc_contract = ScAddress::try_from(contract_id).unwrap();

    let mut sc_args = Vec::with_capacity(args.len() as usize);
    for v in args.iter() {
        sc_args.push(ScVal::try_from_val(&h.env, &v).unwrap());
    }

    let function = SorobanAuthorizedFunction::ContractFn(soroban_sdk::xdr::InvokeContractArgs {
        contract_address: sc_contract,
        function_name: fn_name.try_into().unwrap(),
        args: VecM::try_from(sc_args).unwrap(),
    });
    let root_invocation = SorobanAuthorizedInvocation {
        function,
        sub_invocations: VecM::default(),
    };
    let preimage = HashIdPreimage::SorobanAuthorization(HashIdPreimageSorobanAuthorization {
        network_id,
        nonce,
        signature_expiration_ledger: sig_expiry,
        invocation: root_invocation.clone(),
    });
    let encoded = preimage.to_xdr(Limits::none()).unwrap();
    let payload: [u8; 32] = Sha256::digest(&encoded).into();
    let sig = signer(&payload);
    let sig_val: Val = sig.into_val(&h.env);
    let sig_scval = ScVal::try_from_val(&h.env, &sig_val).unwrap();

    let entry = SorobanAuthorizationEntry {
        credentials: SorobanCredentials::Address(SorobanAddressCredentials {
            address: sc_addr,
            nonce,
            signature_expiration_ledger: sig_expiry,
            signature: sig_scval,
        }),
        root_invocation,
    };
    h.env.set_auths(&[entry]);
}

pub fn invoke_self_no_args(h: &Harness, fn_name: &str, nonce: i64, include_passkey: bool, include_pq: bool) {
    let args: SorobanVec<Val> = SorobanVec::new(&h.env);
    let expiry = h.env.ledger().sequence() + 200;
    build_auth_entry_and_sign(h, &h.account_id, fn_name, args, nonce, expiry, |payload| {
        LifeboatSignatureV2 {
            passkey: if include_passkey {
                PasskeyAuth::WebAuthn(sign_webauthn(&h.env, &h.sk, payload))
            } else {
                PasskeyAuth::None
            },
            pq: if include_pq {
                h.pq.sign(&h.env, payload)
            } else {
                PqAuthV2::None
            },
        }
    });
}

pub fn make_transfer_ctx(h: &Harness, amount: i128) -> SorobanVec<Context> {
    let mut args = SorobanVec::new(&h.env);
    args.push_back(h.account_id.to_val());
    args.push_back(h.recipient_id.to_val());
    args.push_back(amount.into_val(&h.env));
    let mut ctxs = SorobanVec::new(&h.env);
    ctxs.push_back(Context::Contract(ContractContext {
        contract: h.token_id.clone(),
        fn_name: Symbol::new(&h.env, "transfer"),
        args,
    }));
    ctxs
}

pub fn make_self_ctx(h: &Harness, fn_name: &str, extra_args: SorobanVec<Val>) -> SorobanVec<Context> {
    let mut ctxs = SorobanVec::new(&h.env);
    ctxs.push_back(Context::Contract(ContractContext {
        contract: h.account_id.clone(),
        fn_name: Symbol::new(&h.env, fn_name),
        args: extra_args,
    }));
    ctxs
}

pub fn client(h: &Harness) -> LifeboatAccountClient<'_> {
    LifeboatAccountClient::new(&h.env, &h.account_id)
}
