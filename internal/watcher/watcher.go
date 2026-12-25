// Package watcher provides filesystem watching with WebSocket broadcasting.
//
// Watches are added lazily: when a WebSocket client subscribes, only the
// requested subtree is walked and added to the underlying fsnotify
// watcher. This avoids the startup cost of walking the entire tree
// and keeps the watch count proportional to what clients actually
// browse.
package watcher

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/fsnotify/fsnotify"
	"github.com/letientai299/dirsv/internal/diff"
)

// ANSI color helpers for terminal output.
var (
	colorReset  = "\033[0m"
	colorCyan   = "\033[36m"
	colorYellow = "\033[33m"
	colorGreen  = "\033[32m"
	colorRed    = "\033[31m"
	colorDim    = "\033[2m"
)

func init() {
	// Disable colors when stderr is not a terminal.
	info, err := os.Stderr.Stat()
	if err != nil || info.Mode()&os.ModeCharDevice == 0 {
		colorReset = ""
		colorCyan = ""
		colorYellow = ""
		colorGreen = ""
		colorRed = ""
		colorDim = ""
	}
}

// Event represents a file system change event sent over WebSocket.
type Event struct {
	Type         string `json:"type"`
	Path         string `json:"path"`
	ChangedLines []int  `json:"changedLines,omitempty"`
}

// watchMsg is the JSON message clients send to update their watch set.
type watchMsg struct {
	Watch  []string `json:"watch"`
	Active *string  `json:"active,omitempty"`
}

// wsClient tracks a single WebSocket subscriber and the set of path
// prefixes it cares about. Prefixes are updated dynamically via
// messages on the socket without reconnecting.
type wsClient struct {
	ch        chan []byte // reliable events: fs changes, close, clear
	editorCh  chan []byte // cap-1 latest-wins slot: cursor, selection, scroll
	mu        sync.RWMutex
	prefixes  []string
	hasActive bool
	active    string
}

// Watcher watches a directory tree and broadcasts changes to WebSocket subscribers.
type Watcher struct {
	root           string
	osRoot         *os.Root
	debug          bool
	followSymlinks bool
	originPatterns []string
	fsw            *fsnotify.Watcher
	done           chan struct{}

	mu      sync.RWMutex
	clients map[*wsClient]struct{}

	watchMu       sync.Mutex
	watched       map[string]struct{} // abs paths of dirs added to fsw
	watchRequests chan struct{}
	changes       chan Event
	workers       sync.WaitGroup
	closeOnce     sync.Once

	cacheMu sync.RWMutex
	cache   map[string][]string // rel path → previous lines

	editorMu    sync.RWMutex
	editorState map[string][]byte // rel path → latest transient editor event JSON
}

// Option configures a Watcher.
type Option func(*Watcher)

// Debug enables verbose watcher log output (watches, events, connections).
func Debug(w *Watcher) { w.debug = true }

// WithOriginPatterns sets the allowed WebSocket origin patterns.
// Patterns follow coder/websocket conventions (e.g., "localhost:*").
// When set, connections from other origins are rejected during the
// WebSocket upgrade, preventing cross-site WebSocket hijacking where
// an attacker page opens a WS to dirsv and receives file change events.
func WithOriginPatterns(patterns ...string) Option {
	return func(w *Watcher) { w.originPatterns = patterns }
}

// WithFollowSymlinks makes the watcher descend into and watch directories
// reached through symlinks that escape the root, so files previewed via an
// escaping symlink still get live-reload events. See server.WithFollowSymlinks
// for the security implications — enable only for trusted, local use.
func WithFollowSymlinks(w *Watcher) { w.followSymlinks = true }

func (w *Watcher) logf(format string, args ...any) {
	if w.debug {
		//nolint:gosec // G706: all callers pass server-controlled data
		log.Printf(format, args...)
	}
}

// New creates a Watcher for the given root directory.
func New(root string, opts ...Option) (*Watcher, error) {
	abs, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}

	osRoot, err := os.OpenRoot(abs)
	if err != nil {
		return nil, err
	}

	fsw, err := fsnotify.NewWatcher()
	if err != nil {
		_ = osRoot.Close()
		return nil, err
	}

	w := &Watcher{
		root:          abs,
		osRoot:        osRoot,
		fsw:           fsw,
		done:          make(chan struct{}),
		clients:       make(map[*wsClient]struct{}),
		watched:       make(map[string]struct{}),
		watchRequests: make(chan struct{}, 1),
		changes:       make(chan Event, 256),
		cache:         make(map[string][]string),
		editorState:   make(map[string][]byte),
	}
	for _, opt := range opts {
		opt(w)
	}

	w.workers.Add(3)
	go func() { defer w.workers.Done(); w.loop() }()
	go func() { defer w.workers.Done(); w.watchLoop() }()
	go func() { defer w.workers.Done(); w.changeLoop() }()
	return w, nil
}

// Close stops the watcher and releases resources.
func (w *Watcher) Close() error {
	var err error
	w.closeOnce.Do(func() {
		close(w.done)
		err = w.fsw.Close()
		w.workers.Wait()
		_ = w.osRoot.Close()
	})
	return err
}

// isEditorTempFile reports whether name looks like an editor backup, swap,
// or temporary file that should be ignored (vim ~, .swp, .swx, 4913;
// emacs #autosave#, .#lock; kate .kate-swp; etc.).
func isEditorTempFile(name string) bool {
	base := filepath.Base(name)
	switch {
	case strings.HasSuffix(base, "~"):
		return true
	case strings.HasPrefix(base, ".#"):
		return true
	case strings.HasPrefix(base, "#") && strings.HasSuffix(base, "#"):
		return true
	}
	ext := filepath.Ext(base)
	switch ext {
	case ".swp", ".swx", ".swo", ".tmp", ".bak":
		return true
	}
	// vim writes to a file named "4913" (or higher) to test directory
	// writability before saving.
	if base == "4913" {
		return true
	}
	return false
}

// requestWatches coalesces subscription changes.
func (w *Watcher) requestWatches() {
	select {
	case w.watchRequests <- struct{}{}:
	default:
	}
}

func (w *Watcher) watchLoop() {
	for {
		select {
		case <-w.done:
			return
		case <-w.watchRequests:
			w.reconcileWatches()
		}
	}
}

func (w *Watcher) reconcileWatches() {
	w.mu.RLock()
	prefixes := make([]string, 0)
	for c := range w.clients {
		c.mu.RLock()
		prefixes = append(prefixes, c.prefixes...)
		c.mu.RUnlock()
	}
	w.mu.RUnlock()
	desired := make(map[string]struct{})
	for _, prefix := range prefixes {
		target := prefix
		if target == "" {
			target = "."
		}
		info, err := w.statRel(target)
		for errors.Is(err, fs.ErrNotExist) && target != "." {
			target = path.Dir(target)
			info, err = w.statRel(target)
		}
		if err != nil {
			continue
		}
		if !info.IsDir() {
			target = path.Dir(target)
		}
		w.collectDirs(target, desired)
	}
	// Serialize installation with subscriber updates.
	w.mu.RLock()
	defer w.mu.RUnlock()
	select {
	case <-w.done:
		return
	default:
	}
	// A pending update invalidates this snapshot.
	if len(w.watchRequests) > 0 {
		return
	}
	w.watchMu.Lock()
	defer w.watchMu.Unlock()
	for dir := range w.watched {
		rel, err := filepath.Rel(w.root, dir)
		if err != nil {
			continue
		}
		if _, keep := desired[filepath.ToSlash(rel)]; keep {
			continue
		}
		_ = w.fsw.Remove(dir)
		delete(w.watched, dir)
	}
	for rel := range desired {
		abs := filepath.Join(w.root, filepath.FromSlash(rel))
		if _, exists := w.watched[abs]; exists {
			continue
		}
		if err := w.fsw.Add(abs); err == nil {
			w.watched[abs] = struct{}{}
		}
	}
	w.cacheMu.Lock()
	for name := range w.cache {
		needed := false
		for _, prefix := range prefixes {
			if relatedPath(prefix, name) {
				needed = true
				break
			}
		}
		if !needed {
			delete(w.cache, name)
		}
	}
	w.cacheMu.Unlock()
}

// statRel stats a slash path relative to root, following symlinks that escape
// the root only when followSymlinks is set (otherwise the os.Root sandbox
// rejects them).
func (w *Watcher) statRel(rel string) (os.FileInfo, error) {
	if w.followSymlinks {
		return os.Stat(filepath.Join(w.root, filepath.FromSlash(rel)))
	}
	return w.osRoot.Stat(rel)
}

// openRel opens a slash path relative to root (see statRel for symlink policy).
func (w *Watcher) openRel(rel string) (*os.File, error) {
	if w.followSymlinks {
		return os.Open(filepath.Join(w.root, filepath.FromSlash(rel)))
	}
	return w.osRoot.Open(filepath.FromSlash(rel))
}

// collectDirs records every watchable directory in the subtree at target (a
// slash path relative to root) into desired, keyed by slash path relative to
// root. In follow mode it descends through directory symlinks; otherwise it
// stays inside the os.Root sandbox.
func (w *Watcher) collectDirs(target string, desired map[string]struct{}) {
	if w.followSymlinks {
		abs := filepath.Join(w.root, filepath.FromSlash(target))
		w.collectDirsFollow(abs, desired, make(map[string]struct{}))
		return
	}
	_ = fs.WalkDir(
		w.osRoot.FS(),
		target,
		func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return fs.SkipDir
			}
			select {
			case <-w.done:
				return fs.SkipAll
			default:
			}
			if len(w.watchRequests) > 0 {
				return fs.SkipAll
			}
			if !d.IsDir() {
				return nil
			}
			if p != target && shouldSkipDir(d.Name()) {
				return fs.SkipDir
			}
			if _, exists := desired[p]; exists {
				return fs.SkipDir
			}
			desired[p] = struct{}{}
			return nil
		},
	)
}

// collectDirsFollow is the symlink-following variant of collectDirs. absDir is
// an absolute path that may traverse escaping symlinks; visited holds resolved
// real paths to break symlink cycles.
func (w *Watcher) collectDirsFollow(
	absDir string,
	desired, visited map[string]struct{},
) {
	select {
	case <-w.done:
		return
	default:
	}
	if len(w.watchRequests) > 0 {
		return
	}
	rel, err := filepath.Rel(w.root, absDir)
	if err != nil {
		return
	}
	relSlash := filepath.ToSlash(rel)
	if _, exists := desired[relSlash]; exists {
		return
	}
	resolved, err := filepath.EvalSymlinks(absDir)
	if err != nil {
		return
	}
	// Record this logical directory for watching first, then use the resolved
	// real path to break symlink cycles without re-walking shared subtrees. A
	// distinct logical path aliasing an already-visited real dir still gets
	// watched; only re-descent into it is skipped.
	desired[relSlash] = struct{}{}
	if _, seen := visited[resolved]; seen {
		return
	}
	visited[resolved] = struct{}{}

	entries, err := os.ReadDir(absDir)
	if err != nil {
		return
	}
	for _, e := range entries {
		name := e.Name()
		if shouldSkipDir(name) {
			continue
		}
		child := filepath.Join(absDir, name)
		info, statErr := os.Stat(child) // follows symlinks
		if statErr != nil || !info.IsDir() {
			continue
		}
		w.collectDirsFollow(child, desired, visited)
	}
}

func (w *Watcher) changeLoop() {
	for {
		select {
		case <-w.done:
			return
		case ev := <-w.changes:
			w.processChange(ev)
		}
	}
}

// removeWatched cleans up tracking state for a physically deleted directory.
// No log — the delete event itself is already logged by broadcast.
func (w *Watcher) removeWatched(absPath string) {
	w.watchMu.Lock()
	defer w.watchMu.Unlock()
	delete(w.watched, absPath)
}

const (
	coalesceDuration = 100 * time.Millisecond
	maxClients       = 128
	maxWatchPrefixes = 50
)

func (w *Watcher) loop() {
	pending := make(map[string]Event)
	var timer *time.Timer
	var timerC <-chan time.Time

	for {
		select {
		case ev, ok := <-w.fsw.Events:
			if !ok {
				return
			}
			fsEvent := w.toEvent(ev)
			if fsEvent == nil {
				continue
			}
			pending[fsEvent.Path] = *fsEvent
			if len(pending) >= 256 {
				w.broadcast(pending)
				clear(pending)
			}
			if timer == nil {
				timer = time.NewTimer(coalesceDuration)
				timerC = timer.C
			}

		case <-timerC:
			w.broadcast(pending)
			clear(pending)
			timer = nil
			timerC = nil

		case err, ok := <-w.fsw.Errors:
			if !ok {
				return
			}
			log.Printf("watcher error: %v", err)
		}
	}
}

// toEvent converts an fsnotify event to a broadcast Event. It also watches
// newly created directories. Returns nil for ignored operations.
func (w *Watcher) toEvent(ev fsnotify.Event) *Event {
	if isEditorTempFile(ev.Name) {
		return nil
	}

	rel, err := filepath.Rel(w.root, ev.Name)
	if err != nil {
		return nil
	}
	rel = filepath.ToSlash(rel)

	var eventType string
	switch {
	case ev.Op.Has(fsnotify.Create):
		eventType = "create"
		w.requestWatches()
	case ev.Op.Has(fsnotify.Write):
		eventType = "change"
	case ev.Op.Has(fsnotify.Remove):
		eventType = "delete"
		w.removeWatched(ev.Name)
		w.requestWatches()
	case ev.Op.Has(fsnotify.Rename):
		eventType = "rename"
		w.removeWatched(ev.Name)
		w.requestWatches()
	default:
		return nil
	}

	return &Event{Type: eventType, Path: rel}
}

// clientAddr returns a safe-to-log representation of the remote address.
func clientAddr(remoteAddr string) string {
	host, port, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		return "unknown"
	}
	return net.JoinHostPort(host, port)
}

// shortUA extracts a short "Browser/Version" from a User-Agent string.
func shortUA(ua string) string {
	// Order matters — check specific browsers before generic engines.
	// substr is the token prefix to find; name is the display label.
	for _, p := range []struct{ substr, name string }{
		{"Arc/", "Arc"},
		{"OPR/", "Opera"},
		{"Edg/", "Edge"},
		{"Vivaldi/", "Vivaldi"},
		{"Brave/", "Brave"},
		{"Chrome/", "Chrome"},
		{"Firefox/", "Firefox"},
		{"Version/", "Safari"}, // Safari uses "Version/X" for its version
	} {
		if i := strings.Index(ua, p.substr); i >= 0 {
			return p.name + "/" + uaVersion(ua[i+len(p.substr):])
		}
	}
	if ua == "" {
		return "unknown"
	}
	if i := strings.IndexByte(ua, '/'); i > 0 {
		return ua[:i]
	}
	return ua
}

// uaVersion extracts the major.minor version from the start of s,
// stopping at the first space or end of string.
func uaVersion(s string) string {
	end := strings.IndexByte(s, ' ')
	if end < 0 {
		end = len(s)
	}
	ver := s[:end]
	// Keep only major version (e.g., "136" from "136.0.7103.114").
	if dot := strings.IndexByte(ver, '.'); dot > 0 {
		ver = ver[:dot]
	}
	return ver
}

func (w *Watcher) logConnect(addr, watchPath, ua string) {
	browser := shortUA(ua)
	//nolint:gosec // G706: addr is from net.SplitHostPort(RemoteAddr)
	w.logf("%s%-10s%s %s %s%s watching %s%s",
		colorCyan, "connect", colorReset,
		addr, colorDim, browser, watchPath, colorReset)
}

func (w *Watcher) logDisconnect(addr, watchPath string) {
	//nolint:gosec // G706: addr is from net.SplitHostPort(RemoteAddr)
	w.logf("%s%-10s%s %s %swatching %s%s",
		colorCyan, "disconnect", colorReset,
		addr, colorDim, watchPath, colorReset)
}

// eventColor returns the ANSI color for a given event type.
func eventColor(typ string) string {
	switch typ {
	case "create":
		return colorGreen
	case "change":
		return colorYellow
	case "delete", "rename":
		return colorRed
	default:
		return colorReset
	}
}

// matchesClient reports whether any of the client's prefixes match the event path.
func matchesClient(c *wsClient, evPath string) bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if len(c.prefixes) == 0 {
		return true // no filter — match everything
	}
	for _, prefix := range c.prefixes {
		if relatedPath(prefix, evPath) {
			return true
		}
	}
	return false
}

// maxDiffSize is the largest file (1 MB) we'll read for diffing.
const maxDiffSize = 1 << 20

// broadcast queues diffs without blocking filesystem events.
func (w *Watcher) broadcast(pending map[string]Event) {
	for _, ev := range pending {
		if ev.Type == "change" {
			select {
			case w.changes <- ev:
			default:
				w.fanOut(ev)
			}
			continue
		}
		// Non-change events: clean cache on remove/rename.
		if ev.Type == "delete" || ev.Type == "rename" {
			w.cacheMu.Lock()
			delete(w.cache, ev.Path)
			w.cacheMu.Unlock()
		}
		w.fanOut(ev)
	}
}

// processChange reads the changed file, computes a line diff against the
// cached content, updates the cache, and fans out the enriched event.
func (w *Watcher) processChange(ev Event) {
	w.enrichChangedLines(&ev)
	w.fanOut(ev)
}

// enrichChangedLines attempts to read the file and compute line-level diff.
// On any failure (stat, read, binary, too large) it returns silently —
// the event is sent without changedLines.
func (w *Watcher) enrichChangedLines(ev *Event) {
	f, err := w.openRel(ev.Path)
	if err != nil {
		return
	}
	defer func() { _ = f.Close() }()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxDiffSize {
		return
	}
	data, err := io.ReadAll(io.LimitReader(f, maxDiffSize+1))
	if err != nil || len(data) > maxDiffSize || diff.IsBinary(data) {
		return
	}

	if strings.Count(string(data), "\n") > 10000 {
		return
	}
	newLines := strings.Split(string(data), "\n")

	w.cacheMu.Lock()
	oldLines, hadCache := w.cache[ev.Path]
	if !hadCache && len(w.cache) >= 16 {
		for key := range w.cache {
			delete(w.cache, key)
			break
		}
	}
	w.cache[ev.Path] = newLines
	w.cacheMu.Unlock()

	if hadCache {
		ev.ChangedLines = diff.ChangedLines(oldLines, newLines)
	}
}

// sendToClients dispatches pre-marshaled JSON to all clients whose
// prefix filter matches evPath. Returns the number of clients notified.
func (w *Watcher) sendToClients(data []byte, evPath string) int {
	w.mu.RLock()
	defer w.mu.RUnlock()
	var notified int
	for c := range w.clients {
		if matchesClient(c, evPath) {
			select {
			case c.ch <- data:
				notified++
			default:
			}
		}
	}
	return notified
}

// fanOut marshals an event and sends it to all matching clients.
func (w *Watcher) fanOut(ev Event) {
	data, err := json.Marshal(ev)
	if err != nil {
		return
	}
	notified := w.sendToClients(data, ev.Path)
	clr := eventColor(ev.Type)
	w.logf("%s%-10s%s %s %s→ %d client(s)%s",
		clr, ev.Type, colorReset,
		ev.Path,
		colorDim, notified, colorReset)
}

// matchesEditorClient reports whether a client should receive an editor event
// for evPath. Clients that declare an active path only receive exact matches;
// legacy clients without active fall back to prefix matching.
func matchesEditorClient(c *wsClient, evPath string) bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.hasActive {
		return c.active == evPath
	}
	if len(c.prefixes) == 0 {
		return true
	}
	for _, prefix := range c.prefixes {
		if relatedPath(prefix, evPath) {
			return true
		}
	}
	return false
}

func isTransientEditorEvent(evType string) bool {
	return evType == "cursor" || evType == "selection" || evType == "scroll"
}

// sendTransient delivers a latest-wins transient frame without blocking or
// consuming reliable channel capacity.
func (c *wsClient) sendTransient(data []byte) bool {
	select {
	case c.editorCh <- data:
		return true
	default:
		select {
		case <-c.editorCh:
		default:
		}
		select {
		case c.editorCh <- data:
			return true
		default:
			return false
		}
	}
}

const maxEditorStateEntries = 256

// BroadcastEditor forwards a pre-marshaled editor event to matching
// WebSocket clients. Transient events (cursor, selection, scroll) are cached
// per path for replay on subscribe and delivered over the latest-wins channel;
// control events (clear, close) use the reliable channel.
func (w *Watcher) BroadcastEditor(evType string, data []byte, evPath string) {
	transient := isTransientEditorEvent(evType)
	if transient {
		w.editorMu.Lock()
		_, exists := w.editorState[evPath]
		if !exists && len(w.editorState) >= maxEditorStateEntries {
			for k := range w.editorState {
				delete(w.editorState, k)
				break
			}
		}
		w.editorState[evPath] = data
		w.editorMu.Unlock()
	} else if evType == "clear" {
		w.editorMu.Lock()
		delete(w.editorState, evPath)
		w.editorMu.Unlock()
	}

	w.mu.RLock()
	var notified int
	for c := range w.clients {
		if !matchesEditorClient(c, evPath) {
			continue
		}
		if transient {
			if c.sendTransient(data) {
				notified++
			}
			continue
		}
		if evType == "clear" {
			// Drop any queued transient frame so clear is not followed by stale highlight.
			select {
			case <-c.editorCh:
			default:
			}
		}
		select {
		case c.ch <- data:
			notified++
		default:
		}
	}
	w.mu.RUnlock()

	w.logf("%s%-10s%s %s %s→ %d client(s)%s",
		colorCyan, "editor", colorReset, evPath,
		colorDim, notified, colorReset)
}

var errTooManyClients = errors.New("too many clients")

// subscribe registers a new client with no initial prefixes.
// Returns errTooManyClients if the client count has reached maxClients.
// The capacity check and insertion are atomic under the same write lock
// to prevent TOCTOU races where concurrent upgrades bypass the limit.
func (w *Watcher) subscribe() (*wsClient, error) {
	w.mu.Lock()
	if len(w.clients) >= maxClients {
		w.mu.Unlock()
		return nil, errTooManyClients
	}
	c := &wsClient{
		ch:       make(chan []byte, 64),
		editorCh: make(chan []byte, 1),
	}
	w.clients[c] = struct{}{}
	w.mu.Unlock()
	return c, nil
}

func (w *Watcher) unsubscribe(c *wsClient) {
	w.mu.Lock()
	delete(w.clients, c)
	w.requestWatches()
	w.mu.Unlock()
}

func relatedPath(a, b string) bool {
	return a == "" || b == "" || a == b ||
		strings.HasPrefix(a, b+"/") || strings.HasPrefix(b, a+"/")
}

// CleanWatchPath normalizes the watch query parameter to match the format
// of event paths (relative, slash-separated, no leading slash or dots).
func CleanWatchPath(raw string) string {
	cleaned := path.Clean("/" + raw)
	cleaned = strings.TrimPrefix(cleaned, "/")
	if cleaned == "." {
		return ""
	}
	return cleaned
}

// ServeHTTP handles WebSocket connections at /api/events.
// Clients send {"watch":["path1","path2"]} to update their watch set.
func (w *Watcher) ServeHTTP(rw http.ResponseWriter, r *http.Request) {
	var wsOpts *websocket.AcceptOptions
	if len(w.originPatterns) > 0 {
		wsOpts = &websocket.AcceptOptions{OriginPatterns: w.originPatterns}
	}
	conn, err := websocket.Accept(rw, r, wsOpts)
	if err != nil {
		return
	}
	defer func() { _ = conn.CloseNow() }()

	// Watch messages are small JSON ({"watch":["path",...]}). Set an
	// explicit read limit instead of relying on the library default
	// (32 KiB) which could change across upgrades.
	conn.SetReadLimit(4096)

	c, subErr := w.subscribe()
	if subErr != nil {
		_ = conn.Close(websocket.StatusTryAgainLater, subErr.Error())
		return
	}
	defer w.unsubscribe(c)

	clientID := clientAddr(r.RemoteAddr)
	w.logConnect(clientID, "/", r.UserAgent())
	defer w.logDisconnect(clientID, "/")

	// readCtx is cancelled when the read goroutine exits (client
	// disconnect or read error), which signals the write loop to stop.
	readCtx, readCancel := context.WithCancel(r.Context())
	defer readCancel()

	go w.readLoop(readCtx, readCancel, conn, c, clientID)

	for {
		// Prioritize reliable events (fs changes, close, clear) over transient cursor frames.
		select {
		case data := <-c.ch:
			if err := conn.Write(readCtx, websocket.MessageText, data); err != nil {
				return
			}
			continue
		default:
		}

		select {
		case <-readCtx.Done():
			return
		case <-w.done:
			_ = conn.Close(websocket.StatusGoingAway, "server shutting down")
			return
		case data := <-c.ch:
			if err := conn.Write(readCtx, websocket.MessageText, data); err != nil {
				return
			}
		case data := <-c.editorCh:
			if err := conn.Write(readCtx, websocket.MessageText, data); err != nil {
				return
			}
		}
	}
}

// readLoop reads watch messages from the client and updates the client's
// prefix set. Cancels ctx on read error or close.
func (w *Watcher) readLoop(
	ctx context.Context,
	cancel context.CancelFunc,
	conn *websocket.Conn,
	c *wsClient,
	clientID string,
) {
	defer cancel()
	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		var msg watchMsg
		if err := json.Unmarshal(data, &msg); err != nil {
			continue
		}
		cleaned := make([]string, 0, len(msg.Watch))
		for _, raw := range msg.Watch {
			cleaned = append(cleaned, CleanWatchPath(raw))
		}
		// Bound each client's watch set.
		if len(cleaned) > maxWatchPrefixes {
			cleaned = cleaned[:maxWatchPrefixes]
		}

		var hasActive bool
		var active string
		if msg.Active != nil {
			hasActive = true
			active = CleanWatchPath(*msg.Active)
		}

		w.mu.Lock()
		c.mu.Lock()
		activeChanged := hasActive && (!c.hasActive || c.active != active)
		c.prefixes = cleaned
		c.hasActive = hasActive
		c.active = active
		c.mu.Unlock()
		w.requestWatches()
		w.mu.Unlock()

		// Replay cached editor state once when active path changes.
		if activeChanged {
			select {
			case <-c.editorCh:
			default:
			}
			if active != "" {
				w.editorMu.RLock()
				cached := w.editorState[active]
				w.editorMu.RUnlock()
				if cached != nil {
					select {
					case c.editorCh <- cached:
					default:
					}
				}
			}
		}

		w.logf("%s%-10s%s %s %swatching %v%s",
			colorCyan, "watch-set", colorReset,
			clientID, colorDim, cleaned, colorReset)

	}
}
