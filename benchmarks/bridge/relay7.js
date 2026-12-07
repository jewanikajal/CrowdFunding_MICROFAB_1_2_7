'use strict';
/*
 * Seven-channel v3 relay (one per organisation).
 *
 * Each organisation forwards ONLY its own outbox entries: it listens for "CrossChannelSync" events
 * of its own chaincode on each of its four channels, lists the entries of that transaction from its
 * implicit collection (BridgeContract:ListOutbox, member-only), and submits BridgeContract:ApplySync
 * on the target channel, endorsed by its own peer. The ApplySync endorser re-reads the entry from
 * the source ledger and checks its hash and target, so the relay supplies only a key: it can delay
 * a transfer but cannot forge or alter one, and a replay is a no-op.
 *
 *   node relay7.js '{"org":"ValidatorOrg"}'
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const grpc = require('@grpc/grpc-js');
const { connect, signers, hash } = require('@hyperledger/fabric-gateway');

const cfg = JSON.parse(process.argv[2] || '{}');
const ORG = cfg.org || 'ValidatorOrg';
const CC = { StartupOrg: 'startup', ValidatorOrg: 'validator', InvestorOrg: 'investor', PlatformOrg: 'platform' }[ORG];
const CHANNELS = {
  StartupOrg: ['startup-investor-channel', 'startup-validator-channel', 'startup-platform-channel', 'common-channel'],
  ValidatorOrg: ['startup-validator-channel', 'investor-validator-channel', 'validator-platform-channel', 'common-channel'],
  InvestorOrg: ['startup-investor-channel', 'investor-validator-channel', 'investor-platform-channel', 'common-channel'],
  PlatformOrg: ['validator-platform-channel', 'investor-platform-channel', 'startup-platform-channel', 'common-channel'],
}[ORG];
const dom = (o) => `${o.toLowerCase()}.example.com`;
const d = dom(ORG), host = `peer0.${d}`, base = `/crypto/peerOrganizations/${d}`, msp = `${base}/users/User1@${d}/msp`;
const gw = connect({
  client: new grpc.Client(`${host}:7051`, grpc.credentials.createSsl(fs.readFileSync(`${base}/peers/${host}/tls/ca.crt`))),
  identity: { mspId: `${ORG}MSP`, credentials: fs.readFileSync(path.join(msp, 'signcerts', fs.readdirSync(`${msp}/signcerts`)[0])) },
  signer: signers.newPrivateKeySigner(crypto.createPrivateKey(fs.readFileSync(path.join(msp, 'keystore', fs.readdirSync(`${msp}/keystore`)[0])))),
  hash: hash.sha256,
});

async function forward(ch, txId) {
  const src = gw.getNetwork(ch).getContract(CC);
  const keys = JSON.parse(Buffer.from(await src.evaluateTransaction('BridgeContract:ListOutbox', txId)).toString() || '[]') || [];
  for (const k of keys) {
    const e = JSON.parse(Buffer.from(await src.evaluateTransaction('BridgeContract:ReadOutbox', k)).toString());
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        const r = await gw.getNetwork(e.targetChannel).getContract(e.targetChaincode).newProposal('BridgeContract:ApplySync',
          { arguments: [ch, CC, k], endorsingOrganizations: [`${ORG}MSP`] }).endorse().then((t) => t.submit());
        const st = await r.getStatus();
        console.log(JSON.stringify({ t: Date.now(), from: ch, to: e.targetChannel, collection: e.collection, key: e.key, valid: st.successful, attempt }));
        break;
      } catch (err) {
        console.error(`apply ${k} attempt ${attempt}: ${err.message}`);
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
  }
}

(async () => {
  for (const ch of CHANNELS) {
    (async () => {
      const events = await gw.getNetwork(ch).getChaincodeEvents(CC);
      console.log(`[relay7 ${ORG}] listening on ${ch}/${CC}`);
      for await (const ev of events) {
        if (ev.eventName === 'CrossChannelSync') forward(ch, ev.transactionId).catch((e) => console.error(e.message));
      }
    })().catch((e) => console.error(`${ch}: ${e.message}`));
  }
})();
