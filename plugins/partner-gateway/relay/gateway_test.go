package main

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"net/http/httptest"
	"os"
	"os/exec"
	"testing"
)

// Run the real Node channel with a fresh owner, TLS certificate and local port.
func TestGateway(t *testing.T) {
	b := make([]byte, 32)
	rand.Read(b)
	seed := hex.EncodeToString(b)
	cmd := exec.Command("node", "-e", "console.log(require('../node/voice-relay.cjs').identity(process.env.QA_SEED,'devices.example.com').fingerprint)")
	cmd.Env = append(os.Environ(), "QA_SEED="+seed)
	out, err := cmd.Output()
	if err != nil || len(out) != 65 {
		t.Fatal("gateway identity unavailable")
	}
	srv := httptest.NewTLSServer(&relay{rooms: map[string]*link{}, owners: map[string]bool{string(out[:64]): true}})
	defer srv.Close()
	cmd = exec.Command("node", "--test", "gateway.mjs")
	cmd.Env = append(os.Environ(), "QA_SEED="+seed, "QA_URL="+srv.URL, "QA_CERT="+base64.StdEncoding.EncodeToString(srv.Certificate().Raw))
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		t.Fatal(err)
	}
}
