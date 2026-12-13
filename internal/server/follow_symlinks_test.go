package server

import (
	"os"
	"path/filepath"
	"testing"
)

// TestFollowSymlinksServesEscape verifies that an escaping symlink is blocked
// by default but served when WithFollowSymlinks is enabled, while a lexical
// "../" request still cannot escape the root in either mode.
func TestFollowSymlinksServesEscape(t *testing.T) {
	root, outside := t.TempDir(), t.TempDir()
	writeFixture(t, filepath.Join(outside, "secret.txt"), "escaped")

	// A symlinked subdir that points outside the root, like a worktree's
	// .ai -> ../other-repo/.ai.
	if err := os.Symlink(outside, filepath.Join(root, "link")); err != nil {
		t.Skip("symlinks not supported:", err)
	}

	// Default: os.Root sandbox rejects the escaping symlink.
	blocked, err := New(root, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(blocked.Close)
	if got := request(t, blocked, "/api/raw/link/secret.txt"); got.Code != 403 {
		t.Fatalf("default should block escape, got %d", got.Code)
	}

	// Opt-in: the escaping symlink is followed and served.
	allowed, err := New(root, nil, nil, WithFollowSymlinks())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(allowed.Close)
	if got := request(
		t,
		allowed,
		"/api/raw/link/secret.txt",
	); got.Body.String() != "escaped" {
		t.Fatalf("follow mode should serve escape, got %q (code %d)",
			got.Body.String(), got.Code)
	}

	// Even in follow mode, a lexical "../" request cannot escape: the path is
	// cleaned before joining, so it resolves back under root (and 404s).
	if got := request(t, allowed, "/api/raw/../secret.txt"); got.Code == 200 {
		t.Fatalf("follow mode must still reject lexical ../ escape, got 200")
	}
}
