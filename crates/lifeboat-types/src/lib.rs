#![no_std]
use soroban_sdk::{contracterror, contracttype, Address, Bytes, BytesN};

pub const AUTH_CONTEXT: &[u8] = b"lifeboat:stellar:auth:v1";
pub const INSTANCE_TTL_THRESHOLD: u32 = 50_000;
pub const INSTANCE_TTL_EXTEND_TO: u32 = 120_000;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PasskeySigner {
    /// Uncompressed SEC-1 secp256r1 public key: 0x04 || X(32) || Y(32).
    pub pubkey: BytesN<65>,
    pub cred_id: Bytes,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PqPublicKey {
    Dsa44(BytesN<1312>),
    Dsa65(BytesN<1952>),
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
pub enum PqAuth {
    None,
    Dsa44(BytesN<2420>),
    Dsa65(BytesN<3309>),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LifeboatSignature {
    pub passkey: PasskeyAuth,
    pub pq: PqAuth,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountConfig {
    pub spend_token: Address,
    pub daily_limit: i128,
    pub window_secs: u64,
    pub recovery_delay_secs: u64,
    pub guardian_cooldown_secs: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SpendTracker {
    pub window_start: u64,
    pub spent_in_window: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingRecovery {
    pub new_passkey: PasskeySigner,
    pub initiated_at: u64,
    pub eta_timestamp: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RecoveryState {
    None,
    Pending(PendingRecovery),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountStatus {
    pub passkey: PasskeySigner,
    pub pq_tier: u32,
    pub pq_pubkey_sha256: BytesN<32>,
    pub config: AccountConfig,
    pub spent_in_window: i128,
    pub remaining_daily_allowance: i128,
    pub window_resets_at: u64,
    pub recovery: RecoveryState,
    pub recovery_cooldown_until: u64,
}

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
    WebAuthnChallengeMismatch = 11,
    RecoveryAlreadyPending = 12,
    NoPendingRecovery = 13,
    RecoveryTimelockActive = 14,
    RecoveryInCooldown = 15,
    MathOverflow = 16,
}
