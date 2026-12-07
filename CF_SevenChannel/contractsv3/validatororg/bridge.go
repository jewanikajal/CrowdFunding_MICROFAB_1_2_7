package main

// bridge.go (seven-channel v3) — identical in all four chaincodes.
// Replaces v2's StoreData/ReadData backdoor and adds the verified private-outbox relay endpoints.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"

	"github.com/hyperledger/fabric-contract-api-go/contractapi"
)

var siblingChaincodes = map[string]bool{"startup": true, "validator": true, "investor": true, "platform": true}

// storeDataGuarded backs <Org>Contract:StoreData. v2: PutState(collection_key) for ANY caller.
// v3: only reachable from a sibling chaincode on the same channel (never directly by a client),
// only for a collection this chaincode owns on this channel, and only for a member organisation.
func storeDataGuarded(ctx contractapi.TransactionContextInterface, collection, key, value string) error {
	stub := ctx.GetStub()
	top := chaincodeName(stub)
	if top == "" || top == CurrentChaincodeName || !siblingChaincodes[top] {
		return fmt.Errorf("access denied: StoreData can only be reached through a business function of a sibling chaincode on this channel (called via %q)", top)
	}
	ci, err := lookupCollection(collection)
	if err != nil {
		return err
	}
	if ci.Owner != CurrentChaincodeName || ci.Channel != stub.GetChannelID() {
		return fmt.Errorf("access denied: %s is not owned by %s on %s", collection, CurrentChaincodeName, stub.GetChannelID())
	}
	msp, err := callerMSP(ctx)
	if err != nil {
		return err
	}
	if !ci.hasMember(msp) {
		return fmt.Errorf("access denied: %s is not a member of %s", msp, collection)
	}
	return stub.PutPrivateData(collection, key, []byte(value))
}

// readDataGuarded backs <Org>Contract:ReadData (same-channel and cross-channel reads).
func readDataGuarded(ctx contractapi.TransactionContextInterface, collection, key string) (string, error) {
	stub := ctx.GetStub()
	ci, err := lookupCollection(collection)
	if err != nil {
		return "", err
	}
	if ci.Owner != CurrentChaincodeName || ci.Channel != stub.GetChannelID() {
		return "", fmt.Errorf("%s is not owned by %s on %s", collection, CurrentChaincodeName, stub.GetChannelID())
	}
	msp, err := callerMSP(ctx)
	if err != nil {
		return "", err
	}
	if !ci.hasMember(msp) {
		return "", fmt.Errorf("access denied: %s is not a member of %s", msp, collection)
	}
	v, err := stub.GetPrivateData(collection, key)
	if err != nil {
		return "", err
	}
	return string(v), nil
}

// BridgeContract: private-outbox relay endpoints.
type BridgeContract struct {
	contractapi.Contract
}

// ListOutbox returns the outbox keys the CALLER's organisation wrote in one source transaction.
func (b *BridgeContract) ListOutbox(ctx contractapi.TransactionContextInterface, txID string) ([]string, error) {
	msp, err := callerMSP(ctx)
	if err != nil {
		return nil, err
	}
	it, err := ctx.GetStub().GetPrivateDataByRange(implicitCollection(msp), OutboxPrefix+txID+"_", OutboxPrefix+txID+"_~")
	if err != nil {
		return nil, err
	}
	defer it.Close()
	keys := []string{}
	for it.HasNext() {
		kv, err := it.Next()
		if err != nil {
			return nil, err
		}
		keys = append(keys, kv.Key)
	}
	return keys, nil
}

// ReadOutbox returns one outbox entry of the caller's organisation (queried cross-channel by ApplySync).
func (b *BridgeContract) ReadOutbox(ctx contractapi.TransactionContextInterface, key string) (string, error) {
	msp, err := callerMSP(ctx)
	if err != nil {
		return "", err
	}
	v, err := ctx.GetStub().GetPrivateData(implicitCollection(msp), key)
	if err != nil || v == nil {
		return "", fmt.Errorf("outbox entry %s not found for %s", key, msp)
	}
	return string(v), nil
}

// ApplySync applies one outbox entry written on sourceChannel by sourceChaincode to this channel.
// The endorser reads the entry itself from its copy of the source ledger, so the relay cannot inject
// or alter data; a replay is a no-op.
func (b *BridgeContract) ApplySync(ctx contractapi.TransactionContextInterface, sourceChannel, sourceChaincode, key string) (string, error) {
	stub := ctx.GetStub()
	if sourceChannel == stub.GetChannelID() {
		return "", fmt.Errorf("source channel must differ from target channel")
	}
	if !siblingChaincodes[sourceChaincode] {
		return "", fmt.Errorf("unknown source chaincode %q", sourceChaincode)
	}
	resp := stub.InvokeChaincode(sourceChaincode, [][]byte{[]byte("BridgeContract:ReadOutbox"), []byte(key)}, sourceChannel)
	if resp.Status != 200 {
		return "", fmt.Errorf("cannot verify outbox entry on %s/%s: %s", sourceChannel, sourceChaincode, resp.Message)
	}
	var raw string
	if err := json.Unmarshal(resp.Payload, &raw); err != nil {
		raw = string(resp.Payload)
	}
	var e OutboxEntry
	if err := json.Unmarshal([]byte(raw), &e); err != nil {
		return "", fmt.Errorf("bad outbox entry: %v", err)
	}
	sum := sha256.Sum256([]byte(e.Value))
	if hex.EncodeToString(sum[:]) != e.SHA256 || e.TargetChannel != stub.GetChannelID() ||
		e.SourceChannel != sourceChannel || e.SourceChaincode != sourceChaincode ||
		e.TargetChaincode != CurrentChaincodeName || outboxKey(e.SourceTxID, e.Collection, e.Key) != key {
		return "", fmt.Errorf("outbox entry failed integrity/target check")
	}
	ci, err := lookupCollection(e.Collection)
	if err != nil {
		return "", err
	}
	if ci.Channel != stub.GetChannelID() || ci.Owner != CurrentChaincodeName || !ci.hasMember(e.WriterMSP) {
		return "", fmt.Errorf("outbox entry targets a collection the writer may not write here")
	}
	marker := SyncedPrefix + key
	if done, _ := stub.GetPrivateData(e.Collection, marker); done != nil {
		return "ALREADY_APPLIED", nil
	}
	if err := stub.PutPrivateData(e.Collection, e.Key, []byte(e.Value)); err != nil {
		return "", err
	}
	if err := stub.PutPrivateData(e.Collection, marker, []byte(e.SourceTxID)); err != nil {
		return "", err
	}
	return "APPLIED", nil
}
