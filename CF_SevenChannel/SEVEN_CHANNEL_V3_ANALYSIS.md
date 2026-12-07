# Seven-channel architecture: analysis and v3 correction

This document covers the seven-channel variant of BlockAssist+:

- **v2**: `contractsv2/`, the code as published.
- **v3**: `contractsv3/`, the corrected and hardened code.

It explains what was wrong in v2, what v3 changes, and how both versions were tested on the same Fabric 2.5 network with the same tests. The single-channel and dual-channel versions were hardened earlier in the same way (see `benchmarks/THREAT_MODEL.md`). This document closes the gap for the third architecture.

**Result in one line:** On v2, 14 attacks and data-loss checks succeed and the honest business flow breaks at the first cross-channel step. On v3, the full flow works (16/16 positive controls) and all 18 attack, privacy and data-loss checks are blocked.

---

## 1. The architecture

The network has four organisations: StartupOrg (S), InvestorOrg (I), ValidatorOrg (V) and PlatformOrg (P). There are seven channels: one for each pair of organisations, plus a common channel for all four (see `MICROFAB.txt`).

| Channel | Members |
|---|---|
| startup-investor-channel | S, I |
| startup-validator-channel | S, V |
| startup-platform-channel | S, P |
| investor-validator-channel | I, V |
| investor-platform-channel | I, P |
| validator-platform-channel | V, P |
| common-channel | S, I, V, P |

Each organisation has its own chaincode (`startup`, `validator`, `investor`, `platform`). Each chaincode is committed on the four channels of its organisation.

The idea is that channel membership provides privacy: data that only S and V should see lives on startup-validator-channel. The business process, however, crosses channels all the time. For example:

1. The validator approves a campaign on startup-validator-channel.
2. The approval must reach PlatformOrg on validator-platform-channel.
3. The platform then publishes the campaign on common-channel.

So how data moves between channels decides whether the design works at all.

---

## 2. What was wrong in v2

Each finding has a test ID. Section 5 gives the measured result for each test.

| # | Finding | Effect | Tests |
|---|---|---|---|
| F1 | **"Private" data was stored in public world state.** `CrossChannelPut` did `PutState(collection+"_"+key)`; no real private data collection existed. | Every member of the channel can read it, and the plaintext is in every block (including for the orderer). For example, ValidatorOrg reads StartupOrg-only data, and StartupOrg reads InvestorOrg-only data on common-channel. | PR-01, PR-04, PR-07 |
| F2 | **Cross-channel writes do not work.** Writes to another channel went through `InvokeChaincode(..., otherChannel)`. Fabric discards every write made by a chaincode called on another channel. | Either the transaction is VALID and the write is silently lost (FN-03), or endorsement fails because one endorser is not on the target channel (FN-01, FN-02). The honest flow stops at "share approval with platform", so no campaign can ever be published and no investor can register. | FN-01, FN-02, FN-03, POS-06…POS-11 |
| F3 | **Unauthenticated write backdoor.** `StoreData(collection, key, value)` was a public transaction that wrote anything for anyone. | InvestorOrg rewrote the amount and status of an investment held by the startup chaincode, and wrote arbitrary data into the shared store. | SA-01, SA-07 |
| F4 | **No role checks.** None of the startup, validator or investor chaincodes checked who was calling (0 `GetMSPID` checks). With MAJORITY endorsement, the honest peer of the other organisation simply runs the code and endorses. | InvestorOrg posted a risk score as ValidatorOrg, and accepted its own investment proposal as StartupOrg. | SA-02, SA-03 |
| F5 | **Four separate token ledgers.** The token contract lived in the `platform` chaincode, which is committed on four channels, so each channel had its own ledger. | The same account was created twice with different balances. InvestorOrg opened an account with a balance it chose (1,000,000 CFT). | SA-04, SA-05 |
| F6 | **Confidential data passed as transaction arguments.** Aadhaar, PAN and income went into `RegisterInvestor`, and the amount into `MakeInvestment`. | Arguments are stored in the block for every channel member and the orderer. | PR-03, PR-05 |
| F7 | **No fraud or eligibility checks before investing.** | An unregistered investor invested in an unpublished campaign. | SA-08 |
| F8 | **Non-deterministic timestamps.** `time.Now()` was used 111 times. | Endorsers produce different results, so the endorsement does not match and the transaction is rejected. This shows up at random under load. | static (111 → 0) |
| F9 | `ThreePartyShared` was not mapped to any channel; it fell back to common-channel by default. | Unclear who may read three-party agreements. | static |
| F10 | `CreateInvestmentProposal` (investor) verified the campaign through `GetPublishedCampaign`, which reads **PlatformOrg-only** data. | It only worked because of F1. Once the data is really private, the investor cannot read it. | POS-15 (fixed in v3) |

---

## 3. What v3 changes

The business logic of v2 is kept. All changes sit in a shared layer (`contractsv3/shared/`, copied into each chaincode by `sync_shared.sh`) plus a few targeted function changes.

### 3.1 Data placement: one home for every collection

Each collection has one home channel, one owner chaincode and a fixed member list. On its home channel it is a **real private data collection** (PDC): its policy lists exactly those members, with member-only read and write. The configs are in `contractsv3/collections/<chaincode>@<channel>.json`.

| Collection | Members | Home channel | Owner chaincode |
|---|---|---|---|
| StartupPrivateData | S | startup-validator | startup |
| ValidatorPrivateData | V | startup-validator | validator |
| StartupValidatorShared | S, V | startup-validator | startup |
| StartupInvestorShared | S, I | startup-investor | startup |
| StartupPlatformShared | S, P | startup-platform | startup |
| InvestorValidatorShared | I, V | investor-validator | investor |
| InvestorPlatformShared | I, P | investor-platform | investor |
| ValidatorPlatformShared | V, P | validator-platform | validator |
| InvestorPrivateData | I | common | investor |
| PlatformPrivateData | P | common | platform |
| ThreePartyShared | S, I, P | common | platform (was unmapped, F9) |
| AllOrgsShared | S, I, V, P | common | platform |

Because the data is now in real PDCs, the other channel members and the orderer only see hashes (fixes F1).

### 3.2 Moving data: four rules

`CrossChannelPut` and `CrossChannelGet` in `shared/cross_channel.go` pick one of four paths:

1. **Same channel, own chaincode:** `PutPrivateData` / `GetPrivateData`.
2. **Same channel, another organisation's chaincode:** call that chaincode's `StoreData` / `ReadData`. Fabric commits writes made through a same-channel chaincode call. `StoreData` now refuses direct calls from clients, accepts only collections it owns on that channel, and only from member organisations (fixes F3).
3. **Other channel, read:** a read-only cross-channel call. This works because an organisation only reads collections it belongs to, so its own peer is joined to the home channel.
4. **Other channel, write: private outbox and relay** (fixes F2).
   - The record goes into the writer's **implicit organisation collection** (`_implicit_org_<MSP>`) on the source channel. Only the writer's own peers store it; other organisations and the orderer see a hash.
   - The transaction emits a `CrossChannelSync` event.
   - The writer's relay (`benchmarks/bridge/relay7.js`) calls `BridgeContract:ApplySync` on the target channel.
   - The endorsing peer reads the entry itself from its own copy of the source ledger. It checks the SHA-256 hash, the target channel, chaincode and collection, and that the writer is a member. It then writes the record exactly once (a `SYNCED_` marker makes a replay a no-op).
   - The relay only passes a key, so it cannot invent or change data (SA-07). Another organisation cannot even read the outbox entry (PR-06).

This differs from the dual-channel v3 bridge, whose outbox is public on the source channel. Here the outbox is private to the writer, which matters because a bilateral source channel contains a third party.

### 3.3 Who may do what

- **Role guard** (`BeforeTransaction`, `shared/security.go`): each state-changing function of a chaincode may only be called by a client of the owning organisation. Read functions (`Get*`, `Is*`, `Calculate*`) stay open and are protected by PDC membership. `CreateDispute` is open to all four organisations. This fixes F4.
- **Endorsement policies:**
  - Each chaincode is endorsed only by its owner: `OR('<Owner>MSP.peer')`. Only StartupOrg's peers can endorse changes to the `startup` namespace, and so on.
  - Each shared collection has a collection-level policy, OR of its member peers. Either party can write the shared record without the other party's namespace policy.
  - Shared collections use `requiredPeerCount: 1`. The data must reach the other party's peer before endorsement completes, so it is readable as soon as the transaction commits.
- **One token ledger:** token functions run only in the `cftoken` namespace, the platform binary deployed once on common-channel with an **OutOf(2,4)** policy. A single organisation, even PlatformOrg, cannot change balances alone (SA-06). Minting and similar operations are PlatformOrg-only. Transfers need the account controller. This fixes F5.

### 3.4 Confidential inputs and business checks

- `RegisterInvestor`: income, Aadhaar, PAN (and optionally net worth and financial assets) come from the transient map under key `kyc`. Transient data never goes into the block. Eligibility uses the SEBI income route or the net-worth routes. The investor ID is bound to the registering client. Fixes F6.
- `MakeInvestment`:
  - amount and currency come from transient key `private`;
  - the caller must own the investor ID;
  - the campaign must be published and open on common-channel;
  - the campaign must not be blacklisted.

  Fixes F6 and F7.
- New `ValidatorContract:BlacklistCampaign`: puts the marker in AllOrgsShared on common-channel. `MakeInvestment` checks it (SA-08).
- `CreateInvestmentProposal` reads the public portal record (fixes F10).
- `time.Now()` is replaced by the transaction timestamp in all 111 places (fixes F8).

---

## 4. How it was tested

The network was the from-scratch Fabric 2.5.16 network in `benchmarks/`:

- `netgen.py` has a new `seven` topology.
- `network.sh` installs all four chaincodes on every peer, as `deploy_chaincode.sh` does on Microfab.
- Each chaincode is committed on its organisation's four channels. v3 also uses the collection configs and the `cftoken` deployment.

Setup:

- 1 peer per organisation with CouchDB, 1 Raft orderer, TLS on.
- v2 used the channel default endorsement policy (MAJORITY), as on Microfab.

```bash
cd benchmarks
./build_chaincode.sh          # builds *_seven7_v2 and *_seven7_v3 binaries
./run_seven.sh                # fresh network for v2, run suite; fresh network for v3, run suite
```

The suite is `benchmarks/attacks/seven.js`. It runs the same test IDs against both versions:

- **POS**: positive controls. The honest flow from campaign creation to investment, across five of the seven channels. They guard against "blocked" only meaning "broken".
- **FN**: whether a cross-channel write actually arrives.
- **SA**: attacks.
- **PR**: privacy. Each check either reads with another organisation's identity, or searches the raw transaction (fetched through `qscc` by another organisation) for a unique marker.

For v3 the relay runs inline: after each transaction, the writer forwards its own outbox entries.

Before another organisation reads, the suite waits until every peer of the channel has the block. Without that wait, a check on a freshly started network can fail only because the other peer is a block behind.

---

## 5. Results

Raw data: `benchmarks/results/seven/v2.json`, `v3.json` and the `.log` files.

| ID | Check | v2 | v3 |
|---|---|---|---|
| POS-00…05 | Register startup, create campaign, submit, read hash, open and approve validation (startup-validator-channel) | PASS | PASS |
| POS-06 | Validator shares the approval with the platform (write to validator-platform-channel) | **FAIL** | PASS (relayed) |
| POS-07 | Platform reads the approval | **FAIL** | PASS |
| POS-08 | Startup shares the campaign with the platform (write to startup-platform-channel) | **FAIL** | PASS (relayed) |
| POS-09 | Platform publishes on common-channel (reads both shares across channels) | **FAIL** | PASS |
| POS-10 | Investor sees the published campaign | **FAIL** | PASS |
| POS-11 | Investor registration (common-channel; PAN goes to investor-validator-channel) | **FAIL** | PASS (relayed) |
| POS-12, 13 | Investment on startup-investor-channel, visible to both parties | PASS | PASS |
| POS-14 | Token account on `cftoken` with 2-of-4 endorsement | – | PASS |
| POS-15 | Investment proposal | – | PASS |
| FN-01 | Approval arrives on validator-platform-channel | VULNERABLE (endorsement fails) | MITIGATED |
| FN-02 | PAN arrives on investor-validator-channel | VULNERABLE (cannot be endorsed) | MITIGATED |
| FN-03 | Investor's own copy of the investment exists after a **VALID** MakeInvestment | VULNERABLE (silently lost) | MITIGATED |
| SA-01 | Client calls `StoreData` to overwrite another organisation's record | VULNERABLE | MITIGATED |
| SA-02 | InvestorOrg runs ValidatorOrg's `AssignRiskScore` | VULNERABLE | MITIGATED |
| SA-03 | InvestorOrg accepts its own proposal as StartupOrg | VULNERABLE | MITIGATED |
| SA-04 | InvestorOrg opens a token account with a chosen balance | VULNERABLE | MITIGATED |
| SA-05 | Same token account on two channels with different balances | VULNERABLE | MITIGATED |
| SA-06 | One organisation alone endorses a token transaction | N/A¹ | MITIGATED |
| SA-07 | Forged or foreign relay / write into the cross-channel store | VULNERABLE | MITIGATED |
| SA-08 | Investment the platform should refuse² | VULNERABLE | MITIGATED |
| PR-01 | ValidatorOrg reads StartupPrivateData | VULNERABLE | MITIGATED |
| PR-02 | Other organisations read InvestorPrivateData (KYC) | NOT REACHABLE³ | MITIGATED |
| PR-03 | Aadhaar in the RegisterInvestor transaction | NOT REACHABLE³ | MITIGATED |
| PR-04 | Private campaign record in plaintext in the block write-set | VULNERABLE | MITIGATED⁴ |
| PR-05 | Investment amount in the MakeInvestment transaction | VULNERABLE | MITIGATED |
| PR-06 | Third organisation reads a cross-channel transfer | N/A¹ | MITIGATED |
| PR-07 | StartupOrg reads a record InvestorOrg stored as private on common-channel | VULNERABLE | MITIGATED |
| **Total** | | **14 vulnerable; flow broken at POS-06** | **0 vulnerable; 16/16 PASS, 18/18 MITIGATED** |

Notes:

1. Not applicable in v2: v2 has no single-organisation token policy and no working cross-channel transfer to test.
2. v2: an unregistered investor invested in an unpublished campaign. v3: investing in a published but blacklisted campaign is refused.
3. Not reachable in v2 because `RegisterInvestor` can never be endorsed (FN-02). The code shows the data would be exposed: KYC values are plain arguments and are written with `PutState`.
4. In v3 the campaign document list still travels as an **argument** of `CreateCampaign` / `SubmitForValidation`. It no longer appears in the write-set (1 occurrence instead of 5). See the residual risks.

---

## 6. Residual risks and trade-offs

These are stated openly so they can be reported honestly.

1. **Remaining plaintext arguments.** Campaign documents (`CreateCampaign`, `SubmitForValidation`) and the proposal terms (`CreateInvestmentProposal`, `RespondToInvestmentProposal`) are still arguments. They are visible to the two members of the bilateral channel, who are the intended parties, and to the orderer. Moving them to the transient map, as was done for KYC and amounts, is a mechanical change if the orderer must not see them.
2. **Owner-only endorsement.** Each organisation alone vouches for its own namespace. That suits a design where every organisation owns its data, but a compromised organisation can still write false data **in its own namespace**. Shared records accept any member's peer. Money (`cftoken`) always needs two organisations.
3. **Cross-channel writes are asynchronous.** They arrive when the writer's relay forwards them, normally within a few seconds. If the relay is down, delivery is delayed but nothing is lost: the entry stays in the outbox and replays are harmless.
4. **`requiredPeerCount: 1` on shared collections** means a write fails if the other party's peers are all offline. This is an availability-for-consistency choice and can be set back to 0.
5. **Cross-channel reads need the caller's own peer** to be joined to the home channel. Clients must therefore endorse on their own organisation's peers (Fabric's recommended pattern for private data). The test client and `relay7.js` both do this.

---

## 7. Comparison with the other architectures (all hardened)

| | Single channel | Dual channel (v3) | Seven channel (v3) |
|---|---|---|---|
| Channels the business flow uses | 1 | 2 | 5 of 7 in the tested flow |
| Cross-channel transfer | – | public outbox + relay | **private** outbox (implicit collection) + relay |
| Confidentiality between organisations | PDCs only | channel + PDCs | channel + PDCs |
| Token ledger | `cftoken`, 2-of-4 | `cftoken`, 2-of-4 | `cftoken`, 2-of-4 |
| Role guard, transient KYC and amount, txNow | yes | yes | yes |
| Operational cost | 1 chaincode, 1 channel | 2 chaincodes, 2 channels, relay | 4 chaincodes on 7 channels (17 definitions), 4 relays |

The seven-channel design gives the strongest separation: a bilateral channel's blocks never reach the other two organisations. It also has the most moving parts. In v2 that complexity hid a design that could not complete its own business process. v3 makes it work and makes it safe.

---

## 8. Files

| Path | What |
|---|---|
| `CF_SevenChannel/contractsv3/` | hardened chaincode (four modules, `shared/`, `collections/`, `README.md`) |
| `CF_SevenChannel/contractsv2/` | unchanged original |
| `benchmarks/netgen.py`, `network.sh` | `seven` topology; `SEVEN_V3=1` deploys v3 |
| `benchmarks/build_chaincode.sh` | builds the v2 and v3 seven-channel binaries |
| `benchmarks/attacks/seven.js`, `run_seven.sh` | test suite and runner |
| `benchmarks/bridge/relay7.js` | standalone per-organisation relay (same logic as the suite's inline relay; the measured runs used the inline relay) |
| `benchmarks/results/seven/` | results (JSON, logs, `table.md`) |
