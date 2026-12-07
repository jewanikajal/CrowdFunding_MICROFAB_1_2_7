package main

import (
	"fmt"
	"log"

	"github.com/hyperledger/fabric-contract-api-go/contractapi"
)

func main() {
	// v3: roleGuard runs before every transaction (security.go); the main contract stays the
	// default contract, so unqualified function names used by the v2 scripts keep working.
	main := &StartupContract{}
	main.BeforeTransaction = roleGuard
	bridge := &BridgeContract{}
	bridge.BeforeTransaction = roleGuard
	chaincode, err := contractapi.NewChaincode(main, bridge)
	if err != nil {
		log.Panicf("Error creating startup chaincode: %v", err)
	}

	chaincode.Info.Title = "StartupContract (seven-channel v3)"
	chaincode.Info.Version = "3.0.0"

	if err := chaincode.Start(); err != nil {
		log.Panicf("Error starting startup chaincode: %v", err)
	}
	fmt.Println("startup chaincode started successfully")
}
