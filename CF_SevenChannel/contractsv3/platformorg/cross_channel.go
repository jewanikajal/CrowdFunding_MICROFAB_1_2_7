package main

// cross_channel.go (seven-channel v3) — identical in all four chaincodes.
//
// Data placement
// --------------
// Every collection has ONE home channel and ONE owner chaincode (namespace). On its home channel it
// is a real Private Data Collection (PDC) of the owner chaincode, whose policy lists exactly the
// organisations named in the collection (see collections/<chaincode>@<channel>.json).
//
//   StartupPrivateData      S        startup-validator-channel   startup
//   ValidatorPrivateData    V        startup-validator-channel   validator
//   StartupValidatorShared  S,V      startup-validator-channel   startup
//   StartupInvestorShared   S,I      startup-investor-channel    startup
//   StartupPlatformShared   S,P      startup-platform-channel    startup
//   InvestorValidatorShared I,V      investor-validator-channel  investor
//   InvestorPlatformShared  I,P      investor-platform-channel   investor
//   ValidatorPlatformShared V,P      validator-platform-channel  validator
//   InvestorPrivateData     I        common-channel              investor
//   PlatformPrivateData     P        common-channel              platform
//   ThreePartyShared        S,I,P    common-channel              platform   (v2: unmapped)
//   AllOrgsShared           S,I,V,P  common-channel              platform
//
// What v2 did and why it was wrong
// --------------------------------
// v2 stored every "private" record with PutState(collection+"_"+key) — i.e. in PUBLIC world state —
// and reached other channels/chaincodes through InvokeChaincode("StoreData"). Fabric discards every
// write made by a chaincode invoked on ANOTHER channel, so those cross-channel writes were silently
// lost, and StoreData itself was an unauthenticated public transaction.
//
// v3 rules
// --------
//  1. Home channel + own namespace  -> PutPrivateData / GetPrivateData (real PDC).
//  2. Home channel + sibling chaincode on the same channel -> InvokeChaincode(owner, "StoreData" /
//     "ReadData"). Same-channel chaincode-to-chaincode writes ARE committed by Fabric. StoreData
//     refuses direct client calls and checks the caller's organisation (bridge.go).
//  3. Other channel, READ  -> read-only InvokeChaincode(owner, "ReadData", home). Works only on an
//     endorsing peer joined to both channels, which is always the caller's own peer because an
//     organisation only reads collections it is a member of.
//  4. Other channel, WRITE -> private outbox. The record is written to the caller organisation's
//     IMPLICIT collection (_implicit_org_<MSP>) on the source channel, so no other organisation and
//     not the orderer can read it, and event "CrossChannelSync" is emitted. The writer's relay then
//     calls BridgeContract:ApplySync on the home channel. ApplySync endorsers fetch the entry
//     themselves from the source ledger (cross-channel read), check its hash and target, and write
//     it to the home PDC exactly once. The relay supplies only the key, so it cannot forge data.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"

	"github.com/hyperledger/fabric-contract-api-go/contractapi"
)

const (
	SyncEventName  = "CrossChannelSync"
	CommonChannel  = "common-channel"
	OutboxPrefix   = "OUTBOX_"
	SyncedPrefix   = "SYNCED_"
	implicitPrefix = "_implicit_org_"
)

// collectionInfo: home channel, owner chaincode and member organisations of each collection.
type collectionInfo struct {
	Channel string
	Owner   string
	Members []string
}

var collections = map[string]collectionInfo{
	StartupPrivateCollection:    {"startup-validator-channel", "startup", []string{StartupMSP}},
	ValidatorPrivateCollection:  {"startup-validator-channel", "validator", []string{ValidatorMSP}},
	StartupValidatorCollection:  {"startup-validator-channel", "startup", []string{StartupMSP, ValidatorMSP}},
	StartupInvestorCollection:   {"startup-investor-channel", "startup", []string{StartupMSP, InvestorMSP}},
	StartupPlatformCollection:   {"startup-platform-channel", "startup", []string{StartupMSP, PlatformMSP}},
	InvestorValidatorCollection: {"investor-validator-channel", "investor", []string{InvestorMSP, ValidatorMSP}},
	InvestorPlatformCollection:  {"investor-platform-channel", "investor", []string{InvestorMSP, PlatformMSP}},
	ValidatorPlatformCollection: {"validator-platform-channel", "validator", []string{ValidatorMSP, PlatformMSP}},
	InvestorPrivateCollection:   {CommonChannel, "investor", []string{InvestorMSP}},
	PlatformPrivateCollection:   {CommonChannel, "platform", []string{PlatformMSP}},
	ThreePartyCollection:        {CommonChannel, "platform", []string{StartupMSP, InvestorMSP, PlatformMSP}},
	AllOrgsCollection:           {CommonChannel, "platform", []string{StartupMSP, InvestorMSP, ValidatorMSP, PlatformMSP}},
}

func lookupCollection(c string) (collectionInfo, error) {
	ci, ok := collections[c]
	if !ok {
		return ci, fmt.Errorf("unknown collection %q", c)
	}
	return ci, nil
}

func (ci collectionInfo) hasMember(msp string) bool {
	for _, m := range ci.Members {
		if m == msp {
			return true
		}
	}
	return false
}

// OutboxEntry is stored in the writer's implicit org collection on the source channel.
type OutboxEntry struct {
	SourceChannel   string `json:"sourceChannel"`
	SourceChaincode string `json:"sourceChaincode"`
	SourceTxID      string `json:"sourceTxId"`
	WriterMSP       string `json:"writerMsp"`
	TargetChannel   string `json:"targetChannel"`
	TargetChaincode string `json:"targetChaincode"`
	Collection      string `json:"collection"`
	Key             string `json:"key"`
	Value           string `json:"value"`
	SHA256          string `json:"sha256"`
}

func outboxKey(txID, collection, key string) string {
	return OutboxPrefix + txID + "_" + collection + "_" + key
}

func implicitCollection(msp string) string { return implicitPrefix + msp }

// CrossChannelPut replaces PutPrivateData (rules 1, 2 and 4 above).
func CrossChannelPut(ctx contractapi.TransactionContextInterface, collection string, key string, value []byte) error {
	stub := ctx.GetStub()
	ci, err := lookupCollection(collection)
	if err != nil {
		return err
	}
	msp, err := callerMSP(ctx)
	if err != nil {
		return err
	}
	if !ci.hasMember(msp) {
		return fmt.Errorf("access denied: %s is not a member of %s", msp, collection)
	}
	if ci.Channel == stub.GetChannelID() {
		if ci.Owner == CurrentChaincodeName {
			return stub.PutPrivateData(collection, key, value)
		}
		resp := stub.InvokeChaincode(ci.Owner, [][]byte{[]byte("StoreData"), []byte(collection), []byte(key), value}, ci.Channel)
		if resp.Status != 200 {
			return fmt.Errorf("write to %s/%s failed: %s", ci.Owner, collection, resp.Message)
		}
		return nil
	}
	// rule 4: private outbox in the writer's implicit collection on THIS channel
	sum := sha256.Sum256(value)
	e := OutboxEntry{SourceChannel: stub.GetChannelID(), SourceChaincode: CurrentChaincodeName, SourceTxID: stub.GetTxID(),
		WriterMSP: msp, TargetChannel: ci.Channel, TargetChaincode: ci.Owner, Collection: collection, Key: key,
		Value: string(value), SHA256: hex.EncodeToString(sum[:])}
	b, err := json.Marshal(e)
	if err != nil {
		return err
	}
	ok := outboxKey(stub.GetTxID(), collection, key)
	if err := stub.PutPrivateData(implicitCollection(msp), ok, b); err != nil {
		return fmt.Errorf("outbox write failed: %v", err)
	}
	// the event carries only the transaction ID; the writer's relay lists the entries with
	// BridgeContract:ListOutbox on its own peer (implicit collection, member-only read)
	return stub.SetEvent(SyncEventName, []byte(stub.GetTxID()))
}

// CrossChannelGet replaces GetPrivateData (rules 1, 2 and 3 above). Returns (nil, nil) when absent.
func CrossChannelGet(ctx contractapi.TransactionContextInterface, collection string, key string) ([]byte, error) {
	stub := ctx.GetStub()
	ci, err := lookupCollection(collection)
	if err != nil {
		return nil, err
	}
	if ci.Channel == stub.GetChannelID() && ci.Owner == CurrentChaincodeName {
		return stub.GetPrivateData(collection, key)
	}
	resp := stub.InvokeChaincode(ci.Owner, [][]byte{[]byte("ReadData"), []byte(collection), []byte(key)}, ci.Channel)
	if resp.Status != 200 {
		return nil, fmt.Errorf("read %s/%s on %s failed (the endorsing peer must be joined to %s): %s",
			ci.Owner, collection, ci.Channel, ci.Channel, resp.Message)
	}
	var s string
	if err := json.Unmarshal(resp.Payload, &s); err == nil {
		if s == "" {
			return nil, nil
		}
		return []byte(s), nil
	}
	if len(resp.Payload) == 0 {
		return nil, nil
	}
	return resp.Payload, nil
}
