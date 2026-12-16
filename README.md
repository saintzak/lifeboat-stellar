# Lifeboat

**Hybrid Passkey (`secp256r1`) + NIST FIPS 204 Post-Quantum (`ML-DSA-65`) Smart Account on Stellar Protocol 30 ("Bell").**

Lifeboat solves both halves of self-custody: everyday passkey payments without seed phrases, and quantum-resistant recovery plus large-transfer co-signing backed by Stellar Protocol 30's native `ml_dsa_65_verify` host function.

![Lifeboat Tier-2 hybrid transfer decision gate](./docs/screenshots/readme-1-decision.png)

---

## Overview

Single-key smart wallets leave users exposed to two opposite failure modes: losing their passkey device permanently locks funds, while granting unrestricted passkey signing leaves high-value balances exposed to allowance-bypass exploits (`approve()`) or device theft.

Lifeboat replaces single-key custody with a policy-enforced Soroban smart account (`CustomAccountInterface::__check_auth`) combining two independent cryptographic domains:

1. **Daily Passkey Allowance (Tier 1 — `secp256r1` WebAuthn):** Transfers up to a configurable 24-hour XLM cap require only a WebAuthn passkey assertion (64-byte ECDSA P-256 signature + challenge & `webauthn.get` ceremony check on-chain).
2. **High-Value & Privilege Co-Sign (Tier 2 — `secp256r1` + `ML-DSA-65`):** Any transfer above the remaining 24-hour allowance, any `approve()` call, any secondary token or arbitrary contract call, contract deployment host functions, `update_policy`, or `rotate_pq_key` triggers `DualPasskeyAndPq` — requiring both the active passkey and a 3,309-byte FIPS 204 `ML-DSA-65` co-signature bound to context `lifeboat:stellar:auth:v1`. Tier-2 transfers preserve the remaining Tier-1 daily allowance.
3. **Time-Locked Quantum Recovery with Stolen-Backup Defense:** If the user loses their passkey device, their `ML-DSA-65` backup key alone can call `initiate_recovery` to propose a replacement passkey after an on-chain timelock expires (`finalize_recovery` is permissionless post-timelock). If an attacker attempts recovery with a stolen backup key, the legitimate passkey owner can call `cancel_recovery` (`PasskeyOnly`) at any moment during the countdown, aborting the swap and enforcing a guardian cooldown lock (`RecoveryInCooldown`).

![Lifeboat active ML-DSA-65 recovery countdown and passkey cancellation banner](./docs/screenshots/readme-2-recovery.png)

---

## How to Run & Verify Locally

### Prerequisites

- Node.js `>= 22` and `npm`
- Rust toolchain + `wasm32v1-none` target + `stellar` CLI `>= 30.0.0` (only needed to recompile Soroban WASM artifacts or re-run `cargo test --workspace`)

### 1. Run the Live Testnet Web Console

```bash
npm ci
npm run demo
```

Open `http://127.0.0.1:5173`. The app loads live read-only Testnet state from the deployed primary showcase vault immediately without requiring wallet setup. Click **Create test vault** to fund a browser fee-payer via Friendbot, deploy a fresh `LifeboatAccount` on Stellar Testnet via `lifeboat-factory`, and test live Tier-1 passkey transfers, Tier-2 blocks/co-signs, and ML-DSA recovery.

### 2. Re-Simulate Live Policy Guard Blocks Against Testnet

```bash
npm run verify:blocks
```

Replays unsigned over-limit transfer and `approve()` bypass probes against `CAFYVW3HOSFDA627CAB3I5N2DEJNYW4SHKLO25IV46235GVGHR6K4LGA` on live Soroban RPC and confirms both return contract error `#7 QuantumCoSignRequired`.

### 3. Run Unit & Contract Test Suites

```bash
npm test
cargo test --workspace
```

- `npm test` runs Vitest checks over `@noble/post-quantum` ML-DSA signing vectors and canonical Soroban `ScVal` encoding.
- `cargo test --workspace` compiles and executes unit and `proptest` suites across `mldsa-verifier`, `lifeboat-account`, and `lifeboat-factory` (`9 passed, 0 failed`).

### 4. Re-Run Full 15-Step Testnet Proof Suite or Extend TTLs

```bash
npm run e2e:testnet
npm run extend:ttl
```

---

## Verified Stellar Testnet Deployment

All contracts, WASM blobs, and all 15 proof transactions run on **Stellar Testnet (Protocol 30)**.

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

Full structured proof metadata is stored in [`deployments/testnet-proofs.json`](./deployments/testnet-proofs.json).

---

## Security Architecture & On-Chain Invariants

- **Structural Authorization Inspection (`policy.rs`):** `__check_auth` inspects every `Context` inside `auth_contexts`. Only verified `transfer(from == self, to, amount)` calls against `config.spend_token` accumulate toward the rolling `window_secs` passkey allowance. Token `approve()`, secondary token transfers, arbitrary contract invocations, and contract deployments force `DualPasskeyAndPq`.
- **Self-Call Isolation:** Any authorization batch touching `self_addr` with `auth_contexts.len() != 1` aborts with `BatchedSelfCallForbidden`. Only `initiate_recovery`, `cancel_recovery`, `update_policy`, and `rotate_pq_key` are permitted entrypoints from `__check_auth`.
- **Dual Early-Guard Order:** In `DualPasskeyAndPq`, `PasskeyAuth::None` fails with `MissingPasskeySig` and `PqAuth::None` fails with `QuantumCoSignRequired` before signature verification, producing clean deterministic diagnostics and never mutating the 24-hour Tier-1 spend tracker on Tier-2 or blocked paths.
- **Soroban Native Domain Separation & Replay Resistance:** Signatures sign Soroban's host-computed 32-byte `signature_payload` binding `(network_id, contract_id, nonce, signature_expiration_ledger, auth_invocations)`. Quantum signatures additionally enforce the domain-separation string `b"lifeboat:stellar:auth:v1"` via Protocol 30's `env.crypto().ml_dsa_*_verify(...)`, while WebAuthn assertions bind `"type":"webauthn.get"`, `authenticator_data` (`UP` flag `0x01`), and the base64url challenge digest of `signature_payload`.
- **Anti-Hijack Cooldown:** Cancelling a recovery arms `now + guardian_cooldown_secs` before any subsequent `initiate_recovery` call can pass `__check_auth` (`RecoveryInCooldown`).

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
│   └── testnet-proofs.json    # Verified Testnet contract IDs, hashes, and 15 TX receipts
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
- **Simulated Virtual P-256 Passkey Option:** Alongside real **Hardware WebAuthn** passkey signing (Windows Hello, Touch ID, YubiKey, or Chromium DevTools virtual authenticators), the browser test wizard includes a **Virtual P-256 Passkey** mode that signs genuine on-chain `secp256r1` assertions with `authenticator_data` `UP|UV` (`0x05`) in memory so judges without biometric hardware can verify end-to-end on-chain behavior in one click.
- **Timelock Duration in Demo Flows:** Showcases configure shorter `recovery_delay_secs` (15s–90s) and `guardian_cooldown_secs` (15s–300s) so recovery flows complete within a single session; production configs enforce `>= 10s` on-chain with `72h+` recommended at deploy.

---

## License

MIT — see [`LICENSE`](./LICENSE).
