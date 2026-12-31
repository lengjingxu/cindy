// Standalone companion relay. Only opaque, bounded exchanges are supported.
// Caddy terminates HTTPS. No data directory, remote targets, or message queue.
package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"
)

var (
	hex32 = regexp.MustCompile("^[0-9a-f]{32}$")
	hex64 = regexp.MustCompile("^[0-9a-f]{64}$")
	uuid  = regexp.MustCompile("^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
	frame = regexp.MustCompile("^[A-Za-z0-9+/]+={0,2}$")
)

type message struct {
	Room     string `json:"room,omitempty"`
	Verifier string `json:"verifier,omitempty"`
	ID       string `json:"id,omitempty"`
	Box      string `json:"box,omitempty"`
	Status   int    `json:"status,omitempty"`
	Op       string `json:"op,omitempty"`
}

type exchange struct {
	id        string
	answered  bool
	result    chan message
	delivered chan struct{}
	done      chan struct{}
}

type link struct {
	owner, verifier string
	events          chan message
	ctx             context.Context
	stop            context.CancelFunc
	pending         *exchange
}

type relay struct {
	mu     sync.Mutex
	owners map[string]bool
	rooms  map[string]*link
}

func digest(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}
func (s *relay) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == "GET" && r.URL.Path == "/healthz" {
		w.WriteHeader(204)
		return
	}
	if r.Method != "POST" || r.URL.RawQuery != "" || r.Header.Get("Origin") != "" || r.Header.Get("Content-Type") != "application/json" {
		w.WriteHeader(400)
		return
	}
	auth, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || !hex64.MatchString(auth) {
		w.WriteHeader(403)
		return
	}
	who := digest(auth)
	if r.URL.Path != "/v2/send" && !s.owners[who] {
		w.WriteHeader(403)
		return
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 34000))
	dec.DisallowUnknownFields()
	var m message
	if dec.Decode(&m) != nil || dec.Decode(&struct{}{}) != io.EOF || !hex32.MatchString(m.Room) {
		w.WriteHeader(400)
		return
	}
	if r.URL.Path == "/v2/listen" {
		if !hex64.MatchString(m.Verifier) {
			w.WriteHeader(400)
			return
		}
		s.listen(w, r, who, m)
		return
	}
	if !uuid.MatchString(m.ID) {
		w.WriteHeader(400)
		return
	}
	switch r.URL.Path {
	case "/v2/send":
		if !valid(m.Box) {
			w.WriteHeader(400)
			return
		}
		s.send(w, r, who, m)
	case "/v2/reply":
		switch m.Status {
		case 200:
			if !valid(m.Box) {
				w.WriteHeader(400)
				return
			}
		case 400, 403, 409, 423, 504:
			m.Box = ""
		default:
			w.WriteHeader(400)
			return
		}
		s.reply(w, r, who, m)
	default:
		w.WriteHeader(404)
	}
}
func valid(b string) bool {
	return len(b) >= 40 && len(b) <= 32768 && len(b)%4 == 0 && frame.MatchString(b)
}

func (s *relay) listen(w http.ResponseWriter, r *http.Request, who string, m message) {
	ctx, stop := context.WithCancel(r.Context())
	defer stop()
	l := &link{owner: who, verifier: m.Verifier, events: make(chan message, 4), ctx: ctx, stop: stop}
	s.mu.Lock()
	if old := s.rooms[m.Room]; old != nil {
		if old.owner != who || old.verifier != m.Verifier {
			s.mu.Unlock()
			w.WriteHeader(409)
			return
		}
		old.stop()
	} else if len(s.rooms) >= 128 {
		s.mu.Unlock()
		w.WriteHeader(503)
		return
	}
	s.rooms[m.Room] = l
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.rooms[m.Room] == l {
			delete(s.rooms, m.Room)
		}
	}()
	w.Header().Set("Content-Type", "application/x-ndjson")
	ctrl := http.NewResponseController(w)
	enc := json.NewEncoder(w)
	tick := time.NewTicker(12 * time.Second)
	defer tick.Stop()
	out := message{Op: "ready"}
	for {
		if ctrl.SetWriteDeadline(time.Now().Add(8*time.Second)) != nil || enc.Encode(out) != nil || ctrl.Flush() != nil {
			return
		}
		if ctrl.SetWriteDeadline(time.Time{}) != nil {
			return
		}
		select {
		case <-ctx.Done():
			return
		case out = <-l.events:
		case <-tick.C:
			out = message{Op: "ping"}
		}
	}
}

func (s *relay) send(w http.ResponseWriter, r *http.Request, who string, m message) {
	s.mu.Lock()
	l := s.rooms[m.Room]
	if l == nil || l.verifier != who {
		s.mu.Unlock()
		w.WriteHeader(503)
		return
	}
	if l.pending != nil {
		s.mu.Unlock()
		w.WriteHeader(409)
		return
	}
	x := &exchange{id: m.ID, result: make(chan message, 1), delivered: make(chan struct{}), done: make(chan struct{})}
	l.pending = x
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		l.pending = nil
		close(x.done)
		select {
		case <-x.delivered:
		default:
			select {
			case l.events <- message{Op: "cancel", ID: m.ID}:
			default:
				l.stop()
			}
		}
	}()
	select {
	case l.events <- message{Op: "request", ID: m.ID, Box: m.Box}:
	default:
		l.stop()
		w.WriteHeader(503)
		return
	}
	timer := time.NewTimer(182 * time.Second)
	defer timer.Stop()
	select {
	case <-r.Context().Done():
		return
	case <-l.ctx.Done():
		w.WriteHeader(503)
	case <-timer.C:
		w.WriteHeader(504)
	case result := <-x.result:
		if l.ctx.Err() != nil || r.Context().Err() != nil {
			w.WriteHeader(503)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(result.Status)
		if json.NewEncoder(w).Encode(message{Box: result.Box}) == nil && http.NewResponseController(w).Flush() == nil {
			close(x.delivered)
		}
	}
}
func (s *relay) reply(w http.ResponseWriter, r *http.Request, who string, m message) {
	s.mu.Lock()
	l := s.rooms[m.Room]
	if l == nil || l.owner != who || l.pending == nil || l.pending.id != m.ID || l.pending.answered {
		s.mu.Unlock()
		w.WriteHeader(409)
		return
	}
	x := l.pending
	x.answered = true
	s.mu.Unlock()
	select {
	case x.result <- m:
	default:
		w.WriteHeader(409)
		return
	}
	select {
	case <-x.done:
		select {
		case <-x.delivered:
			w.WriteHeader(204)
		default:
			w.WriteHeader(409)
		}
	case <-r.Context().Done():
	case <-l.ctx.Done():
		w.WriteHeader(409)
	}
}

func main() {
	owners := map[string]bool{}
	for _, id := range strings.Fields(os.Getenv("XIAOBAN_OWNERS")) {
		if !hex64.MatchString(id) {
			log.Fatal("invalid authorization fingerprint")
		}
		owners[id] = true
	}
	if len(owners) == 0 {
		log.Fatal("no authorized gateway")
	}
	server := http.Server{Addr: "127.0.0.1:18843", Handler: &relay{owners: owners, rooms: map[string]*link{}}, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 190 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 4096}
	if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}
