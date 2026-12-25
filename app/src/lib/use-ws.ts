import { useEffect, useRef } from "preact/hooks"
import { clearCache, invalidateTree } from "./content-cache"
import { normalizePath } from "./navigate"

export interface WsEvent {
  type:
    | "change"
    | "create"
    | "delete"
    | "rename"
    | "scroll"
    | "cursor"
    | "selection"
    | "clear"
    | "close"
    | "refresh"
  path: string
  changedLines?: number[]
  line?: number
  startLine?: number
  endLine?: number
  total?: number
  topLine?: number
  bottomLine?: number
}

type Listener = (ev: WsEvent) => void

/**
 * Shared singleton WebSocket for the entire tab.
 *
 * Clients send {"watch":["path1","path2"]} to update the server-side
 * filter set whenever hooks subscribe or unsubscribe. The server only
 * forwards events matching at least one prefix, reducing wasted
 * broadcast work and client-side filtering.
 *
 * Client-side prefix matching is kept as a safety net.
 */
let ws: WebSocket | null = null
const listeners = new Map<Listener, string[]>() // listener → watched prefixes
let lastEditorEvent: WsEvent | null = null
let teardownTimer: ReturnType<typeof setTimeout> | undefined
let backoff = 0
let reconnectTimer: ReturnType<typeof setTimeout> | undefined
let connected = false

export function isFileEvent(ev: WsEvent): boolean {
  return ["change", "create", "delete", "rename", "refresh"].includes(ev.type)
}

function isTransientEditorEvent(ev: WsEvent): boolean {
  return ev.type === "cursor" || ev.type === "selection" || ev.type === "scroll"
}

export function matchesPath(prefix: string, path: string): boolean {
  return (
    prefix === "" ||
    path === "" ||
    prefix === path ||
    path.startsWith(`${prefix}/`) ||
    prefix.startsWith(`${path}/`)
  )
}

const BACKOFF_BASE = 1000
const BACKOFF_MAX = 30000
// Server caps watch sets at 50 prefixes and 4096-byte frames.
const MAX_WIRE_PREFIXES = 50
const MAX_WIRE_BYTES = 3800
const encoder = new TextEncoder()

function pruneCovered(prefixes: Iterable<string>): string[] {
  const unique = [...new Set(prefixes)]
  if (unique.includes("")) return [""]
  unique.sort()
  const kept: string[] = []
  for (const p of unique) {
    if (kept.some((k) => p.startsWith(`${k}/`))) continue
    kept.push(p)
  }
  return kept
}

function parentDir(p: string): string {
  const idx = p.lastIndexOf("/")
  return idx === -1 ? "" : p.slice(0, idx)
}

function wireBytes(prefixes: readonly string[]): number {
  return encoder.encode(JSON.stringify({ watch: prefixes })).byteLength
}

/** Collapse prefixes to stay within server watch-count and frame limits. */
export function compactWatchPrefixes(
  prefixes: readonly string[],
  maxCount = MAX_WIRE_PREFIXES,
  maxBytes = MAX_WIRE_BYTES,
): string[] {
  let current = pruneCovered(prefixes)
  while (
    current.length > 0 &&
    !(current.length === 1 && current[0] === "") &&
    (current.length > maxCount || wireBytes(current) > maxBytes)
  ) {
    let maxDepth = -1
    for (const p of current) {
      const depth = p.split("/").length
      if (depth > maxDepth) maxDepth = depth
    }
    current = pruneCovered(
      current.map((p) => (p.split("/").length === maxDepth ? parentDir(p) : p)),
    )
  }
  return current
}

function wsUrl(): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:"
  return `${proto}//${location.host}/api/events`
}

function currentPath(): string {
  return normalizePath(decodeURIComponent(location.pathname), "/").replace(
    /^\/|\/$/g,
    "",
  )
}

function sendWatchList() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return
  const active = currentPath()
  const activeBytes = encoder.encode(JSON.stringify(active)).byteLength + 10
  const maxBytes = Math.max(16, MAX_WIRE_BYTES - activeBytes)
  const prefixes = compactWatchPrefixes(
    [...listeners.values()].flat(),
    MAX_WIRE_PREFIXES,
    maxBytes,
  )
  const payload = JSON.stringify({ watch: prefixes, active })
  if (encoder.encode(payload).byteLength <= 4096) {
    ws.send(payload)
  } else {
    ws.send(JSON.stringify({ watch: prefixes }))
  }
}

function dispatch(batch: WsEvent[]) {
  const reloads = new Map<Listener, WsEvent>()
  batch.filter(isFileEvent).forEach((ev) => {
    invalidateTree(`/${ev.path}`)
  })
  for (const ev of batch) {
    if (isTransientEditorEvent(ev)) lastEditorEvent = ev
    else if (ev.type === "clear") lastEditorEvent = null
    for (const [fn, prefixes] of listeners) {
      if (prefixes.some((prefix) => matchesPath(prefix, ev.path))) {
        if (isFileEvent(ev)) reloads.set(fn, ev)
        else fn(ev)
      }
    }
  }
  for (const [fn, ev] of reloads) fn(ev)
}

function closePath(path: string) {
  if (currentPath() === path) window.close()
}

function connect() {
  if (ws || listeners.size === 0) return

  const socket = new WebSocket(wsUrl())
  let rafId = 0
  let pending: WsEvent[] = []

  socket.onopen = () => {
    backoff = 0
    sendWatchList()
    if (connected) {
      clearCache()
      dispatch([{ type: "refresh", path: "" }])
    }
    connected = true
  }

  socket.onmessage = (msg) => {
    let ev: WsEvent
    try {
      ev = JSON.parse(msg.data)
    } catch {
      return
    }
    // Background tabs pause rAF; handle close immediately.
    if (ev.type === "close") {
      closePath(ev.path)
      return
    }
    pending.push(ev)
    if (!rafId) {
      rafId = requestAnimationFrame(() => {
        rafId = 0
        const batch = pending
        pending = []
        dispatch(batch)
      })
    }
  }

  socket.onclose = () => {
    cancelAnimationFrame(rafId)
    if (ws !== socket) return
    ws = null
    if (listeners.size === 0) return
    backoff = Math.min(backoff === 0 ? BACKOFF_BASE : backoff * 2, BACKOFF_MAX)
    reconnectTimer = setTimeout(connect, backoff)
  }

  socket.onerror = () => {
    // onclose fires after onerror — reconnect logic lives there.
  }

  ws = socket
}

function teardownIfEmpty() {
  if (listeners.size > 0) return
  clearTimeout(reconnectTimer)
  ws?.close()
  ws = null
  backoff = 0
  lastEditorEvent = null
}

function subscribe(prefixes: readonly string[], fn: Listener) {
  const normalized = [
    ...new Set(
      prefixes.map((p) => normalizePath(p, "/").replace(/^\/|\/$/g, "")),
    ),
  ]
  if (normalized.length === 0) return
  listeners.set(fn, normalized)
  connect()
  sendWatchList()
  // Replay latest editor event for lazy-mounted views (e.g., MarkdownView).
  const replay = lastEditorEvent
  if (
    replay &&
    replay.path === currentPath() &&
    normalized.some((prefix) => matchesPath(prefix, replay.path))
  ) {
    fn(replay)
  }
}

function unsubscribe(fn: Listener) {
  listeners.delete(fn)
  sendWatchList()
  // Defer teardown so rapid mount/unmount cycles don't churn connections.
  clearTimeout(teardownTimer)
  teardownTimer = setTimeout(teardownIfEmpty, 1000)
}

/** Subscribe to WebSocket events for multiple watch paths. */
export function useWSMany(
  watchPaths: readonly string[],
  onEvent: (ev: WsEvent) => void,
) {
  const onEventRef = useRef(onEvent)
  useEffect(() => {
    onEventRef.current = onEvent
  })

  const key = watchPaths.length === 0 ? "" : `\x01${watchPaths.join("\0")}`
  // biome-ignore lint/correctness/useExhaustiveDependencies: key tracks watchPaths values
  useEffect(() => {
    if (watchPaths.length === 0) return
    const fn: Listener = (ev) => onEventRef.current(ev)
    subscribe(watchPaths, fn)
    return () => unsubscribe(fn)
  }, [key])
}

/** Subscribe to WebSocket events for a single watch path. */
export function useWS(watchPath: string, onEvent: (ev: WsEvent) => void) {
  useWSMany([watchPath], onEvent)
}
