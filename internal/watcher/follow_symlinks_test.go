package watcher

import (
	"os"
	"path/filepath"
	"testing"
)

// setupEscape builds root/ with an escaping symlink link -> outside, where
// outside contains a teams/ subdir. Returns root and outside.
func setupEscape(t *testing.T) (root, outside string) {
	t.Helper()
	root, outside = t.TempDir(), t.TempDir()
	if err := os.Mkdir(filepath.Join(outside, "teams"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "link")); err != nil {
		t.Skip("symlinks not supported:", err)
	}
	return root, outside
}

// TestFollowSymlinksCollectsEscape verifies the follow-mode walk descends into
// a subtree reached through an escaping symlink and keys it by the logical
// (symlinked) path, while reads go through the symlink.
func TestFollowSymlinksCollectsEscape(t *testing.T) {
	root, outside := setupEscape(t)

	w, err := New(root, WithFollowSymlinks)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = w.Close() })

	if _, err := w.statRel("link/teams"); err != nil {
		t.Fatalf("follow statRel through escape: %v", err)
	}

	desired := make(map[string]struct{})
	w.collectDirs("link/teams", desired)
	if _, ok := desired["link/teams"]; !ok {
		t.Fatalf("follow walk missing escaping subtree: %v", desired)
	}

	if err := os.WriteFile(
		filepath.Join(outside, "teams", "f.txt"),
		[]byte("hello"),
		0o600,
	); err != nil {
		t.Fatal(err)
	}
	ev := Event{Type: "change", Path: "link/teams/f.txt"}
	w.enrichChangedLines(&ev)
	w.cacheMu.RLock()
	_, cached := w.cache["link/teams/f.txt"]
	w.cacheMu.RUnlock()
	if !cached {
		t.Fatal("follow mode should read file through escaping symlink")
	}
}

// TestDefaultRejectsEscape confirms the sandboxed default refuses to stat,
// walk, or read an escaping symlinked subtree.
func TestDefaultRejectsEscape(t *testing.T) {
	root, _ := setupEscape(t)

	w, err := New(root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = w.Close() })

	if _, err := w.statRel("link/teams"); err == nil {
		t.Fatal("default statRel must reject escaping symlink")
	}

	desired := make(map[string]struct{})
	w.collectDirs("link/teams", desired)
	if len(desired) != 0 {
		t.Fatalf("default walk must not enter escape: %v", desired)
	}

	ev := Event{Type: "change", Path: "link/teams/f.txt"}
	w.enrichChangedLines(&ev)
	w.cacheMu.RLock()
	n := len(w.cache)
	w.cacheMu.RUnlock()
	if n != 0 {
		t.Fatal("default mode must not read through escaping symlink")
	}
}
