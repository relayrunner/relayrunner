package main

import (
	"os"

	"relayrunner.dev/connector-arc/internal/connector"
)

func main() {
	os.Exit(connector.Main(os.Args[1:], os.Stdout, os.Stderr))
}
