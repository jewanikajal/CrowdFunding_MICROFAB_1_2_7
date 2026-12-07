# Seven-channel chaincode, v3 (hardened)

Four chaincodes, one per organisation, as in `../contractsv2`:

| Module | Chaincode name | Committed on |
|---|---|---|
| `startuporg` | `startup` | startup-investor, startup-validator, startup-platform, common |
| `validatororg` | `validator` | startup-validator, investor-validator, validator-platform, common |
| `investororg` | `investor` | startup-investor, investor-validator, investor-platform, common |
| `platformorg` | `platform` | validator-platform, investor-platform, startup-platform, common |
| `platformorg` (same binary) | `cftoken` | common (token ledger, OutOf(2,4) endorsement) |

The business logic is the v2 code. The changes are in the shared layer, which `shared/` holds and
`sync_shared.sh` copies into each module:

- `shared/cross_channel.go`: home channel, owner chaincode and members of every collection;
  real private data collections; cross-channel writes go through a private outbox.
- `shared/bridge.go`: guarded `StoreData` / `ReadData`; `BridgeContract` (ListOutbox, ReadOutbox, ApplySync).
- `shared/security.go`: role guard, `txNow`, transient-map helpers (KYC, confidential inputs).
- `shared/token_operations.platform.go`: hardened token ledger (copied to `platformorg/token_operations.go`).
- `collections/`: one collections config per (owner chaincode, home channel), made by `gen_collections.py`.

Business-logic changes:
- `RegisterInvestor`: KYC data comes from the transient map; SEBI income OR net-worth check; owner binding.
- `MakeInvestment`: amount and currency from the transient map; investor ownership; campaign must be
  published and not blacklisted.
- New `ValidatorContract:BlacklistCampaign`.
- All 111 `time.Now()` calls replaced with the transaction timestamp.

Deploy, run and test: see `../SEVEN_CHANNEL_V3_ANALYSIS.md`.
