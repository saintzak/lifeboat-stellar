use soroban_sdk::contracttype;

pub use lifeboat_types::{
    AccountConfig, AccountStatus, LifeboatError, LifeboatSignature, PasskeyAuth, PasskeySigner,
    PendingRecovery, PqAuth, PqPublicKey, RecoveryState, SpendTracker, WebAuthnSig, AUTH_CONTEXT,
    INSTANCE_TTL_EXTEND_TO, INSTANCE_TTL_THRESHOLD,
};

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Passkey,
    PqKey,
    Config,
    SpendTracker,
    PendingRecovery,
    CooldownUntil,
}
