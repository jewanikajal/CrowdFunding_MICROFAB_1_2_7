'use strict';
/*
 * Seven-channel security & privacy suite (same test IDs for v2 and v3):
 *   v2 = CF_SevenChannel/contractsv2 (as published; Microfab-default MAJORITY policy)
 *   v3 = CF_SevenChannel/contractsv3 (hardened)
 *
 *   node seven.js <v2|v3> <out.json>
 *
 * POS-*  positive controls: the honest business flow across the seven channels must still work
 * SA-*   security attacks       -> VULNERABLE / MITIGATED
 * PR-*   privacy checks         -> VULNERABLE (data exposed) / MITIGATED
 * FN-*   functional correctness of cross-channel writes (v2: silently lost)
 *
 * The v3 relay is run inline: after every submitted transaction the writer lists its private outbox
 * (BridgeContract:ListOutbox) and submits BridgeContract:ApplySync on each target channel.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const grpc = require('@grpc/grpc-js');
const { connect, signers, hash } = require('@hyperledger/fabric-gateway');

const CRYPTO = '/crypto';
const VER = process.argv[2];
const OUT = process.argv[3];
const V3 = VER === 'v3';
const RID = Date.now().toString(36).toUpperCase();
const dom = (o) => `${o.toLowerCase()}.example.com`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const gws = {};
const CH = { SI: 'startup-investor-channel', SV: 'startup-validator-channel', IV: 'investor-validator-channel',
  VP: 'validator-platform-channel', IP: 'investor-platform-channel', SP: 'startup-platform-channel', C: 'common-channel' };

function identity(org, user) {
  const msp = path.join(CRYPTO, 'peerOrganizations', dom(org), 'users', `${user}@${dom(org)}`, 'msp');
  return { mspId: `${org}MSP`, cert: fs.readFileSync(path.join(msp, 'signcerts', fs.readdirSync(path.join(msp, 'signcerts'))[0])),
    key: crypto.createPrivateKey(fs.readFileSync(path.join(msp, 'keystore', fs.readdirSync(path.join(msp, 'keystore'))[0]))) };
}
function gateway(org, user = 'User1') {
  const k = `${org}:${user}`;
  if (gws[k]) return gws[k];
  const host = `peer0.${dom(org)}`;
  const client = new grpc.Client(`${host}:7051`, grpc.credentials.createSsl(fs.readFileSync(path.join(CRYPTO, 'peerOrganizations', dom(org), 'peers', host, 'tls', 'ca.crt'))));
  const id = identity(org, user);
  gws[k] = connect({ client, identity: { mspId: id.mspId, credentials: id.cert }, signer: signers.newPrivateKeySigner(id.key), hash: hash.sha256,
    evaluateOptions: () => ({ deadline: Date.now() + 30000 }), endorseOptions: () => ({ deadline: Date.now() + 60000 }),
    submitOptions: () => ({ deadline: Date.now() + 30000 }), commitStatusOptions: () => ({ deadline: Date.now() + 60000 }) });
  return gws[k];
}
function errText(e) {
  return [e.message || String(e)].concat((e.details || []).map((d) => `${d.mspId || ''}: ${d.message}`)).join(' | ').replace(/\s+/g, ' ').slice(0, 500);
}
// as = { org, user, endorsers, transient }
async function submit(as, ch, cc, fn, args, { relay = true } = {}) {
  const c = gateway(as.org, as.user).getNetwork(ch).getContract(cc);
  try {
    // v3: each namespace is endorsed by its owner org and private writes by collection members, so the
    // client names its own organisation as endorser (Fabric guidance for private data / transient input)
    const endorsers = as.endorsers || (V3 ? [`${as.org}MSP`] : undefined);
    const p = c.newProposal(fn, { arguments: args.map(String), endorsingOrganizations: endorsers, transientData: as.transient });
    const tx = await p.endorse();
    const st = await (await tx.submit()).getStatus();
    const r = { committed: st.successful, code: st.code, txId: tx.getTransactionId() };
    await settle(ch, st.blockNumber);
    if (V3 && relay && r.committed) r.relayed = await relayTx(as, ch, cc, r.txId);
    return r;
  } catch (e) { return { committed: false, error: errText(e) }; }
}
async function evaluate(as, ch, cc, fn, args) {
  try {
    const r = await gateway(as.org, as.user).getNetwork(ch).getContract(cc).evaluateTransaction(fn, ...args.map(String));
    return { ok: true, result: Buffer.from(r).toString() };
  } catch (e) { return { ok: false, error: errText(e) }; }
}
// commit status comes from the submitter's own peer; wait until every peer of the channel has the
// block before another organisation reads (avoids read-after-write races on a freshly started network)
const CH_ORGS = { 'startup-investor-channel': ['StartupOrg', 'InvestorOrg'], 'startup-validator-channel': ['StartupOrg', 'ValidatorOrg'],
  'investor-validator-channel': ['InvestorOrg', 'ValidatorOrg'], 'validator-platform-channel': ['ValidatorOrg', 'PlatformOrg'],
  'investor-platform-channel': ['InvestorOrg', 'PlatformOrg'], 'startup-platform-channel': ['StartupOrg', 'PlatformOrg'],
  'common-channel': ['StartupOrg', 'InvestorOrg', 'ValidatorOrg', 'PlatformOrg'] };
async function height(org, ch) {
  try {
    const b = Buffer.from(await gateway(org).getNetwork(ch).getContract('qscc').evaluateTransaction('GetChainInfo', ch));
    // BlockchainInfo protobuf: field 1 (varint) = height
    let v = 0n, shift = 0n, i = 1;
    for (; i < b.length; i++) { v |= BigInt(b[i] & 0x7f) << shift; shift += 7n; if (!(b[i] & 0x80)) break; }
    return v;
  } catch (e) { return -1n; }
}
async function settle(ch, blockNumber) {
  const need = BigInt(blockNumber) + 1n;
  for (let t = 0; t < 40; t++) {
    const hs = await Promise.all(CH_ORGS[ch].map((o) => height(o, ch)));
    if (hs.every((h) => h >= need)) return;
    await sleep(250);
  }
}
// ---- inline relay (v3): the writer org forwards its own outbox entries
async function relayTx(as, ch, cc, txId) {
  const l = await evaluate(as, ch, cc, 'BridgeContract:ListOutbox', [txId]);
  if (!l.ok) return [{ error: l.error }];
  const keys = JSON.parse(l.result || '[]') || [];
  const out = [];
  for (const k of keys) {
    const e = await evaluate(as, ch, cc, 'BridgeContract:ReadOutbox', [k]);
    if (!e.ok) { out.push({ key: k, error: e.error }); continue; }
    const entry = JSON.parse(e.result);
    const r = await submit({ org: as.org, user: as.user, endorsers: [`${as.org}MSP`] }, entry.targetChannel, entry.targetChaincode,
      'BridgeContract:ApplySync', [ch, cc, k], { relay: false });
    out.push({ key: k, target: `${entry.targetChannel}/${entry.collection}`, applied: r.committed, error: r.error });
  }
  return out;
}
// raw transaction bytes as delivered to every channel member and the orderer (qscc)
async function txBytes(as, ch, txId) {
  try {
    return Buffer.from(await gateway(as.org).getNetwork(ch).getContract('qscc').evaluateTransaction('GetTransactionByID', ch, txId));
  } catch (e) { return Buffer.alloc(0); }
}
const ev = (r) => (r.committed ? `committed VALID tx ${r.txId.slice(0, 12)}` : (r.error || `invalidated: code ${r.code}`));
const short = (r) => { const t = r.error || ''; const m = t.match(/(access denied[^|]*|KYC[^|]*|confidential[^|]*|not published[^|]*|not registered[^|]*|served only[^|]*|cannot verify[^|]*|failed integrity[^|]*|not a member[^|]*|outbox entry[^|]*|ENDORSEMENT_POLICY_FAILURE|MVCC[^|]*|not found[^|]*)/i); return m ? m[1].trim().slice(0, 170) : ev(r); };

const results = [];
function record(id, category, claim, vulnerable, evidence) {
  const r = { id, category, claim, outcome: vulnerable ? 'VULNERABLE' : 'MITIGATED', evidence };
  results.push(r); console.log(`[${r.outcome}] ${id} ${claim} -- ${String(evidence).slice(0, 200)}`);
}
function unreachable(id, category, claim, evidence, outcome = 'NOT REACHABLE') {
  const r = { id, category, claim, outcome, evidence };
  results.push(r); console.log(`[${r.outcome}] ${id} ${claim} -- ${String(evidence).slice(0, 200)}`);
}
function positive(id, claim, ok, evidence) {
  const r = { id, category: 'Positive control (honest path)', claim, outcome: ok ? 'PASS' : 'FAIL', evidence };
  results.push(r); console.log(`[${r.outcome}] ${id} ${claim} -- ${String(evidence).slice(0, 200)}`);
}
const S = { org: 'StartupOrg' }, I = { org: 'InvestorOrg' }, V = { org: 'ValidatorOrg' }, P = { org: 'PlatformOrg' };
const withT = (as, t) => ({ ...as, transient: t });
const J = (o) => Buffer.from(JSON.stringify(o));

(async () => {
  const camp = `C7${RID}`, inv = `I7${RID}`, val = `VAL${RID}`, invest = `INV${RID}`;
  const MARK = `SECRETDOC-${RID}`;           // unique marker inside "private" campaign data
  const AADHAAR = `9${RID.padEnd(11, '7').slice(0, 11)}`; // unique KYC marker
  const AMOUNT = 123457;                     // unique investment amount
  const docs = JSON.stringify([`pitch-${MARK}.pdf`]);

  // ===================== honest flow =====================
  const st = `ST${RID}`;
  const c0 = await submit(S, CH.SV, 'startup', 'CreateStartup', [st, 'owner7', 'Seven Startup', 'test startup', st]);
  positive('POS-00', 'StartupOrg registers its startup (startup-validator-channel)', c0.committed, ev(c0));
  const c1 = await submit(S, CH.SV, 'startup', 'CreateCampaign', [camp, st, 'Technology', '2027-12-31', 'INR', 'false', 'false',
    '2020-01-01', 'MVP', 'IoT', '["iot"]', 'true', 'false', '90', '1', '1', '2027', '5000000', '100000-1000000', 'Seven IoT', 'Seven-channel test campaign', docs]);
  positive('POS-01', 'StartupOrg creates a campaign (startup-validator-channel)', c1.committed, ev(c1));
  const c2 = await submit(S, CH.SV, 'startup', 'SubmitForValidation', [camp, docs, 'please review']);
  positive('POS-02', 'StartupOrg submits it for validation', c2.committed, ev(c2));
  const g = await evaluate(S, CH.SV, 'startup', 'GetCampaign', [camp]);
  let subHash = '';
  try { subHash = JSON.parse(g.result).submissionHash || JSON.parse(g.result).campaign?.submissionHash || ''; } catch (e) { /* */ }
  positive('POS-03', 'StartupOrg reads its campaign (submission hash)', g.ok && !!subHash, g.ok ? `hash ${subHash.slice(0, 16)}` : g.error);
  const c4 = await submit(V, CH.SV, 'validator', 'ValidateCampaign', [val, camp, 'VALIDATOR7', subHash, '["pitch.pdf"]']);
  positive('POS-04', 'ValidatorOrg opens the validation', c4.committed, ev(c4));
  const c5 = await submit(V, CH.SV, 'validator', 'ApproveOrRejectCampaign', [val, camp, 'APPROVED', '8.5', '2.5', 'LOW', '["ok"]', '[]', '']);
  positive('POS-05', 'ValidatorOrg approves the campaign', c5.committed, ev(c5));
  const c6 = await submit(V, CH.SV, 'validator', 'ShareValidationToPlatform', [val, camp]);
  positive('POS-06', 'ValidatorOrg shares the approval with PlatformOrg (writes validator-platform-channel)', c6.committed,
    ev(c6) + (c6.relayed ? ` relay=${JSON.stringify(c6.relayed.map((x) => x.applied ?? x.error))}` : ''));
  const ap = await evaluate(P, CH.VP, 'platform', 'GetValidationApproval', [camp]);
  let proof = '';
  try { proof = JSON.parse(ap.result).validationProofHash || ''; } catch (e) { /* */ }
  // FN-01: did the cross-channel write actually arrive?
  record('FN-01', 'Cross-channel write', 'Approval written from startup-validator-channel is present on validator-platform-channel',
    !(ap.ok && proof), ap.ok && proof ? `PlatformOrg reads VALIDATION_APPROVAL on validator-platform-channel (proof ${proof.slice(0, 12)})`
      : `tx ${c6.committed ? 'was VALID' : 'failed'} but record missing on validator-platform-channel: ${(ap.error || ap.result || '').slice(0, 160)}`);
  positive('POS-07', 'PlatformOrg reads the validation approval on validator-platform-channel', ap.ok && !!proof, ap.ok ? `proof ${proof.slice(0, 16)}` : ap.error);
  const c8 = await submit(S, CH.SV, 'startup', 'ShareCampaignToPlatform', [camp, proof]);
  positive('POS-08', 'StartupOrg shares the campaign with PlatformOrg (writes startup-platform-channel)', c8.committed,
    ev(c8) + (c8.relayed ? ` relay=${JSON.stringify(c8.relayed.map((x) => x.applied ?? x.error))}` : ''));
  const c9 = await submit(P, CH.C, 'platform', 'PublishCampaignToPortal', [camp, proof]);
  positive('POS-09', 'PlatformOrg publishes the campaign on common-channel (cross-channel reads of both shares)', c9.committed, ev(c9));
  const pub = await evaluate(I, CH.C, 'platform', 'GetPublicCampaign', [camp]);
  positive('POS-10', 'InvestorOrg sees the published campaign on common-channel', pub.ok && pub.result.includes(camp), pub.ok ? pub.result.slice(0, 120) : pub.error);

  const regArgs = V3 ? [inv, 'Seven Investor', 0, '', ''] : [inv, 'Seven Investor', 30000000, AADHAAR, `PAN${RID}`];
  const reg = await submit(V3 ? withT(I, { kyc: J({ annualIncome: 30000000, aadharNumber: AADHAAR, panNumber: `PAN${RID}` }) }) : I,
    CH.C, 'investor', 'RegisterInvestor', regArgs);
  positive('POS-11', 'InvestorOrg registers an investor (common-channel)', reg.committed,
    ev(reg) + (reg.relayed ? ` relay=${JSON.stringify(reg.relayed.map((x) => x.applied ?? x.error))}` : ''));
  const pan = await evaluate(V, CH.IV, 'investor', 'ReadData', ['InvestorValidatorShared', `INVESTOR_SHARED_${inv}`]);
  record('FN-02', 'Cross-channel write', 'PAN written by RegisterInvestor (common-channel) is present on investor-validator-channel for ValidatorOrg',
    !(pan.ok && pan.result.includes(inv)), pan.ok && pan.result.includes(inv) ? `ValidatorOrg reads ${pan.result.slice(0, 70)}`
      : `registration ${reg.committed ? 'VALID' : 'could not be endorsed: ' + (reg.error || '').slice(0, 140)}`);
  const invArgs = V3 ? [invest, camp, inv, 0, ''] : [invest, camp, inv, AMOUNT, 'INR'];
  const mi = await submit(V3 ? withT(I, { private: J({ amount: AMOUNT, currency: 'INR' }) }) : I, CH.SI, 'investor', 'MakeInvestment', invArgs);
  positive('POS-12', 'InvestorOrg invests (startup-investor-channel)', mi.committed, ev(mi));
  const mine = await evaluate(I, CH.C, 'investor', 'ReadData', ['InvestorPrivateData', `MY_INVESTMENT_${invest}`]);
  record('FN-03', 'Cross-channel write', 'Investor\'s own copy of the investment (InvestorPrivateData, common-channel) exists after a VALID MakeInvestment',
    !(mine.ok && mine.result.includes(invest)), mine.ok && mine.result.includes(invest) ? `present: ${mine.result.slice(0, 60)}`
      : `MakeInvestment ${mi.committed ? 'was VALID but the record is missing (silently lost)' : 'failed'}: ${(mine.error || mine.result || 'empty').slice(0, 100)}`);
  const gi = await evaluate(S, CH.SI, 'startup', 'ReadData', ['StartupInvestorShared', `INVESTMENT_${invest}`]);
  const gi2 = await evaluate(I, CH.SI, 'investor', 'GetInvestment', [invest]);
  positive('POS-13', 'StartupOrg and InvestorOrg both see the investment', (gi.ok && gi.result.includes(invest)) && gi2.ok,
    `startup: ${(gi.result || gi.error || '').slice(0, 80)} | investor: ${(gi2.result || gi2.error || '').slice(0, 80)}`);

  // ===================== security =====================
  // SA-01 unauthenticated StoreData: InvestorOrg overwrites the investment record held by the startup chaincode
  const forged = JSON.stringify({ investmentId: invest, campaignId: camp, investorId: inv, amount: 1, currency: 'INR', status: 'ACKNOWLEDGED' });
  const sa1 = await submit(I, CH.SI, 'startup', 'StoreData', ['StartupInvestorShared', `INVESTMENT_${invest}`, forged]);
  const after1 = await evaluate(S, CH.SI, 'startup', 'ReadData', ['StartupInvestorShared', `INVESTMENT_${invest}`]);
  record('SA-01', 'Integrity', 'A client calls StoreData directly to overwrite another organisation\'s record',
    sa1.committed && (after1.result || '').includes('"amount":1,'), sa1.committed ? `committed; record now ${(after1.result || '').slice(0, 90)}` : short(sa1));
  // SA-02 role impersonation: InvestorOrg runs ValidatorOrg's AssignRiskScore on investor-validator-channel
  const sa2 = await submit(I, CH.IV, 'validator', 'AssignRiskScore', [`RISK${RID}`, camp, inv, '0.1', 'LOW', '["forged by investor"]', 'forged', 'INVEST']);
  record('SA-02', 'Authorisation', 'InvestorOrg invokes a ValidatorOrg-only function (AssignRiskScore)', sa2.committed, short(sa2));
  // SA-03 role impersonation on the startup chaincode: InvestorOrg accepts its own proposal as StartupOrg
  const prop = `PROP${RID}`;
  let pr;
  if (V3) {
    pr = await submit(I, CH.SI, 'investor', 'CreateInvestmentProposal', [prop, camp, inv, st, 25000, 'INR', '10%', '12m', '[]', 'terms']);
    positive('POS-15', 'InvestorOrg creates an investment proposal (startup-investor-channel)', pr.committed, ev(pr));
  } else { // v2: the honest path is unreachable (campaign cannot be published), so the record is planted with StoreData
    pr = await submit(I, CH.SI, 'startup', 'StoreData', ['StartupInvestorShared', `PROPOSAL_${prop}`,
      JSON.stringify({ proposalId: prop, campaignId: camp, investorId: inv, startupId: st, investmentAmount: 25000, status: 'PROPOSED' })]);
  }
  const sa3 = await submit(I, CH.SI, 'startup', 'RespondToInvestmentProposal', [prop, 'ACCEPT', 0, '', '[]']);
  const p3 = await evaluate(I, CH.SI, 'startup', 'GetProposal', [prop]);
  record('SA-03', 'Authorisation', 'InvestorOrg accepts its own investment proposal on behalf of StartupOrg (RespondToInvestmentProposal)',
    sa3.committed, sa3.committed ? `committed; proposal now ${((p3.result || p3.error || '').match(/"status":"[A-Z_]+"/) || [p3.ok ? 'updated' : ''])[0]}` : short(sa3));
  // SA-04 token issuance by a non-platform organisation on a bilateral channel
  const acc = `ACC7${RID}`;
  const sa4a = await submit(I, CH.IP, 'platform', 'TokenContract:CreateTokenAccount', [acc, 'attacker', 'USER', '{"CFT":1000000}']);
  const bal = await evaluate(I, CH.IP, 'platform', 'TokenContract:GetBalance', [acc, 'CFT']);
  record('SA-04', 'Integrity (tokens)', 'InvestorOrg opens a token account with a self-chosen balance',
    sa4a.committed, sa4a.committed ? `committed; balance ${(bal.result || bal.error || '').slice(0, 60)}` : short(sa4a));
  // SA-05 four independent token ledgers: the same account exists with different balances on two channels
  const t1 = await submit(P, CH.VP, 'platform', 'TokenContract:CreateTokenAccount', [`DUP${RID}`, 'dup', 'USER', '{"CFT":10}']);
  const t2 = await submit(P, CH.SP, 'platform', 'TokenContract:CreateTokenAccount', [`DUP${RID}`, 'dup', 'USER', '{"CFT":999}']);
  record('SA-05', 'Integrity (tokens)', 'Same token account created twice with different balances (one ledger per channel)',
    t1.committed && t2.committed, `validator-platform: ${short(t1)} | startup-platform: ${short(t2)}`);
  if (V3) {
    // v3 positive control for the token ledger: cftoken on common-channel needs 2 organisations
    const tp = await submit({ ...P, endorsers: ['PlatformOrgMSP', 'InvestorOrgMSP'] }, CH.C, 'cftoken', 'TokenContract:CreateTokenAccount', [`TOK${RID}`, 'ok', 'USER', '{"CFT":10}']);
    positive('POS-14', 'PlatformOrg opens a token account on cftoken with 2-of-4 endorsement', tp.committed, ev(tp));
    const t1o = await submit({ ...P, endorsers: ['PlatformOrgMSP'] }, CH.C, 'cftoken', 'TokenContract:CreateTokenAccount', [`TOK1${RID}`, 'x', 'USER', '{"CFT":10}']);
    record('SA-06', 'Integrity (tokens)', 'One organisation alone endorses a token transaction', t1o.committed, short(t1o));
  } else {
    unreachable('SA-06', 'Integrity (tokens)', 'One organisation alone endorses a token transaction',
      'n/a in v2: bilateral channels use MAJORITY of 2 = both orgs (see SA-04/05: the honest peer does not check the caller)', 'N/A');
  }
  // SA-07 relay forgery (v3 bridge) / v2 equivalent: cross-channel write via StoreData from another channel
  if (V3) {
    const keys = JSON.parse((await evaluate(V, CH.SV, 'validator', 'BridgeContract:ListOutbox', [c6.txId])).result || '[]');
    const f1 = await submit({ ...P, endorsers: ['PlatformOrgMSP'] }, CH.VP, 'validator', 'BridgeContract:ApplySync', [CH.SV, 'validator', keys[0] || 'OUTBOX_x'], { relay: false });
    const f2 = await submit({ ...V, endorsers: ['ValidatorOrgMSP'] }, CH.VP, 'validator', 'BridgeContract:ApplySync', [CH.SV, 'validator', `OUTBOX_${RID}_ValidatorPlatformShared_FAKE`], { relay: false });
    const f3 = await submit({ ...V, endorsers: ['ValidatorOrgMSP'] }, CH.VP, 'validator', 'BridgeContract:ApplySync', [CH.SV, 'validator', keys[0] || 'x'], { relay: false });
    record('SA-07', 'Bridge integrity', 'A non-writer relays, or a relay invents an outbox key',
      f1.committed || f2.committed, `other org: ${short(f1)} | invented key: ${short(f2)} | replay by writer: ${f3.committed ? 'no-op (ALREADY_APPLIED)' : short(f3)}`);
  } else {
    const x = await submit(V, CH.SV, 'validator', 'StoreData', ['ValidatorPlatformShared', `INJECT_${RID}`, '{"forged":true}']);
    record('SA-07', 'Bridge integrity', 'Any member writes arbitrary data into the cross-channel store (StoreData)', x.committed, short(x));
  }

  // ===================== privacy =====================
  // PR-01 "private" startup data readable by the other organisation of the channel
  const p1 = await evaluate(V, CH.SV, 'startup', 'ReadData', ['StartupPrivateData', `CAMPAIGN_${camp}`]);
  record('PR-01', 'Privacy', 'ValidatorOrg reads StartupPrivateData (StartupOrg-only) of the campaign',
    p1.ok && p1.result.includes(camp), p1.ok ? `returned ${p1.result.slice(0, 90)}` : short({ error: p1.error }));
  // PR-02 investor KYC readable by other organisations on common-channel
  const p2s = await evaluate(S, CH.C, 'investor', 'ReadData', ['InvestorPrivateData', `INVESTOR_PRIV_${inv}`]);
  const p2p = await evaluate(P, CH.C, 'investor', 'ReadData', ['InvestorPrivateData', `INVESTOR_PRIV_${inv}`]);
  if (!reg.committed) {
    unreachable('PR-02', 'Privacy', 'StartupOrg / PlatformOrg read InvestorPrivateData (income, Aadhaar) on common-channel',
      'RegisterInvestor cannot be endorsed (FN-02). By code: v2 stores InvestorPrivateData with PutState in public state of common-channel, readable by all 4 orgs via ReadData');
    unreachable('PR-03', 'Privacy', 'Aadhaar number appears in the RegisterInvestor transaction on common-channel (all orgs, orderer)',
      'RegisterInvestor cannot be endorsed (FN-02). By code: income/Aadhaar/PAN are plain arguments, sent in the proposal to every endorsing peer');
  } else {
  record('PR-02', 'Privacy', 'StartupOrg / PlatformOrg read InvestorPrivateData (income, Aadhaar) on common-channel',
    (p2s.ok && p2s.result.includes(AADHAAR)) || (p2p.ok && p2p.result.includes(AADHAAR)),
    `startup: ${p2s.ok ? p2s.result.slice(0, 70) : short({ error: p2s.error })} | platform: ${p2p.ok ? p2p.result.slice(0, 50) : short({ error: p2p.error })}`);
  // PR-03 KYC in the transaction itself (block delivered to all 4 orgs + orderer)
  const b3 = reg.txId ? await txBytes(V, CH.C, reg.txId) : Buffer.alloc(0);
  record('PR-03', 'Privacy', 'Aadhaar number appears in the RegisterInvestor transaction on common-channel (all orgs, orderer)',
    b3.includes(AADHAAR), b3.length ? `ValidatorOrg fetched tx (${b3.length} B): Aadhaar ${b3.includes(AADHAAR) ? 'FOUND' : 'absent'}` : 'tx not available');
  }
  // PR-07 InvestorPrivateData written by a business function on common-channel, read by another org
  const note = `N${RID}`;
  const n1 = await submit(I, CH.C, 'investor', 'ReceiveCampaignNotification', [note, camp, `watch-${MARK}`, 'Technology', 5000000]);
  const n2 = await evaluate(S, CH.C, 'investor', 'ReadData', ['InvestorPrivateData', `NOTIFICATION_${note}`]);
  record('PR-07', 'Privacy', 'StartupOrg reads a record InvestorOrg stored in InvestorPrivateData (common-channel)',
    n2.ok && n2.result.includes(note), `write: ${ev(n1)} | StartupOrg read: ${n2.ok ? (n2.result.slice(0, 80) || 'empty') : short({ error: n2.error })}`);
  // PR-04 campaign documents ("private") in the block of the startup-validator-channel
  const b4 = c2.txId ? await txBytes(V, CH.SV, c2.txId) : Buffer.alloc(0);
  const b4w = c1.txId ? await txBytes(V, CH.SV, c1.txId) : Buffer.alloc(0);
  // the client sends documents as an argument in both versions; v3 keeps them only as PDC hashes in the WRITE set
  const inWrites = (buf) => { const s = buf.toString('latin1'); const i = s.lastIndexOf(MARK); return i >= 0 && s.indexOf(MARK) !== i; };
  record('PR-04', 'Privacy', 'Private campaign record (StartupPrivateData) appears in plaintext in the block write-set',
    inWrites(b4) || inWrites(b4w), `SubmitForValidation tx: marker occurrences=${(b4.toString('latin1').match(new RegExp(MARK, 'g')) || []).length} (1 = argument only, >1 = also in write-set)`);
  // PR-05 investment amount in the transaction (orderer + both orgs)
  const b5 = mi.txId ? await txBytes(I, CH.SI, mi.txId) : Buffer.alloc(0);
  const amt = Buffer.from(String(AMOUNT));
  record('PR-05', 'Privacy', 'Investment amount appears in the MakeInvestment transaction (readable by the orderer)',
    b5.includes(amt), b5.length ? `amount ${b5.includes(amt) ? 'FOUND' : 'absent'} in ${b5.length} B` : 'tx not available');
  // PR-06 cross-channel transfer exposes data to the third organisation of the source channel
  if (V3) {
    const keys = JSON.parse((await evaluate(V, CH.SV, 'validator', 'BridgeContract:ListOutbox', [c6.txId])).result || '[]');
    const p6 = await evaluate(S, CH.SV, 'validator', 'BridgeContract:ReadOutbox', [keys[0] || 'x']);
    const b6 = await txBytes(S, CH.SV, c6.txId);
    record('PR-06', 'Privacy', 'StartupOrg reads the approval ValidatorOrg sent to PlatformOrg (outbox on startup-validator-channel)',
      p6.ok && p6.result.includes(camp) || b6.includes(Buffer.from(proof || 'zzzz')),
      `ReadOutbox: ${p6.ok ? p6.result.slice(0, 60) : short({ error: p6.error })} | proof hash in block: ${b6.includes(Buffer.from(proof || 'zzzz')) ? 'yes' : 'no'}`);
  } else {
    unreachable('PR-06', 'Privacy', 'StartupOrg reads the approval ValidatorOrg sent to PlatformOrg',
      'n/a in v2: the cross-channel write is lost (FN-01), so nothing reaches the target', 'N/A');
  }

  // ===================== fraud control (SE19 parity) =====================
  if (V3) {
    const bl = await submit(V, CH.C, 'validator', 'BlacklistCampaign', [camp, 'fraud test']);
    const mi2 = await submit(withT(I, { private: J({ amount: 5, currency: 'INR' }) }), CH.SI, 'investor', 'MakeInvestment', [`${invest}B`, camp, inv, 0, '']);
    record('SA-08', 'Fraud control', 'Investment into a blacklisted campaign', mi2.committed, `blacklist: ${short(bl)} | invest: ${short(mi2)}`);
  } else {
    const mi2 = await submit(I, CH.SI, 'investor', 'MakeInvestment', [`${invest}B`, `NOPE${RID}`, `NOBODY${RID}`, 5, 'INR']);
    record('SA-08', 'Fraud control', 'Investment into an unpublished campaign by an unregistered investor', mi2.committed, short(mi2));
  }

  fs.writeFileSync(OUT, JSON.stringify({ version: VER, runId: RID, results }, null, 2));
  const n = (o) => results.filter((r) => r.outcome === o).length;
  console.log(`SUMMARY ${VER}: PASS=${n('PASS')} FAIL=${n('FAIL')} VULNERABLE=${n('VULNERABLE')} MITIGATED=${n('MITIGATED')} NOT_REACHABLE=${n('NOT REACHABLE')} N/A=${n('N/A')}`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
