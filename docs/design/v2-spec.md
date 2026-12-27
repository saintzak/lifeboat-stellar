# Lifeboat v2 Specification: Protocol & Interface Contract

> Shared reference for the UI, the TypeScript domain tests, the Rust matrix tests and the Soroban contracts. It is kept in step with the deployed v2 contracts.

## 1. Core Principle

**"One key can stop; two keys are needed to move (outside the rolling everyday passkey allowance)."**

- **Single-key protective controls (`AnyOneKey`):** Either the active WebAuthn Passkey (`P`) OR the offline NIST FIPS 204 ML-DSA Recovery Key (`Q`) can call `freeze()`, `evacuate()` ("Abandon ship" to the pre-committed Lifeboat address), or `cancel_lifeboat_change()`.
- **Locked reserve & configuration (`BothKeys`):** Transfers exceeding the rolling 25-bucket allowance, transfers while frozen, token `approve()`, foreign contract calls, contract deployments (`CreateContract*`), `unfreeze()`, `rotate_passkey()`, `rotate_offline_key()`, `update_policy()`, `set_sweep_tokens()`, and `propose_lifeboat()` require both `P` and `Q`.
- **Anti-hijack & recovery safety:** `initiate_recovery` (`Q` alone) proposes a new passkey behind a timelock; `veto_recovery` (`P`, even while frozen) cancels it immediately; rotating either key (`rotate_passkey` or `rotate_offline_key`) automatically clears any `PendingRecovery`; and `finalize_recovery()` requires `pending.offline_key_sha256 == current_offline_key_sha256`.

## 2. Canonical Cryptographic & Storage Constants

- `ACCOUNT_VERSION`: `2`
- `AUTH_CONTEXT`: `"lifeboat:auth:v2"`
- `ALLOWANCE_BUCKETS`: `25` (`bucket_secs = window_secs / 24`, requiring `window_secs >= 240` and `window_secs % 24 == 0`)
- `MAX_SWEEP_TOKENS`: `8`
- Storage layout: Single Soroban `instance()` storage record (`~3-4 KB` total) so vault state archives and restores atomically without split-ledger inconsistency.

## 3. Canonical Status View (`AccountStatusV2`)

```text
AccountStatusV2 {
  version: u32,                               // 2
  passkey: {
    pubkey: BytesN<65>,                       // 0x04 || X(32) || Y(32)
    cred_id: Bytes,
    rp_id_hash: OptionalBytes32,
    sign_count: u32,
    require_uv: bool,
  },
  pq_tier: u32,                               // 44 | 65 | 87
  pq_pubkey_sha256: BytesN<32>,
  policy: {
    spend_token: Address,
    daily_limit: i128,
    window_secs: u64,
    recovery_delay_secs: u64,
    lifeboat_delay_secs: u64,
  },
  bucket_secs: u64,                           // window_secs / 24
  head_bucket: u64,
  buckets: Vec<i128>,                         // length 25
  spent_rolling: i128,
  remaining_allowance: i128,
  frozen: bool,
  recovery: RecoveryStateV2,                  // None | Pending { new_passkey, initiated_at, eta_timestamp, offline_key_sha256 }
  lifeboat_address: Address,
  pending_lifeboat: LifeboatPendingState,     // None | Pending { new_lifeboat, initiated_at, eta_timestamp }
  sweep_tokens: Vec<Address>,                 // <= 8 tokens
}
```

## 4. Invariants

The Rust suites (`matrix_tests`, `scenario_tests`, `factory_tests`) exercise the authorization, allowance, recovery, evacuation and deployment rules. They do not prove every invariant for every input, and I10 describes a missing feature.

- **I1 (True Rolling Limit):** Passkey-only outflow in any continuous `window_secs` interval is `<= daily_limit` using 25 sliding buckets (`bucket_secs = window_secs / 24`). Changing `window_secs` through `update_policy` (`P + Q`) starts an empty spend history.
- **I2 (Two-Key Movement):** No single key can authorize funds to any destination other than `lifeboat.address` except Tier-1 allowance transfers when unfrozen.
- **I3 (Recovery Isolation):** Offline key alone moves funds to other keys only via `initiate_recovery` + full `recovery_delay_secs` + `finalize_recovery`, vetoable at any moment by the active passkey.
- **I4 (Anti-Stale Recovery):** Any pending recovery is cleared by `veto_recovery`, `rotate_passkey`, or `rotate_offline_key`, and `finalize_recovery` checks `pending.offline_key_sha256 == current_offline_key_sha256`.
- **I5 (Monotonic Single-Key Freeze):** Either `P` or `Q` can set `frozen = true`; only `P + Q` (`unfreeze`) clears `frozen` (even `finalize_recovery` leaves `frozen` intact so the recovered owner unfreezes deliberately with both keys).
- **I6 (Evacuation Liveness):** `evacuate()` works regardless of `frozen`, `PendingRecovery`, or pending `LifeboatProposal`; each token balance is swept independently using `try_invoke_contract` so a token call that fails does not block the XLM sweep. A token that uses up the transaction's resource limits can still fail the whole call, so register only trusted tokens.
- **I7 (Lifeboat Change Protection):** Changing `lifeboat.address` requires `P + Q` + `lifeboat_delay_secs`, and either `P` or `Q` can cancel via `cancel_lifeboat_change()`.
- **I8 (Front-Run Safe Deployment):** `lifeboat-factory` derives `effective_salt = sha256(xdr(BoundSaltInput { domain: "lifeboat:factory:v2", user_salt, passkey, pq_key, policy, lifeboat_address }))` and exposes `predict_address()`.
- **I9 (Immutable Testnet Floors):** Policy minimums (`min_window_secs`, `min_recovery_delay_secs`, `min_lifeboat_delay_secs`) are compile-time constants in `lifeboat-types` (`validate_policy_config`), checked when a vault is created and on every `update_policy`; vaults have no upgrade entrypoint.
- **I10 (Audit Trail):** The contracts do not emit events yet. State changes are auditable through transaction history and the public `get_status()` view; structured `#[contractevent]` logs are future work.
- **I11 (Bounded CPU/Memory):** Every valid single-key and dual-key path completes within Soroban Protocol 30 per-transaction instruction/memory ceilings.
