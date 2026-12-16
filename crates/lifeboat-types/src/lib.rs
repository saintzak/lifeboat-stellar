#![no_std]
use soroban_sdk::{contracterror, contracttype, Address, Bytes, BytesN, Env, Vec};

pub const AUTH_CONTEXT: &[u8] = b"lifeboat:auth:v2";
pub const ALLOWANCE_BUCKETS: u32 = 25;
pub const MAX_SWEEP_TOKENS: u32 = 8;
pub const INSTANCE_TTL_THRESHOLD: u32 = 120_960;
pub const INSTANCE_TTL_EXTEND_TO: u32 = 3_000_000;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum LifeboatError {
    InvalidConfig = 1,
    InvalidPasskeyFormat = 2,
    EmptyAuthContexts = 3,
    BatchedSelfCallForbidden = 4,
    ForbiddenSelfCall = 5,
    MissingPasskeySig = 6,
    QuantumCoSignRequired = 7,
    PqTierMismatch = 8,
    WebAuthnAuthDataTooShort = 9,
    WebAuthnUserNotPresent = 10,
    WebAuthnUserNotVerified = 11,
    WebAuthnRpIdMismatch = 12,
    WebAuthnChallengeMismatch = 13,
    PasskeyCloneSuspected = 14,
    RecoveryAlreadyPending = 15,
    NoPendingRecovery = 16,
    RecoveryTimelockActive = 17,
    StaleRecoveryKey = 18,
    SamePasskeyRecovery = 19,
    PasskeyFrozen = 20,
    InvalidLifeboatAddress = 21,
    NoPendingLifeboat = 22,
    LifeboatTimelockActive = 23,
    TooManySweepTokens = 24,
    MathOverflow = 25,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum OptionalBytes32 {
    None,
    Some(BytesN<32>),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PasskeySignerV2 {
    /// Uncompressed SEC-1 secp256r1 public key: 0x04 || X(32) || Y(32).
    pub pubkey: BytesN<65>,
    pub cred_id: Bytes,
    pub rp_id_hash: OptionalBytes32,
    pub sign_count: u32,
    pub require_uv: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PqPublicKeyV2 {
    Dsa44(BytesN<1312>),
    Dsa65(BytesN<1952>),
    Dsa87(BytesN<2592>),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PqAuthV2 {
    None,
    Dsa44(BytesN<2420>),
    Dsa65(BytesN<3309>),
    Dsa87(BytesN<4627>),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WebAuthnSig {
    pub authenticator_data: Bytes,
    pub client_data_json: Bytes,
    pub signature: BytesN<64>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PasskeyAuth {
    None,
    WebAuthn(WebAuthnSig),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LifeboatSignatureV2 {
    pub passkey: PasskeyAuth,
    pub pq: PqAuthV2,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicyConfigV2 {
    pub spend_token: Address,
    pub daily_limit: i128,
    pub window_secs: u64,
    pub recovery_delay_secs: u64,
    pub lifeboat_delay_secs: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RollingSpendTracker {
    pub head_bucket: u64,
    pub buckets: Vec<i128>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingRecoveryV2 {
    pub new_passkey: PasskeySignerV2,
    pub initiated_at: u64,
    pub eta_timestamp: u64,
    pub offline_key_sha256: BytesN<32>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RecoveryStateV2 {
    None,
    Pending(PendingRecoveryV2),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingLifeboatChange {
    pub new_lifeboat: Address,
    pub initiated_at: u64,
    pub eta_timestamp: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum LifeboatPendingState {
    None,
    Pending(PendingLifeboatChange),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountStatusV2 {
    pub version: u32,
    pub passkey: PasskeySignerV2,
    pub pq_tier: u32,
    pub pq_pubkey_sha256: BytesN<32>,
    pub policy: PolicyConfigV2,
    pub bucket_secs: u64,
    pub head_bucket: u64,
    pub buckets: Vec<i128>,
    pub spent_rolling: i128,
    pub remaining_allowance: i128,
    pub frozen: bool,
    pub recovery: RecoveryStateV2,
    pub lifeboat_address: Address,
    pub pending_lifeboat: LifeboatPendingState,
    pub sweep_tokens: Vec<Address>,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Passkey,
    PqKey,
    PqSha256,
    Policy,
    SpendTracker,
    Frozen,
    Recovery,
    Lifeboat,
    PendingLifeboat,
    SweepTokens,
}

pub fn validate_passkey_signer(passkey: &PasskeySignerV2) -> Result<(), LifeboatError> {
    if passkey.pubkey.get(0) != Some(0x04) {
        return Err(LifeboatError::InvalidPasskeyFormat);
    }
    if passkey.cred_id.is_empty() || passkey.cred_id.len() > 256 {
        return Err(LifeboatError::InvalidPasskeyFormat);
    }
    Ok(())
}

pub fn validate_policy_config(cfg: &PolicyConfigV2) -> Result<u64, LifeboatError> {
    if cfg.daily_limit < 0
        || cfg.window_secs < 240
        || cfg.window_secs % 24 != 0
        || cfg.recovery_delay_secs < 60
        || cfg.lifeboat_delay_secs < 60
    {
        return Err(LifeboatError::InvalidConfig);
    }
    Ok(cfg.window_secs / 24)
}

pub fn pq_key_digest(env: &Env, pq_key: &PqPublicKeyV2) -> (u32, BytesN<32>) {
    match pq_key {
        PqPublicKeyV2::Dsa44(pk) => {
            let mut b = Bytes::new(env);
            b.extend_from_array(&pk.to_array());
            (44, env.crypto().sha256(&b).into())
        }
        PqPublicKeyV2::Dsa65(pk) => {
            let mut b = Bytes::new(env);
            b.extend_from_array(&pk.to_array());
            (65, env.crypto().sha256(&b).into())
        }
        PqPublicKeyV2::Dsa87(pk) => {
            let mut b = Bytes::new(env);
            b.extend_from_array(&pk.to_array());
            (87, env.crypto().sha256(&b).into())
        }
    }
}
