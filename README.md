# Lifeboat

**Hybrid Passkey (`secp256r1`) + NIST FIPS 204 Post-Quantum (`ML-DSA-65`) Smart Account on Stellar Protocol 30 ("Bell").**

Lifeboat solves both halves of self-custody: everyday passkey payments without seed phrases, plus high-value co-signing (`ML-DSA-65`) and time-locked recovery initiated by a quantum-safe backup key (cancellable by the active passkey) backed by Stellar Protocol 30's native `ml_dsa_65_verify` host function.

![Lifeboat Tier-2 hybrid transfer decision gate](./docs/screenshots/readme-1-decision.png)

### Verify in 2 Minutes

```bash
npm ci && npm run demo      # opens http://localhost:5173 against live Testnet
npm run verify:blocks       # replays over-limit + approve() blocks live against CAFYVW3...
```

- Live Tier-2 Hybrid TX (`secp256r1` + `ML-DSA-65`, Step #07): [`5c702f3a...`](https://stellar.expert/explorer/testnet/tx/5c702f3a4a9190ab4de993b332cbb5e3f1230a5256e98469d315c546859bdeed)
- Recorded On-Chain Policy Rejection (`#7 QuantumCoSignRequired`, Step #05): [`6f578be9...`](https://stellar.expert/explorer/testnet/tx/6f578be999a45b463d5da78eef0003f3d5d02817ab1fe92ced5371ed8b250fae)

---

## Overview

Single-key smart wallets expose users to two failure modes: losing a passkey device permanently locks funds, while granting unrestricted passkey signing leaves full balances exposed to `approve()` allowance-drain exploits or device theft.

Lifeboat replaces single-key custody with a policy-enforced Soroban smart account (`CustomAccountInterface::__check_auth`) combining two independent cryptographic domains:

1. **Daily Passkey Allowance (Tier 1 — `secp256r1` WebAuthn):** Transfers up to a configurable fixed-window XLM cap require only a WebAuthn passkey assertion (64-byte ECDSA P-256 signature + challenge & `webauthn.get` ceremony binding on-chain).
2. **High-Value & Privilege Co-Sign (Tier 2 — `secp256r1` + `ML-DSA-65`):** Any transfer exceeding the active window's remaining allowance, any `approve()` call, any secondary token or foreign contract call, contract deployment host functions (`CreateContractHostFn`), `update_policy`, or `rotate_pq_key` forces `DualPasskeyAndPq` — requiring both the active passkey and a 3,309-byte FIPS 204 `ML-DSA-65` co-signature bound to context `lifeboat:stellar:auth:v1`. Tier-2 transfers preserve remaining Tier-1 passkey allowance. Setting `daily_limit = 0` via `update_policy` acts as a **Quantum Emergency Brake** locking 100% of outflows behind `ML-DSA-65`.
3. **Time-Locked Quantum Recovery with Stolen-Backup Defense:** If the user loses their passkey device, their `ML-DSA-65` backup key alone can call `initiate_recovery` to propose a replacement passkey; once the on-chain timelock expires, `finalize_recovery` swaps the active passkey permissionlessly. If an attacker attempts recovery with a stolen backup key, the active passkey owner can call `cancel_recovery` (`PasskeyOnly`) at any point before finalization, aborting the swap and enforcing a guardian cooldown lock (`RecoveryInCooldown`).

![Lifeboat active ML-DSA-65 recovery countdown and passkey cancellation banner](./docs/screenshots/readme-2-recovery.png)

---

## Who Lifeboat Is For

- **Stellar Wallet & Consumer dApp Teams:** Seedless passkey onboarding where users retain non-custodial device-loss recovery and protection against blind token `approve()` phishing. Integrate directly through [`lifeboat-factory`](./contracts/lifeboat-factory/src/lib.rs) and [`src/lib/soroban/lifeboatClient.ts`](./src/lib/soroban/lifeboatClient.ts).
- **Long-Horizon Holders & Treasuries:** Split-authority self-custody where daily operational expenses use instant mobile/hardware passkeys while treasury transfers above cap or policy changes require a cold `ML-DSA-65` hardware/offline recovery file.
- **Soroban Protocol 30 Builders:** Reusable stateless NIST FIPS 204 verification across `ML-DSA-44`, `ML-DSA-65`, and `ML-DSA-87` via the standalone [`mldsa-verifier`](./contracts/mldsa-verifier/src/lib.rs) contract deployed on Testnet.

---

## Threat Model & Security Tradeoffs

| Scenario | Attacker Capability | On-Chain Enforcement | Residual Risk & Mitigation |
|---|---|---|---|
| **Lost passkey device** | None (user holds `ML-DSA-65` backup key) | `initiate_recovery` requires `PqOnlyRecovery`; `finalize_recovery` swaps active `PasskeySigner` after `recovery_delay_secs` | During delay, recovery has no auto-freeze; choose short delay only on demos (`>= 72h` recommended in production) |
| **Stolen unlocked passkey device** | Holds unlocked `secp256r1` passkey | Capped to `daily_limit` per `window_secs`; blocked from `approve()`, foreign contracts, large sends, `update_policy`, and `rotate_pq_key` | Thief can spend up to `daily_limit` per fixed window and can call `cancel_recovery` (`PasskeyOnly`) to block a PQ-initiated swap and trigger cooldown; keep `daily_limit` small, use biometric UV (`0x05`), or engage the Quantum Emergency Brake (`daily_limit = 0` via `update_policy` before device compromise; future PQ-only `freeze_passkey_spending` planned) |
| **Stolen `ML-DSA-65` backup key** | Holds offline quantum recovery key | Cannot move funds directly (`DualPasskeyAndPq` requires passkey); `initiate_recovery` starts public timelock countdown | Legitimate passkey calls `cancel_recovery` anytime prior to expiry, arming `guardian_cooldown_secs` (`#15 RecoveryInCooldown`), then rotates PQ key via `rotate_pq_key` |
| **Both factors compromised** | Holds both passkey and `ML-DSA-65` key | Full dual-factor authority satisfied | Outside smart-account custody boundary; keep `ML-DSA-65` key cold/offline away from passkey device |
| **Classical `secp256r1` broken** | Forges P-256 signatures | Transfers above `daily_limit` and privilege updates remain `ML-DSA-65` gated; owner sets `daily_limit = 0` (**Quantum Emergency Brake**) | Without emergency brake, attacker can spend remaining Tier-1 passkey allowance and call `cancel_recovery`; zeroing `daily_limit` closes Tier-1 exposure immediately |
| **Malicious dApp `approve()` bypass** | Tricks user into signing token spender approval | `classify_auth_contexts` flags every non-`transfer` call -> `DualPasskeyAndPq` (`#7 QuantumCoSignRequired` if PQ key omitted) | Verified on-chain in Proof #06 and re-tested live by `npm run verify:blocks` |
| **Nested DeFi / deployer call** | Invokes wrapper contract or `CreateContractHostFn` | Non-`spend_token` contract calls and `CreateContract*` host fns always force `DualPasskeyAndPq` | Passkey-only callers cannot approve hidden sub-invocations outside direct `spend_token::transfer` |

---

## How to Run & Verify Locally

### Prerequisites

- **Node.js `>= 22.18.0`** (`.nvmrc` is set to `22.18`; Node `22.18+` executes `.ts` imports from `.mjs` scripts natively without flags)
- **Rust + `wasm32v1-none` + `stellar` CLI `>= 30.0.0`** (only required when rebuilding contracts, running `cargo test --workspace`, or deploying a fresh Testnet instance)

### 1. Run the Live Testnet Web Console

```bash
npm ci
npm run demo
```

Open **`http://localhost:5173`** (note: Chrome/Safari/Edge reject IP literals such as `127.0.0.1` as a WebAuthn Relying Party ID for hardware passkeys; `npm run demo` binds `localhost` explicitly so both **Hardware WebAuthn** and **Virtual P-256 Passkey** modes work).

The landing view loads live read-only Testnet state from showcase vault `CAFYVW3...` immediately. Click **Create test vault** to fund an ephemeral browser fee-payer via Friendbot, deploy your own `LifeboatAccount` through `lifeboat-factory`, and test Tier-1 spends, `#7` policy rejections, Tier-2 hybrid signatures, and cancellable ML-DSA recovery live.

### 2. Re-Simulate Live Policy Guard Blocks Against Testnet

```bash
npm run verify:blocks
```

Builds an over-limit `transfer` (`2,500 XLM`) and a `transfer`-bypass `approve()` call against live vault `CAFYVW3HOSFDA627CAB3I5N2DEJNYW4SHKLO25IV46235GVGHR6K4LGA` on Soroban RPC, attaches a throwaway passkey signature (`PasskeyOnly`, `PqAuth::None`), and verifies both simulations abort in `__check_auth` at the early policy-presence gate with `#7 QuantumCoSignRequired` prior to signature verification. No secret keys required.

### 3. Run Unit, Crypto & Contract Test Suites

```bash
npm test
cargo test --workspace
```

- `npm test` runs Vitest checks across `@noble/post-quantum` ML-DSA-44/65/87 signing vectors and canonical Soroban `ScVal` encoding.
- `cargo test --workspace` executes 10 Rust tests across `mldsa-verifier`, `lifeboat-account` (including foreign-contract calls, `CreateContractHostFn`, exact cooldown boundary, wrong-key P-256 trap, real SAC `transfer` auth entry, and 256-case `proptest` verifying the 2x cross-boundary fixed-window bound), and `lifeboat-factory`.

### 4. Fresh Testnet Redeploy, E2E Suite & TTL Extension

**Extend TTLs on existing deployed Testnet entries (zero local secrets required):**

```bash
npm run extend:ttl
```

Uses `.testnet-deployer.json` if present, or creates and Friendbot-funds an ephemeral keypair on the fly, extending all 3 WASMs and 4 contract/vault instances via `stellar contract extend` (default `3,000,000` ledgers, below Testnet's `3,110,400`-ledger `maxEntryTtl`).

**Full fresh deployment from scratch (requires Rust + `wasm32v1-none` + `stellar` CLI; also recovers if Testnet undergoes a periodic reset):**

```bash
stellar contract build
npm run deploy:testnet
npm run e2e:testnet
```

> Note: Running `deploy:testnet` and `e2e:testnet` writes `.testnet-deployer.json` (gitignored) and updates `deployments/` & `src/deployments/` with your new contract IDs. Run `git checkout -- deployments src/deployments` to restore the canonical proofs manifest afterward.

---

## Verified Stellar Testnet Deployment

All contracts, WASM artifacts, and all 15 recorded proof transactions run on **Stellar Testnet (Protocol 30)**. Entries were last extended by `3,000,000` ledgers (~189 days at the measured `5.47 s/ledger` close interval) through ledger `~9,278,950` (~June 2027, barring a full Testnet network reset).

| Artifact | Size | Address / Hash |
|---|---|---|
| `mldsa-verifier` | 1,393 B | `CCVKR3YGPUOYN4TJZA4TXJGRU3MZFFDHVE6FWQP65RGVTLFGZ6MDHRWX` |
| `lifeboat-factory` | 4,650 B | `CASCLGNUTKCE5LOKSR4NSF3EVDRBS3POTYEGNZQAM7VDJT2YK4VRXC34` |
| `lifeboat-account` WASM | 19,017 B | `e9a003d6959b7ce1131dfe533a48438bd8edeef856841a284d62a604bbc528e0` |
| Main Showcase Vault | — | `CAFYVW3HOSFDA627CAB3I5N2DEJNYW4SHKLO25IV46235GVGHR6K4LGA` |
| Recovery Demo Vault | — | `CASCDTH7UDJJ6E2SC3DSUPOWO5Y53G5A6GJMDSLEWDSFDWWDOWH5L26C` |

### Proof Ledger (Recorded On-Chain Transactions & Failed Policy Guard Rejections)

![Lifeboat verified Stellar Testnet proof ledger across all 15 steps](./docs/screenshots/readme-3-proofs.png)

| # | Proof Step | Ledger | Result / Transaction |
|---|---|---|---|
| 01 | Standalone ML-DSA-65 Verifier | 6,278,507 | [`b37c3562...`](https://stellar.expert/explorer/testnet/tx/b37c356224672ecc303fb6c1b4896bdeade3545e2d6e86682d35a9189f04e4f2) |
| 02 | Deploy Primary Vault (Factory) | 6,278,508 | [`9ab3dfeb...`](https://stellar.expert/explorer/testnet/tx/9ab3dfebdb09f9ae585ede10e12e37b33cce4224a53f3c45dc16f670886e5f39) |
| 03 | Fund Primary Vault (5,000 XLM) | 6,278,509 | [`ac0a49ba...`](https://stellar.expert/explorer/testnet/tx/ac0a49ba2d92df5cb3837f17fa39e38d5a13ee3950a3ff6a1cbb4fbc48f0a32a) |
| 04 | Tier-1 Transfer (45 XLM, Passkey Only) | 6,278,510 | [`0121bd73...`](https://stellar.expert/explorer/testnet/tx/0121bd73709603fa7ca339b819f880887d858c6dd2816bef2377adc70de533db) |
| 05 | 2,500 XLM Passkey-Only Rejected On-Chain | 6,278,512 | [`6f578be9...`](https://stellar.expert/explorer/testnet/tx/6f578be999a45b463d5da78eef0003f3d5d02817ab1fe92ced5371ed8b250fae) (`#7 QuantumCoSignRequired`) |
| 06 | Token `approve()` Bypass Blocked On-Chain | 6,278,514 | [`fb82bbd7...`](https://stellar.expert/explorer/testnet/tx/fb82bbd7b95f24bc016d1c431fd3c0a00e50df06b501e2f1c15a1b46ba3ce6d8) (`#7 QuantumCoSignRequired`) |
| 07 | Tier-2 Transfer (2,500 XLM, Hybrid Co-Sign) | 6,278,515 | [`5c702f3a...`](https://stellar.expert/explorer/testnet/tx/5c702f3a4a9190ab4de993b332cbb5e3f1230a5256e98469d315c546859bdeed) |
| 08 | Emergency Recovery Initiated (ML-DSA-65 Only) | 6,278,518 | [`96732cf3...`](https://stellar.expert/explorer/testnet/tx/96732cf35c068ef743e164d6aa2f1084cff029f1ed73cf410d17aac4b816e4e4) |
| 09 | Owner Cancelled Recovery + Cooldown Armed | 6,278,519 | [`f9d5e069...`](https://stellar.expert/explorer/testnet/tx/f9d5e069a66ea46a067b08de6801875cfacf805d68724efc389d77b02eba98d9) |
| 10 | Immediate PQ Re-Attack Blocked On-Chain | 6,278,521 | [`7a535367...`](https://stellar.expert/explorer/testnet/tx/7a5353678f8ad32c6b3ec9f1dc07a002b7a4b82b573f291c93f39c3f202ee6bc) (`#15 RecoveryInCooldown`) |
| 11 | Deploy Recovery Demo Vault (15s Timelock) | 6,278,522 | [`22fad674...`](https://stellar.expert/explorer/testnet/tx/22fad674d187bdc71f94c775807059e8380a08b4464a7142cb3a6bc668c4a3de) |
| 12 | Fund Recovery Demo Vault (500 XLM) | 6,278,523 | [`e2c0b28b...`](https://stellar.expert/explorer/testnet/tx/e2c0b28bfa79d0bba252d1a0114cbda5a22f5d2cea0b2cefe7f8f0326d39ce60) |
| 13 | Initiate Lost-Device Recovery (ML-DSA-65 Only) | 6,278,524 | [`d50da742...`](https://stellar.expert/explorer/testnet/tx/d50da742b1a18d7e0128ee87773570e3c4b88a6a37e2a9e06494cd5d02ecc680) |
| 14 | Finalize Passkey Rotation (Permissionless) | 6,278,529 | [`05026c29...`](https://stellar.expert/explorer/testnet/tx/05026c29ea845256f69c66630a2c7a2e4839ef4ef19929a06815e82ee0d9965b) |
| 15 | Post-Recovery Spend with Replacement Passkey | 6,278,530 | [`6923cb04...`](https://stellar.expert/explorer/testnet/tx/6923cb04a24159ff2857fd7d4880aa9a586e3975b8a61b9b93c667bd62e4aaef) |

Full structured proof metadata is stored in [`deployments/testnet-proofs.json`](./deployments/testnet-proofs.json) (copied for static bundling in [`src/deployments/testnet-proofs.json`](./src/deployments/testnet-proofs.json)).

---

## Security Architecture & On-Chain Invariants

- **Structural Authorization Inspection (`policy.rs`):** `__check_auth` inspects every `Context` in `auth_contexts`. Only verified `transfer(from == self, to, amount)` invocations on `config.spend_token` accumulate toward the **fixed** `window_secs` passkey allowance anchored at the first spend after reset (at most `daily_limit` per window; worst case `2x daily_limit` across an immediate window boundary). Any `approve()`, secondary token call, foreign contract call, or contract-creation host fn forces `DualPasskeyAndPq`.
- **Self-Call Isolation:** Any authorization batch touching `self_addr` with `auth_contexts.len() != 1` aborts with `BatchedSelfCallForbidden`. Only `initiate_recovery`, `cancel_recovery`, `update_policy`, and `rotate_pq_key` are permitted from `__check_auth`.
- **Dual Early-Guard Order:** In `DualPasskeyAndPq`, `PasskeyAuth::None` fails with `MissingPasskeySig` and `PqAuth::None` fails with `QuantumCoSignRequired` prior to expensive signature checks, preserving the Tier-1 spend tracker on Tier-2 or blocked paths.
- **Soroban Domain Separation & WebAuthn Verification:** Signatures sign Soroban's host-computed `signature_payload` binding `(network_id, contract_id, nonce, signature_expiration_ledger, auth_invocations)`. Quantum signatures bind domain string `b"lifeboat:stellar:auth:v1"` in `env.crypto().ml_dsa_*_verify(...)`. WebAuthn assertions verify `authenticator_data.len() >= 37`, `WEBAUTHN_FLAG_UP` (`0x01`), `"type":"webauthn.get"`, base64url challenge matching `signature_payload`, `sha256(authenticator_data || sha256(client_data_json))`, and `secp256r1_verify` (origin and `rpIdHash` are intentionally unchecked on-chain so vaults remain portable across localhost and deployed domains).
- **Immutability & Factory Deployment:** `LifeboatAccount` is intentionally immutable (no contract upgrade entrypoint). `lifeboat-factory` uses caller-supplied `salt` via `deployer().with_current_contract(salt)`; users verify the deterministic deployed address matches their initialization transaction.

---

## Repository Structure

```text
├── crates/
│   └── lifeboat-types/        # Shared Soroban types, error codes, TTL & context constants
├── contracts/
│   ├── mldsa-verifier/        # Standalone stateless ML-DSA-44/65/87 Protocol 30 verifier
│   ├── lifeboat-account/      # Policy-enforcing CustomAccountInterface smart account
│   └── lifeboat-factory/      # Deterministic salt factory deploying LifeboatAccount vaults
├── deployments/
│   └── testnet-proofs.json    # Canonical Testnet contract IDs, hashes, and 15 TX receipts
├── docs/screenshots/          # Verified DPR-2 UI captures embedded above
├── scripts/
│   ├── deploy-testnet.mjs     # Uploads WASMs and instantiates verifier + factory on Testnet
│   ├── e2e-testnet.mjs        # Runs all 15 live Testnet lifecycle & failure proof steps
│   ├── verify-blocks.mjs      # Re-verifies Tier-2 & approve() policy rejections live
│   └── extend-ttl.mjs         # Extends Testnet WASM and contract instance TTLs
├── src/                       # React + TypeScript + Tailwind v4 web console
└── tests/                     # Vitest crypto & Soroban ScVal canonical encoding tests
```

---

## Limitations & Testnet Disclaimer

- **Testnet Prototype Only:** Lifeboat contracts and client tooling are unaudited hackathon software built strictly for **Stellar Testnet**. Do not deploy with real funds on Mainnet without an independent cryptographic and smart-contract security audit.
- **Simulated Virtual P-256 Passkey Mode:** Alongside **Hardware WebAuthn** passkey signing (Windows Hello, Touch ID, YubiKey, or Chromium DevTools virtual authenticators on `localhost`/HTTPS), the browser wizard provides a **Virtual P-256 Passkey** mode that signs real on-chain `secp256r1` assertions with `UP|UV` (`0x05`) in memory so evaluators without biometric hardware can verify every path in one click.
- **Demo Timelock Durations:** Showcases use shortened `recovery_delay_secs` (15s–90s) and `guardian_cooldown_secs` (15s–300s) so recovery flows complete within a live session; production configs should deploy with `>= 72h` recovery delays (`>= 10s` floor enforced on-chain).

---

## License

MIT — see [`LICENSE`](./LICENSE).
