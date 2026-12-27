# Lifeboat v2

**A Stellar smart wallet that limits what a stolen phone can spend and gives you an emergency exit if you lose a key.**

Lifeboat gives one wallet two keys. The passkey on your phone can send XLM up to a daily limit. Sending more, letting another contract spend your tokens, or changing the spending rules takes the passkey plus a second key that you print and keep offline.

If something goes wrong, either key works alone to:

- **Freeze** passkey-only spending.
- **Cancel** a pending change to your emergency address (`cancel_lifeboat_change`).
- **Evacuate**: freeze the vault and send its XLM and registered tokens to the Lifeboat address you chose in advance, and nowhere else.

If you lose your phone, the offline key alone can start replacing the passkey after a waiting period. The current passkey can veto that replacement until it is finalized, which is your defense if the offline key is stolen.

Under the hood, a Soroban contract on Stellar Protocol 30 checks WebAuthn `secp256r1` passkey signatures and post-quantum `ML-DSA` (NIST FIPS 204) signatures in `__check_auth`.

**Status:** Testnet prototype, not audited. The recorded proofs use software test passkeys. See [Limitations](#limitations--testnet-notice).

- **Demo video (2m 18s):** [Watch on YouTube](https://youtu.be/IED7YpnOndk). Narration uses an AI clone of the author's own voice. [MP4 mirror](https://github.com/saintzak/lifeboat-stellar/releases/download/v2.0.0/lifeboat-demo.mp4)
- **Live app (Stellar Testnet):** [lifeboat-stellar.vercel.app](https://lifeboat-stellar.vercel.app). New vaults default to a simulated passkey, with a device passkey option. [Offline preview](https://lifeboat-stellar.vercel.app/?preview=mock). The shared demo vault on the landing page is read-only; create your own to sign.
- **Source:** [github.com/saintzak/lifeboat-stellar](https://github.com/saintzak/lifeboat-stellar)

![Lifeboat live Testnet vault overview showing 25-bucket rolling allowance and dual-key bulkhead](./docs/screenshots/vault-overview.png)

## How to Run (Verify in 2 Minutes)

Requires **Node.js `>= 22.18.0`** (runs `.ts` imports natively via `node` CLI scripts).

No environment variables, API keys, or secrets are required. Run `npm run demo` against live Stellar Testnet or append `?preview=mock` for offline deterministic replay.

```bash
git clone https://github.com/saintzak/lifeboat-stellar.git
cd lifeboat-stellar
npm ci
npm run verify:blocks
npm run demo
```

`npm run verify:blocks` checks all 19 Testnet proofs and the live probes, then exits. `npm run demo` serves `http://localhost:5173` against live Testnet until you stop it.

> `npm run verify:blocks` checks Soroban RPC first. Once a transaction leaves the RPC history window (about 7 days), the script uses Horizon instead. If RPC is down, it still checks all 19 transactions through Horizon, then exits with an error because the live probes could not run. Horizon confirms the ledger and the success or failure of each transaction. For the four refused transactions it confirms the contract call failed, but not the numeric error code. Those codes are recorded in [`testnet-proofs.json`](./src/deployments/testnet-proofs.json).

- Live Dual-Key Reserve TX (`secp256r1` + `ML-DSA-65`, Step 8): [`81da6f5c...`](https://stellar.expert/explorer/testnet/tx/81da6f5cc81aade862e304c88f60bdcf3a0ba341113a5b862ccd4dc7872147ae)
- Live On-Chain Policy Rejection (`error 7 QuantumCoSignRequired`, Step 6): [`21591fb8...`](https://stellar.expert/explorer/testnet/tx/21591fb83b27a88ad65ac824bf71e0209c8ba6c4f3789795d5812470eacfd022)
- Live Multi-Asset Evacuation (`300 XLM + 150 EURC -> Lifeboat`, Step 16): [`91ad22c7...`](https://stellar.expert/explorer/testnet/tx/91ad22c70814e4f2b4d861974b898a86be782e7136f037c2797865505049a529)

### Try the full flow in a browser

1. Open the live app, choose **New vault**, tick "I'm evaluating on Testnet (skip)", and deploy. Friendbot pays the fees.
2. On the **Vault ready** page, click **Save .txt** to keep the sheet code and vault address. Open the vault ledger and send 35 XLM with the passkey.
3. In a private window, open **Recover**, paste the vault address and enter the sheet code, then start recovery. Reloading during the 60-second wait is fine.
4. Finalize, then send 1 XLM from the private window with the replacement passkey.

---

## Who Lifeboat Is For

- **Treasury Operators & Long-Horizon Self-Custody:** Use instant device passkeys (`Face ID`, `Touch ID`, Android, `Windows Hello` on Windows 11 22H2 or later, security keys) for operational spending capped by a true 25-bucket rolling window, while high-value transfers, `approve()` spender allowances, and policy changes require an offline paper `ML-DSA` recovery sheet.
- **Wallet & Consumer App Builders on Stellar:** Forkable reference architecture for non-custodial recovery and rejection of passkey-only `approve()` calls without running a backend co-signer. Deploy vaults with anti-squatting `predict_address` bound salts via [`lifeboat-factory`](./contracts/lifeboat-factory/src/lib.rs).
- **Soroban Protocol 30 Engineers:** Stateless FIPS 204 verification for `ML-DSA-44`, `ML-DSA-65`, and `ML-DSA-87` via [`mldsa-verifier`](./contracts/mldsa-verifier/src/lib.rs).

---

## Judging Criteria Evidence

| Official Criterion | Weight | Concrete Proof & Verifiable Location |
|---|---:|---|
| **Working product** | `30 pts` | Live HTTPS console ([`lifeboat-stellar.vercel.app`](https://lifeboat-stellar.vercel.app)) + deterministic offline replay (`?preview=mock`); `npm run verify:blocks` confirms 19/19 live Testnet v2 proofs (RPC + archival Horizon fallback) across 3 deployed showcase vaults (`Main`, `Evacuation`, `Recovery`) extended `+3,000,000` ledgers; CI green (`stellar contract build`, `cargo test --workspace`, `npm test`, `npm run build`). |
| **Innovation** | `25 pts` | First-principles asymmetric custody pairing Protocol 30 ("Bell") native `ml_dsa_44/65/87_verify` with WebAuthn L3 `secp256r1` inside `CustomAccountInterface::__check_auth` ([`lifeboat-account`](./contracts/lifeboat-account/src/lib.rs)), a 25-bucket rolling window eliminating fixed-window `2x` boundary bursts, single-key fault-isolated `evacuate()`, and anti-squatting `lifeboat-factory` bound salts. |
| **Market fit** | `25 pts` | Targets Stellar treasury operators, long-horizon holders, and wallet builders with instant device passkeys for daily spending, rejection of passkey-only `approve()` calls, printable offline `8x7` Crockford Base32 + SVG QR sheets ([`recoverySheet.ts`](./src/keys/recoverySheet.ts)), and at most `2.07%` of the Protocol 30 CPU budget declared by any recorded transaction (`0.0014410 XLM` for the passkey send, `0.0019641 XLM` for the dual-key send). |
| **Code quality** | `20 pts` | Modular Rust workspace (`lifeboat-types`, `mldsa-verifier`, `lifeboat-factory`, `lifeboat-account` split across `allowance.rs`, `webauthn.rs`, `recovery.rs`, `lifeboat.rs`, `policy.rs`); single-source [`policy-matrix.json`](./policy-matrix.json) verified across 76 authorization cells plus 2 permissionless actions, 7 threat scenarios, and `1,000`-case `proptest` (`14/14` Rust tests, `79/79` Vitest tests, `0` compiler warnings, [`LICENSE`](./LICENSE)). |

---

## Why Two Asymmetric Keys + Pre-Committed Lifeboat

A naive 2-of-2 wallet turns either lost factor into permanent fund loss, while an unrestricted passkey leaves the entire balance vulnerable to a single `approve()` trap. Lifeboat separates authority into four rules enforced inside [`policy.rs`](./contracts/lifeboat-account/src/policy.rs):

| Action Tier | Keys Required | Purpose |
|---|---|---|
| **Daily Operating Limit & Veto** | **Active WebAuthn passkey alone** | `spend_token::transfer` within the 25-bucket rolling window (`<= daily_limit`, zero fixed-window boundary burst); `veto_recovery` cancels an unwanted recovery even while frozen |
| **Passkey Recovery Initiation** | **Offline `ML-DSA` key alone** | `initiate_recovery` opens a public timelock to swap a lost passkey (`error 17 RecoveryTimelockActive` until ETA; `finalize_recovery` is permissionless once elapsed) |
| **Sealed Reserve & Rule Changes** | **WebAuthn passkey + Offline `ML-DSA` (`44/65/87`)** | Reserve transfers above cap, `approve()`, foreign contracts, `unfreeze`, `rotate_passkey`, `rotate_offline_key`, `update_policy`, `set_sweep_tokens`, `propose_lifeboat` |
| **Emergency Containment & Evacuation** | **Either key alone** | `freeze` blocks passkey-only sends immediately (`error 20 PasskeyFrozen`); `evacuate` freezes and sweeps native XLM + up to 8 tokens straight to the pre-committed Lifeboat address; `cancel_lifeboat_change` aborts a destination update |

![Lifeboat crossing the bulkhead showing policy refusal check (not submitted) and direct link to recorded Step 6 proof](./docs/screenshots/bulkhead-cosign.png)

---

## Architecture & Security Invariants

```text
Web Console (Warm Architectural Ledger + Maritime Navy Inspector, zero backend)
   |  1) Passkey assertion (WebAuthn L3 strict prefix, UP+UV, optional rpIdHash, signCount ratchet)
   |  2) Optional offline 8x7 Crockford Base32 sheet -> deterministic ML-DSA-44/65/87 sig (ctx = "lifeboat:auth:v2")
   v
Soroban Protocol 30 Smart Account (contracts/lifeboat-account)
   |-- __check_auth() -> classify_auth_contexts(), tested against shared policy-matrix.json
   |-- allowance.rs   -> 25-bucket rolling tracker (24 sub-buckets + active head; verified 1,000-case proptest)
   |-- webauthn.rs    -> strict L3 JSON prefix check + UP/UV flags + signCount clone detection + secp256r1_verify
   |-- recovery.rs    -> timelocked passkey swap preserving DataKey::Frozen & RollingSpendTracker; rotation clears pending recovery
   '-- lifeboat.rs    -> single-key fault-isolated evacuate() via try_invoke_contract across XLM + sweep_tokens
```

Key architectural guarantees:
1. **Single-Source Policy Matrix:** [`policy-matrix.json`](./policy-matrix.json) defines all 25 `LifeboatError` variants and 21 authorization rows, tested in Rust (`matrix_tests`): 19 authorized actions with 4 signer combinations each (76 cells), plus 2 permissionless actions. The same file is reused by [`src/domain/policy.ts`](./src/domain/policy.ts) and [`src/lib/soroban/lifeboatClient.ts`](./src/lib/soroban/lifeboatClient.ts).
2. **Offline Printable Recovery Sheet (`8x7` Crockford Base32 + Offline SVG QR):** [`src/keys/recoverySheet.ts`](./src/keys/recoverySheet.ts) encodes a 32-byte seed + tier byte + 16-bit SHA-256 checksum into 56 Crockford symbols and derives deterministic `ML-DSA-44/65/87` keys in browser memory only; nothing touches disk unless the operator explicitly clicks `Save .txt`.
3. **Anti-Squatting Bound-Salt Factory:** [`contracts/lifeboat-factory`](./contracts/lifeboat-factory/src/lib.rs) hashes the XDR of one `BoundSaltInput` struct (`domain`, `user_salt`, `passkey`, `pq_key`, `policy`, `lifeboat_address`) with SHA-256, so front-runners cannot claim a predicted `C...` address with swapped signers or destination.

![Example offline sheet (fingerprint DF63-6285, never deployed to any vault) with hardware WebAuthn passkey and printable 8x7 Crockford Base32 backup](./docs/screenshots/new-vault-sheet.png)

---

## Threat Model (10 Scenarios)

| Scenario | Attacker Capability | On-Chain Defense & Outcome | Verified Test / Live Testnet Proof |
|---|---|---|---|
| **1. Stolen unlocked phone** | Holds active `secp256r1` passkey | Capped to remaining 25-bucket allowance; blocked from reserve sends (error 7), `approve()` (error 7), and unfreeze; offline key freezes (error 20) or sweeps XLM and registered tokens via `evacuate()`. The thief can also veto every recovery, so evacuate instead of waiting for one. Tokens that are not registered for the sweep can stay stuck in the vault. | `case1_stolen_phone_offline_freeze_and_evacuate`, Steps 6, 7, 9, 10, 16 |
| **2. Compromised offline paper sheet** | Holds `ML-DSA` recovery seed | Cannot transfer or approve (`MissingPasskeySig`, error 6); starting recovery opens public timelock; active phone calls `veto_recovery` and rotates key (`rotate_offline_key` clears pending recovery). Rotating needs both keys, so the owner must still have a copy of the sheet. The thief can also freeze the vault, evacuate it to the Lifeboat address, and cancel a Lifeboat change. If nobody vetoes before finalization, the thief controls both keys. | `case2_compromised_offline_sheet_veto_and_rotate`, Steps 12, 13, 14 |
| **3. Lost / destroyed phone** | None (owner holds offline sheet) | `initiate_recovery` requires `ML-DSA`; blocked before ETA (error 17); permissionless `finalize_recovery` swaps passkey while preserving `frozen` state & rolling allowance | `case3_lost_phone_legitimate_recovery_preserves_freeze_and_allowance`, Steps 17, 18, 19 |
| **4. Malicious secondary/paused token during evacuation** | Broken/paused SAC contract in `sweep_tokens` | `evacuate()` freezes vault first, then isolates each SAC `balance`/`transfer` in `try_invoke_contract` so a token call that fails is skipped while XLM and healthy tokens are swept. A token that uses up the transaction's resource limits can still make the whole evacuation fail, so register only tokens you trust. | `case4_evacuate_resilient_to_broken_secondary_token` (broken-token skip); Step 16 (healthy multi-asset sweep) |
| **5. Batched transfer split & `approve()` trap** | Batches sub-cap SAC transfers or calls `approve()` | Sums all `spend_token::transfer(from==self)` in batch (`120 > 100 -> error 7`); any non-transfer call forces both keys | `case5_multi_transfer_batch_accumulation_and_approve_block`, Step 7 |
| **6. Cloned passkey / JSON prefix / missing UV** | Replayed `signCount` or injected JSON key | Enforces strict 91-byte L3 `clientDataJSON` prefix (error 13), optional `rpIdHash` (error 12), `UP` (error 10), `UV` (error 11); accepts synced passkeys reporting constant `signCount = 0` and enforces strictly monotonic progression once nonzero (`signCount > 0`, error 14 `PasskeyCloneSuspected`) | `case6_webauthn_strict_l3_prefix_uv_rpid_and_clone_counter` |
| **7. Rogue Lifeboat redirect** | Attempts to re-route evacuation destination | Self-referential address blocked (error 21); changes require both keys + timelock delay (error 23), cancellable by either key alone | `case7_lifeboat_destination_timelock_and_single_key_cancel` |
| **8. Fixed-window boundary `2x` spend burst** | Spends at window end then immediately after reset | Tracks 24 sub-buckets plus 1 active head bucket (spends expire 24-25 hours later on a 24h window); guarantees `total_spent <= daily_limit` over any span `<= window_secs` (verified against exact timestamps across 1,000 random traces) | `proptest_25_bucket_rolling_window_never_allows_burst` (1,000 cases) |
| **9. Factory address squatting** | Front-runs deployer with swapped signer or cap | `bound_salt` commits to all keys, policy parameters, and Lifeboat address before `deploy_contract`. The sweep-token list is not bound, so check it after deployment. | `bound_salt_prevents_squatting_and_predict_matches_deploy`, Step 3 |
| **10. Quantum attacker breaks `secp256r1` (P-256)** | Forges passkey signatures without holding `ML-DSA` key | Reserve transfers, `token_approve()`, and rule changes still require `ML-DSA`. The forger can spend the remaining daily passkey limit, call `veto_recovery` or `cancel_lifeboat_change`, and call `freeze` or `evacuate()`, which sweeps the whole vault to `lifeboat_address`. **This only holds end to end if that address is also post-quantum.** The console's default lifeboat and all three showcase vaults use classical `G...` (`ed25519`) addresses, so an attacker who can also break `ed25519` could evacuate the vault and then take the funds. Use another Lifeboat vault (`C...`) as the destination to close this gap | `policy-matrix.json` (`evacuate`, `transfer_over_allowance`, `token_approve`), Steps 6-8, 16 |

**Keep the three secrets apart.** Whoever holds the secret key of the Lifeboat address plus either vault key can call `evacuate()` and take everything, with no limit or delay. Store that key away from both the phone and the recovery sheet.

---

## Protocol 30 Benchmarks (Soroban Budget)

Verified against live Testnet network configuration (`stellar network settings --network testnet`: `tx_max_instructions = 400,000,000`, `tx_memory_limit = 41,943,040 B`) and measured via Soroban host `env.cost_estimate().budget()` in `cargo test --workspace`. The tests register the contracts natively, so these figures cover the cryptography and host calls but **not** WASM execution. Use them to compare signature paths, not as the cost of a live transaction:

| Path | Cryptography Verified | CPU Instructions | % of TX Budget | Memory |
|---|---|---:|---:|---:|
| Daily Passkey Spend | WebAuthn L3 `secp256r1` | `3,298,912` | `0.82%` | `141,084 B` |
| Dual-Key Reserve (`ML-DSA-44`) | `secp256r1` + FIPS 204 `ML-DSA-44` | `4,805,728` | `1.20%` | `141,466 B` |
| Dual-Key Reserve (`ML-DSA-65`) | `secp256r1` + FIPS 204 `ML-DSA-65` | `5,770,756` | `1.44%` | `164,762 B` |
| Dual-Key Reserve (`ML-DSA-87`) | `secp256r1` + FIPS 204 `ML-DSA-87` | `7,364,101` | `1.84%` | `201,370 B` |
| `mldsa-verifier.verify_payload_65` | Standalone FIPS 204 host function | `2,559,951` | `0.64%` | `57,529 B` |

Recorded Testnet transactions declare more, because they run the deployed WASM and include the token transfer. These are the instruction limits in the signed transactions, readable on Stellar Expert or Horizon:

| Recorded transaction | Declared CPU instructions | % of TX Budget |
|---|---:|---:|
| Step 5: passkey send, 35 XLM | `4,659,019` | `1.16%` |
| Step 8: dual-key send with `ML-DSA-65`, 2,500 XLM | `7,278,088` | `1.82%` |
| Step 14: rotate the `ML-DSA-65` key (highest of the 19) | `8,280,364` | `2.07%` |

![Maritime Navy Protocol Inspector showing live Stellar Testnet RPC probe results and deployed v2 contracts](./docs/screenshots/protocol-inspector.png)

---

## Live Stellar Testnet v2 Deployment (Extended to Ledger `~9,282,378`)

All contracts, WASMs, showcase vaults, and the test EURC SAC were extended by `3,000,000` ledgers (~174 days at Testnet's `5.0s` target ledger close time; `max_entry_ttl = 3,110,400`). The token balances of the showcase vaults are separate entries and were not extended. They stay readable until about mid-January 2027 (ledgers 6,800,707 to 6,800,739). Full transaction manifest: [`src/deployments/testnet-proofs.json`](./src/deployments/testnet-proofs.json).

| Artifact / Vault | Size / Role | Address / WASM Hash |
|---|---|---|
| `mldsa-verifier` v2 | `2,758 B` (FIPS 204 verifier) | `CD4R2YBEAPAZ34TRTJ33KU5M5XRAS65NAQ7NPZJPU4TARW2XAR5Y4V3J` |
| `lifeboat-factory` v2 | `9,105 B` (Bound-salt factory) | `CBAUF2743BW743BU4KKYZ2Q3BTG3RLIRZXGD7K7PPGJ6OZ5Z6MEPRUJQ` |
| `lifeboat-account` v2 WASM | `27,647 B` (Smart account) | `d7c75b35e9edd1a6b87df98315dd64f1e9348bcf95704a5caf7829c74edb0eea` |
| Main Showcase Vault | `ML-DSA-65`, `465 XLM + 420 EURC` at recording time | `CCSYCU3KXCB3CFWXJQPH65XJKWRV464A2MAVGXPPX6SNUQRXYOEKSVUG` |
| Evacuation Showcase Vault | `ML-DSA-44`, Multi-asset `evacuate()` | `CADOKUMLBIFKA44S2IDF5Y42NAHBPPC7233IETKTN7LVSJPQLYUNPUM3` |
| Recovery Showcase Vault | `ML-DSA-87`, Preserves `frozen` + cap | `CCAV6UKCPE7FUM54B7XQYWPFDVU34FJUW7GBQWKZBETZVGB72FVWK4TW` |

The CI job builds all three contracts from this source with Rust `1.100.1` and Stellar CLI `30.0.1`, and fails if a WASM hash differs from the deployed hashes in [`testnet-proofs.json`](./src/deployments/testnet-proofs.json). Other compiler versions produce different hashes from the same source.

---

## Integration & Mainnet Path

- **Measured Testnet Transaction Fees (from Horizon receipts):**
  - Bound-salt vault `deploy()` with `3M`-ledger TTL (`Step 3`): **`3.9957581 XLM`**
  - Daily Passkey `transfer()` (`Step 5`): **`0.0014410 XLM`**
  - Dual-Key Reserve `transfer()` (`secp256r1 + ML-DSA-65`, `Step 8`): **`0.0019641 XLM`**
- **Wallet / App Integration Surface:** Deploy per-user vaults via [`lifeboat-factory`](./contracts/lifeboat-factory/src/lib.rs) (`predict_address` / `deploy`), sign Soroban auth payloads with WebAuthn `P-256` L3 formatting (`src/lib/soroban/lifeboatClient.ts`), and print/recover Crockford Base32 offline sheets client-side (`src/keys/recoverySheet.ts`).
- **Remaining Mainnet Prerequisites:** Independent contract/cryptographic security audit, pinning production `rp_id_hash` to the host wallet's HTTPS origin (optional on Testnet demo vaults; unit-tested in `case6`), replacing ephemeral Testnet fee-payer funding with a funded sponsor or XLM vault balance, and deploying the 3 workspace contracts onto Mainnet.

---

## Build & Test Locally

### Prerequisites
- Node.js `>= 22.18.0`
- Only for the contracts: Rust `>= 1.91` with the WASM target (`rustup target add wasm32v1-none`) and Stellar CLI `>= 30.0.0`

### Commands

Contracts: policy matrix, threat scenarios, benchmarks and the 1,000-case proptest. Build first, because the factory test loads the compiled account WASM.

```bash
stellar contract build
cargo test --workspace
```

Web console: unit tests, type check and production build.

```bash
npm test
npm run build
```

### Redeploying your own copy

`deploy:testnet` and `e2e:testnet` overwrite `src/deployments/testnet.json` and `testnet-proofs.json`, which hold the addresses and transactions this README cites. Commit or copy them first, then run in this order:

```bash
stellar contract build
npm run deploy:testnet
npm run e2e:testnet
```

---

## Limitations & Testnet Notice

- **Testnet prototype:** The contracts have not been independently audited. Do not use them with real funds.
- **Passkey testing:** The 19 recorded proofs use software P-256 test keys. The browser WebAuthn flow was tested with Chromium's virtual authenticator, and by hand on an iPhone with Face ID: creating a vault on the live site and sending 1 XLM from it. Device passkeys need `localhost` or HTTPS. The contract accepts only P-256 keys, and Windows Hello supports those from [Windows 11 22H2](https://learn.microsoft.com/en-us/windows/security/identity-protection/hello-for-business/webauthn-apis), so on Windows 10 use a phone or a security key.
- **Public test keys:** The showcase passkeys are throwaway Testnet fixtures derived from fixed strings in `scripts/e2e-testnet.mjs`. They were never secret and control no real funds, but anyone can sign with them. If someone freezes or evacuates the main vault, its balance or status will change and `verify:blocks` will print a warning if it is frozen. Visitors cannot reopen a frozen showcase vault, because that also takes its offline key. The 19 recorded transactions are checked first and are unaffected.
- **Offline key at signing time:** You type or paste the recovery sheet into the browser to use it. A compromised device or web page can read it at that moment.
- **No alerts:** The contracts emit no events, and nothing notifies the owner when a recovery or Lifeboat change starts. The veto only helps if someone checks the vault (`get_status`) within the delay.
- **Contract calls without a button:** `update_policy`, `set_sweep_tokens` and `rotate_passkey` exist in the contract, but the console has no screen for them yet and none of the 19 recorded proofs calls them. The Rust tests check which signatures each call needs; only `set_sweep_tokens` is also executed in a test.
- **Browser storage:** Vaults created in the console with a simulated passkey keep that passkey's private key in this browser's `localStorage` so they survive a reload. A pending recovery stores its replacement passkey the same way. Device passkeys store only the public key and credential ID.
- **Test EURC:** The EURC in the showcase vaults is a Testnet token issued by this project. It is not Circle's EURC and has no value.
- **Short demo delays:** Showcase and console-created vaults use 60-second recovery and Lifeboat-change delays. Production vaults need much longer delays so the owner has time to react.
- **Evacuation scope:** `evacuate` moves the spend token (XLM here) and up to 8 registered tokens. Failed token transfers are skipped. A `G...` Lifeboat address needs a trustline for each issued asset.
- **Changing the window:** `update_policy` clears the spend history when `window_secs` changes, so the full passkey limit is available again right away. It takes both keys.
- **Testnet resets:** Extended TTLs prevent archival but do not survive a Testnet reset, which removes contracts and transaction history, including from Horizon. After a reset, use the demo video or `?preview=mock` until the contracts are redeployed.

---

## License

MIT (see [`LICENSE`](./LICENSE)).
