package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestExchange(t *testing.T) {
	owner := strings.Repeat("a", 64)
	device := strings.Repeat("b", 64)
	room := strings.Repeat("c", 32)
	id := "1358ec38-3748-4d97-bc94-8ab411d83d9b"
	box := strings.Repeat("a", 68)
	s := httptest.NewServer(&relay{owners: map[string]bool{digest(owner): true}, rooms: make(map[string]*link)})
	defer s.Close()
	post := func(ctx context.Context, path, token string, m message) *http.Response {
		b, _ := json.Marshal(m)
		req, _ := http.NewRequestWithContext(ctx, "POST", s.URL+"/v2/"+path, strings.NewReader(string(b)))
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", "application/json")
		resp, err := s.Client().Do(req)
		if err != nil && ctx.Err() == nil {
			t.Error(err)
		}
		return resp
	}
	expect := func(r *http.Response, status int) {
		t.Helper()
		if r == nil {
			t.Fatal("missing response")
		}
		defer r.Body.Close()
		if r.StatusCode != status {
			t.Fatalf("got %d want %d", r.StatusCode, status)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	hello := message{Room: room, Verifier: digest(device)}
	req := message{Room: room, ID: id, Box: box}
	expect(post(ctx, "listen", device, hello), 403)
	expect(post(ctx, "send", device, req), 503)
	stream := post(ctx, "listen", owner, hello)
	defer stream.Body.Close()
	d := json.NewDecoder(stream.Body)
	read := func(op string) {
		t.Helper()
		var a message
		if d.Decode(&a) != nil || a.Op != op || (op == "request" && (a.Box != box || a.ID != id)) {
			t.Fatalf("expected %s", op)
		}
	}
	read("ready")
	expect(post(ctx, "send", owner, req), 503)
	expect(post(ctx, "send", device, message{Room: room, ID: id, Box: "plaintext"}), 400)
	ch := make(chan *http.Response, 1)
	go func() { ch <- post(ctx, "send", device, req) }()
	read("request")
	expect(post(ctx, "send", device, req), 409)
	req2 := req
	req2.Status = 200
	expect(post(ctx, "reply", device, req2), 403)
	expect(post(ctx, "reply", owner, req2), 204)
	resp := <-ch
	b, _ := io.ReadAll(resp.Body)
	expect(resp, 200)
	if !strings.Contains(string(b), box) {
		t.Fatal("missing ciphertext")
	}
	expect(post(ctx, "reply", owner, req2), 409)
	ask, disconnect := context.WithCancel(ctx)
	go func() { ch <- post(ask, "send", device, req) }()
	read("request")
	disconnect()
	read("cancel")
	<-ch
	expect(post(ctx, "reply", owner, req2), 409)
	go func() { ch <- post(ctx, "send", device, req) }()
	read("request")
	stream.Body.Close()
	expect(<-ch, 503)
}
