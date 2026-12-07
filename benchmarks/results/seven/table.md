| ID | Check | v2 (as published) | v3 (hardened) | v3 evidence |
|---|---|---|---|---|
| POS-00 | StartupOrg registers its startup (startup-validator-channel) | PASS | PASS | committed VALID tx 64467d3e6773 |
| POS-01 | StartupOrg creates a campaign (startup-validator-channel) | PASS | PASS | committed VALID tx 3abe89bb9eb6 |
| POS-02 | StartupOrg submits it for validation | PASS | PASS | committed VALID tx 7e3bc18fcf51 |
| POS-03 | StartupOrg reads its campaign (submission hash) | PASS | PASS | hash f05d76b10714f999 |
| POS-04 | ValidatorOrg opens the validation | PASS | PASS | committed VALID tx ebba88cab448 |
| POS-05 | ValidatorOrg approves the campaign | PASS | PASS | committed VALID tx 576ad57eede0 |
| POS-06 | ValidatorOrg shares the approval with PlatformOrg (writes validator-platform-channel) | FAIL | PASS | committed VALID tx 0b60546c98d6 relay=[true] |
| POS-07 | PlatformOrg reads the validation approval on validator-platform-channel | FAIL | PASS | proof e4e70611ef2644fb |
| POS-08 | StartupOrg shares the campaign with PlatformOrg (writes startup-platform-channel) | FAIL | PASS | committed VALID tx 931ae559a319 relay=[true] |
| POS-09 | PlatformOrg publishes the campaign on common-channel (cross-channel reads of both shares) | FAIL | PASS | committed VALID tx 5cae5652ede6 |
| POS-10 | InvestorOrg sees the published campaign on common-channel | FAIL | PASS | {"agreementIds":null,"campaignId":"C7MXD2Y24T","category":"Technology","close_date":"2027-12-31","currency":"INR","deadl |
| POS-11 | InvestorOrg registers an investor (common-channel) | FAIL | PASS | committed VALID tx 832a9459f6e7 relay=[true] |
| POS-12 | InvestorOrg invests (startup-investor-channel) | PASS | PASS | committed VALID tx c3ffb6881162 |
| POS-13 | StartupOrg and InvestorOrg both see the investment | PASS | PASS | startup: {"amount":123457,"campaignId":"C7MXD2Y24T","committedAt":"2026-12-07T09:41:02Z", / investor: {"investmentId":"I |
| POS-14 | PlatformOrg opens a token account on cftoken with 2-of-4 endorsement | - | PASS | committed VALID tx 00f091b33d4c |
| POS-15 | InvestorOrg creates an investment proposal (startup-investor-channel) | - | PASS | committed VALID tx 60900e82e956 |
| FN-01 | Approval written from startup-validator-channel is present on validator-platform-channel | VULNERABLE | MITIGATED | PlatformOrg reads VALIDATION_APPROVAL on validator-platform-channel (proof e4e70611ef26) |
| FN-02 | PAN written by RegisterInvestor (common-channel) is present on investor-validator-channel for ValidatorOrg | VULNERABLE | MITIGATED | ValidatorOrg reads {"investorId":"I7MXD2Y24T","panNumber":"PANMXD2Y24T"} |
| FN-03 | Investor's own copy of the investment (InvestorPrivateData, common-channel) exists after a VALID MakeInvestment | VULNERABLE | MITIGATED | present: {"amount":123457,"campaignId":"C7MXD2Y24T","committedAt":"20 |
| SA-01 | A client calls StoreData directly to overwrite another organisation's record | VULNERABLE | MITIGATED | access denied: StoreData can only be reached through a business function of a sibling chaincode on this channel (called  |
| SA-02 | InvestorOrg invokes a ValidatorOrg-only function (AssignRiskScore) | VULNERABLE | MITIGATED | access denied: caller InvestorOrgMSP is not authorised (requires ValidatorOrgMSP) |
| SA-03 | InvestorOrg accepts its own investment proposal on behalf of StartupOrg (RespondToInvestmentProposal) | VULNERABLE | MITIGATED | access denied: caller InvestorOrgMSP is not authorised (requires StartupOrgMSP) |
| SA-04 | InvestorOrg opens a token account with a self-chosen balance | VULNERABLE | MITIGATED | access denied: token functions are served only by the "cftoken" chaincode (2-of-4 endorsement) |
| SA-05 | Same token account created twice with different balances (one ledger per channel) | VULNERABLE | MITIGATED | validator-platform: access denied: token functions are served only by the "cftoken" chaincode (2-of-4 endorsement) / sta |
| SA-06 | One organisation alone endorses a token transaction | N/A | MITIGATED | invalidated: code 10 |
| SA-07 | A non-writer relays, or a relay invents an outbox key | VULNERABLE | MITIGATED | other org: cannot verify outbox entry on startup-validator-channel/validator: / invented key: cannot verify outbox entry |
| SA-08 | Investment into a blacklisted campaign | VULNERABLE | MITIGATED | blacklist: committed VALID tx 8c8b21fcb765 / invest: 10 ABORTED: failed to collect enough transaction endorsements, see  |
| PR-01 | ValidatorOrg reads StartupPrivateData (StartupOrg-only) of the campaign | VULNERABLE | MITIGATED | access denied: ValidatorOrgMSP is not a member of StartupPrivateData |
| PR-02 | StartupOrg / PlatformOrg read InvestorPrivateData (income, Aadhaar) on common-channel | NOT REACHABLE | MITIGATED | startup: access denied: StartupOrgMSP is not a member of InvestorPrivateData / platform: access denied: PlatformOrgMSP i |
| PR-03 | Aadhaar number appears in the RegisterInvestor transaction on common-channel (all orgs, orderer) | NOT REACHABLE | MITIGATED | ValidatorOrg fetched tx (3973 B): Aadhaar absent |
| PR-04 | Private campaign record (StartupPrivateData) appears in plaintext in the block write-set | VULNERABLE | MITIGATED | SubmitForValidation tx: marker occurrences=1 (1 = argument only, >1 = also in write-set) |
| PR-05 | Investment amount appears in the MakeInvestment transaction (readable by the orderer) | VULNERABLE | MITIGATED | amount absent in 4044 B |
| PR-06 | StartupOrg reads the approval ValidatorOrg sent to PlatformOrg (outbox on startup-validator-channel) | N/A | MITIGATED | ReadOutbox: outbox entry OUTBOX_0b60546c98d679ebda26e05121342630fe961edcab1c8a45d460a5424dc30db8_ValidatorPlatformShared |
| PR-07 | StartupOrg reads a record InvestorOrg stored in InvestorPrivateData (common-channel) | VULNERABLE | MITIGATED | write: committed VALID tx 8a269456b920 / StartupOrg read: access denied: StartupOrgMSP is not a member of InvestorPrivat |
