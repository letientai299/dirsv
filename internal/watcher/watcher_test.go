package watcher

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func await(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.NewTimer(3 * time.Second)
	defer deadline.Stop()
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	for {
		if condition() {
			return
		}
		select {
		case <-deadline.C:
			t.Fatal("watch state did not converge")
		case <-tick.C:
		}
	}
}

func TestWatchLifecycle(t *testing.T) {
	root := t.TempDir()
	for _, dir := range []string{"a", "b"} {
		if err := os.Mkdir(filepath.Join(root, dir), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	w, err := New(root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if closeErr := w.Close(); closeErr != nil {
			t.Error(closeErr)
		}
	})
	c, err := w.subscribe()
	if err != nil {
		t.Fatal(err)
	}
	set := func(prefix string) {
		w.mu.Lock()
		c.mu.Lock()
		c.prefixes = []string{prefix}
		c.mu.Unlock()
		w.requestWatches()
		w.mu.Unlock()
	}
	hasOnly := func(dir string) bool {
		w.watchMu.Lock()
		defer w.watchMu.Unlock()
		_, ok := w.watched[filepath.Join(root, dir)]
		return ok && len(w.watched) == 1
	}
	set("a")
	await(t, func() bool { return hasOnly("a") })
	for range 1000 {
		set("a")
		set("b")
	}
	await(t, func() bool { return hasOnly("b") })
	if err := os.Remove(filepath.Join(root, "b")); err != nil {
		t.Fatal(err)
	}
	await(t, func() bool {
		w.watchMu.Lock()
		defer w.watchMu.Unlock()
		_, ok := w.watched[root]
		return ok
	})
	if err := os.Mkdir(filepath.Join(root, "b"), 0o700); err != nil {
		t.Fatal(err)
	}
	await(t, func() bool { return hasOnly("b") })
	w.unsubscribe(c)
	await(
		t,
		func() bool { w.watchMu.Lock(); defer w.watchMu.Unlock(); return len(w.watched) == 0 },
	)
}

func TestChangeQueue(t *testing.T) {
	root := t.TempDir()
	w, err := New(root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = w.Close() })
	for i := range 1000 {
		text := "old"
		if i == 999 {
			text = "final"
		}
		if writeErr := os.WriteFile(
			filepath.Join(root, "file"),
			[]byte(text),
			0o600,
		); writeErr != nil {
			t.Fatal(writeErr)
		}
		w.broadcast(map[string]Event{"file": {Type: "change", Path: "file"}})
	}
	await(t, func() bool {
		w.cacheMu.RLock()
		defer w.cacheMu.RUnlock()
		lines := w.cache["file"]
		return len(lines) == 1 && lines[0] == "final"
	})
}

func TestDiffContainment(t *testing.T) {
	root, outside := t.TempDir(), t.TempDir()
	secret := filepath.Join(outside, "secret")
	if err := os.WriteFile(secret, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secret, filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	w, err := New(root)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = w.Close() }()
	ev := Event{Type: "change", Path: "link"}
	w.enrichChangedLines(&ev)
	if len(w.cache) != 0 {
		t.Fatal("cached outside-root content")
	}
}

func TestPathMatching(t *testing.T) {
	for _, tc := range []struct {
		prefix, path string
		want         bool
	}{
		{"", "file", true}, {"a", "a/b", true}, {"a/b", "a", true}, {"a.txt", "a.txt.bak", false}, {"a", "ab", false},
	} {
		c := &wsClient{prefixes: []string{tc.prefix}}
		if got := matchesClient(c, tc.path); got != tc.want {
			t.Errorf("%q, %q: %v", tc.prefix, tc.path, got)
		}
	}
}

func TestBroadcastEditorBackpressureAndScoping(t *testing.T) {
	root := t.TempDir()
	w, err := New(root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = w.Close() })

	// Root-level tab watches [""] for sidebar updates, active is "README.md".
	rootTab, err := w.subscribe()
	if err != nil {
		t.Fatal(err)
	}
	rootTab.mu.Lock()
	rootTab.prefixes = []string{""}
	rootTab.hasActive = true
	rootTab.active = "README.md"
	rootTab.mu.Unlock()

	// Nested file tab watches ["src"], active is "src/main.go".
	nestedTab, err := w.subscribe()
	if err != nil {
		t.Fatal(err)
	}
	nestedTab.mu.Lock()
	nestedTab.prefixes = []string{"src"}
	nestedTab.hasActive = true
	nestedTab.active = "src/main.go"
	nestedTab.mu.Unlock()

	// Flood 100 cursor events for src/main.go.
	for i := 1; i <= 100; i++ {
		data, _ := json.Marshal(map[string]any{
			"type": "cursor",
			"path": "src/main.go",
			"line": i,
		})
		w.BroadcastEditor("cursor", data, "src/main.go")
	}

	// Root tab must not receive nested file cursor traffic.
	select {
	case msg := <-rootTab.editorCh:
		t.Fatalf("root tab received nested cursor event: %s", msg)
	default:
	}

	// Nested tab keeps only the latest transient cursor event (line 100).
	select {
	case msg := <-nestedTab.editorCh:
		var ev struct{ Line int }
		if err := json.Unmarshal(msg, &ev); err != nil {
			t.Fatal(err)
		}
		if ev.Line != 100 {
			t.Fatalf("want latest line 100, got %d", ev.Line)
		}
	default:
		t.Fatal("nested tab missing latest cursor event")
	}

	// Control events (close, clear) must still arrive on reliable ch even after cursor flood.
	closeData := []byte(`{"type":"close","path":"src/main.go"}`)
	w.BroadcastEditor("close", closeData, "src/main.go")
	select {
	case msg := <-nestedTab.ch:
		if !bytes.Equal(msg, closeData) {
			t.Fatalf("want close frame, got %s", msg)
		}
	default:
		t.Fatal("close event dropped under cursor flood")
	}

	// Clear must drain any queued transient cursor frame so stale highlights are not sent after clear.
	cursorData := []byte(`{"type":"cursor","path":"src/main.go","line":5}`)
	clearData := []byte(`{"type":"clear","path":"src/main.go"}`)
	w.BroadcastEditor("cursor", cursorData, "src/main.go")
	w.BroadcastEditor("clear", clearData, "src/main.go")
	select {
	case msg := <-nestedTab.editorCh:
		t.Fatalf("stale cursor remained in editorCh after clear: %s", msg)
	default:
	}
	select {
	case msg := <-nestedTab.ch:
		if !bytes.Equal(msg, clearData) {
			t.Fatalf("want clear frame, got %s", msg)
		}
	default:
		t.Fatal("clear event missing from ch")
	}
}

func TestBroadcastEditorReplayOnSubscribe(t *testing.T) {
	root := t.TempDir()
	w, err := New(root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = w.Close() })

	cursor := []byte(`{"type":"cursor","path":"README.md","line":42}`)
	w.BroadcastEditor("cursor", cursor, "README.md")

	ts := httptest.NewServer(w)
	defer ts.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")
	conn, resp, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.CloseNow() }()
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}

	watch := []byte(`{"watch":[""],"active":"README.md"}`)
	writeErr := conn.Write(ctx, websocket.MessageText, watch)
	if writeErr != nil {
		t.Fatal(writeErr)
	}

	_, got, err := conn.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, cursor) {
		t.Fatalf("want replayed cursor %s, got %s", cursor, got)
	}

	// Clearing removes cached state so subsequent subscribes do not replay it.
	clearMsg := []byte(`{"type":"clear","path":"README.md"}`)
	w.BroadcastEditor("clear", clearMsg, "README.md")
	_, gotClear, err := conn.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(gotClear), `"type":"clear"`) {
		t.Fatalf("want clear event, got %s", gotClear)
	}

	w.editorMu.RLock()
	_, stillCached := w.editorState["README.md"]
	w.editorMu.RUnlock()
	if stillCached {
		t.Fatal("editor state was not cleared")
	}
}
