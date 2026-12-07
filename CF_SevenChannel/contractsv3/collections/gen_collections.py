#!/usr/bin/env python3
"""Generate one collections config per (owner chaincode, home channel) from the table in
shared/cross_channel.go. Policy = the member organisations; collection-level endorsement policy =
any member peer (so a shared record can be written by either party without the other party's
chaincode namespace policy), memberOnlyRead/Write = true. Shared collections use requiredPeerCount 1:
the endorser must hand the data to another member peer before it endorses, so the other party can
read it as soon as the transaction commits (with 0, a newly started peer may lag until reconciliation)."""
import json, os, collections as C
S, I, V, P = "StartupOrgMSP", "InvestorOrgMSP", "ValidatorOrgMSP", "PlatformOrgMSP"
TABLE = [
    ("StartupPrivateData",      [S],          "startup-validator-channel",  "startup"),
    ("ValidatorPrivateData",    [V],          "startup-validator-channel",  "validator"),
    ("StartupValidatorShared",  [S, V],       "startup-validator-channel",  "startup"),
    ("StartupInvestorShared",   [S, I],       "startup-investor-channel",   "startup"),
    ("StartupPlatformShared",   [S, P],       "startup-platform-channel",   "startup"),
    ("InvestorValidatorShared", [I, V],       "investor-validator-channel", "investor"),
    ("InvestorPlatformShared",  [I, P],       "investor-platform-channel",  "investor"),
    ("ValidatorPlatformShared", [V, P],       "validator-platform-channel", "validator"),
    ("InvestorPrivateData",     [I],          "common-channel",             "investor"),
    ("PlatformPrivateData",     [P],          "common-channel",             "platform"),
    ("ThreePartyShared",        [S, I, P],    "common-channel",             "platform"),
    ("AllOrgsShared",           [S, I, V, P], "common-channel",             "platform"),
]
out = C.defaultdict(list)
for name, members, ch, owner in TABLE:
    pol = "OR(" + ",".join(f"'{m}.member'" for m in members) + ")"
    out[(owner, ch)].append({
        "name": name, "policy": pol,
        "requiredPeerCount": 1 if len(members) > 1 else 0, "maxPeerCount": 3, "blockToLive": 0,
        "memberOnlyRead": True, "memberOnlyWrite": True,
        "endorsementPolicy": {"signaturePolicy": "OR(" + ",".join(f"'{m}.peer'" for m in members) + ")"},
    })
here = os.path.dirname(os.path.abspath(__file__))
for (owner, ch), cols in sorted(out.items()):
    with open(os.path.join(here, f"{owner}@{ch}.json"), "w") as f:
        json.dump(cols, f, indent=2)
    print(f"{owner}@{ch}: {[c['name'] for c in cols]}")
