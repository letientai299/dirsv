import { render } from "preact"
import { act } from "preact/test-utils"
import { afterEach, expect, it, vi } from "vitest"
import { clearCache, getCached, prefetch } from "./content-cache"
import {
  compactWatchPrefixes,
  isFileEvent,
  matchesPath,
  useWS,
  useWSMany,
  type WsEvent,
} from "./use-ws"

function Subscriber({
  onEvent: callback,
}: {
  onEvent: (event: WsEvent) => void
}) {
  useWS(".", callback)
  return null
}

class Socket {
  static OPEN = 1
  static instances: Socket[] = []
  readyState = 1
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  send = vi.fn()
  close() {
    this.onclose?.()
  }
  constructor() {
    Socket.instances.push(this)
  }
  emit(event: WsEvent) {
    this.onmessage?.({ data: JSON.stringify(event) })
  }
}

const host = document.createElement("div")
afterEach(async () => {
  await act(() => render(null, host))
  if (vi.isFakeTimers()) await vi.runAllTimersAsync()
  clearCache()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  history.replaceState({}, "", "/")
  Socket.instances = []
})

it("invalidates before batching root events and refreshes on reconnect", async () => {
  vi.useFakeTimers()
  vi.stubGlobal("WebSocket", Socket)
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(
          new Response("old", { headers: { "Content-Type": "text/plain" } }),
        ),
      ),
  )
  const events: WsEvent[] = []
  const onEvent = (event: WsEvent) => {
    if (!isFileEvent(event)) return
    expect(getCached("/b.txt")).toBeUndefined()
    events.push(event)
  }
  await act(async () => {
    render(<Subscriber onEvent={onEvent} />, host)
  })
  const socket = Socket.instances[0]
  if (!socket) throw new Error("Missing socket")
  socket.onopen?.()
  await prefetch("/b.txt")
  socket.emit({ type: "cursor", path: "a.txt", line: 1 })
  socket.emit({ type: "change", path: "b.txt" })
  socket.emit({ type: "change", path: "c.txt" })
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20)
  })
  expect(events).toHaveLength(1)
  await prefetch("/b.txt")
  socket.close()
  await vi.advanceTimersByTimeAsync(1000)
  Socket.instances[1]?.onopen?.()
  expect(events[events.length - 1]?.type).toBe("refresh")
  expect(matchesPath("a.txt", "a.txt.bak")).toBe(false)
  expect(matchesPath("dir/a", "dir")).toBe(true)
})

function MultiSubscriber({
  paths,
  onEvent,
}: {
  paths: string[]
  onEvent: (event: WsEvent) => void
}) {
  useWSMany(paths, onEvent)
  return null
}

it("subscribes to multiple paths, deduplicates batch reloads, and skips empty", async () => {
  vi.useFakeTimers()
  vi.stubGlobal("WebSocket", Socket)
  const events: WsEvent[] = []
  const onEvent = (e: WsEvent) => {
    events.push(e)
  }

  await act(async () => {
    render(<MultiSubscriber paths={[]} onEvent={onEvent} />, host)
  })
  expect(Socket.instances).toHaveLength(0)

  await act(async () => {
    render(
      <MultiSubscriber
        paths={["v2/auth.d2", "v2/authz.d2"]}
        onEvent={onEvent}
      />,
      host,
    )
  })
  const socket = Socket.instances[0]
  if (!socket) throw new Error("Missing socket")
  socket.onopen?.()
  events.length = 0
  expect(socket.send).toHaveBeenCalledWith(
    JSON.stringify({ watch: ["v2/auth.d2", "v2/authz.d2"], active: "" }),
  )

  socket.emit({ type: "change", path: "v2/other.d2" })
  socket.emit({ type: "change", path: "v2/auth.d2" })
  socket.emit({ type: "change", path: "v2/authz.d2" })
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20)
  })
  expect(events).toHaveLength(1)
  expect(events[0]?.path).toBe("v2/authz.d2")
})

it("compacts covered prefixes and collapses deep paths to fit server limits", () => {
  expect(compactWatchPrefixes(["a", "a-b", "a/c", "a/d/e"])).toEqual([
    "a",
    "a-b",
  ])
  expect(compactWatchPrefixes(["v2/auth.d2", ""])).toEqual([""])

  const many = Array.from({ length: 60 }, (_, i) => `v2/sub/f${i}.d2`)
  expect(compactWatchPrefixes(many)).toEqual(["v2/sub"])

  const longPaths = Array.from(
    { length: 40 },
    (_, i) => `dir${i}/${"x".repeat(120)}.d2`,
  )
  const compacted = compactWatchPrefixes(longPaths)
  expect(compacted.length).toBeLessThanOrEqual(50)
  expect(
    new TextEncoder().encode(JSON.stringify({ watch: compacted })).byteLength,
  ).toBeLessThanOrEqual(3800)
})

it("handles close synchronously without waiting for requestAnimationFrame", async () => {
  vi.useFakeTimers()
  vi.stubGlobal("WebSocket", Socket)
  const closeSpy = vi.spyOn(window, "close").mockImplementation(vi.fn())
  const rafSpy = vi.spyOn(window, "requestAnimationFrame")
  const onEvent = vi.fn()
  history.replaceState({}, "", "/README.md")

  await act(async () => {
    render(<Subscriber onEvent={onEvent} />, host)
  })
  const socket = Socket.instances[0]
  if (!socket) throw new Error("Missing socket")
  socket.onopen?.()

  socket.emit({ type: "close", path: "other.md" })
  expect(closeSpy).not.toHaveBeenCalled()
  expect(rafSpy).not.toHaveBeenCalled()

  socket.emit({ type: "close", path: "README.md" })
  expect(closeSpy).toHaveBeenCalledTimes(1)
  expect(rafSpy).not.toHaveBeenCalled()

  history.replaceState({}, "", "/docs/")
  socket.emit({ type: "close", path: "docs" })
  expect(closeSpy).toHaveBeenCalledTimes(2)

  history.replaceState({}, "", "/")
  socket.emit({ type: "close", path: "" })
  expect(closeSpy).toHaveBeenCalledTimes(3)
})

it("replays the latest editor event to lazy-mounted subscribers", async () => {
  vi.useFakeTimers()
  vi.stubGlobal("WebSocket", Socket)
  history.replaceState({}, "", "/README.md")
  const first = vi.fn()
  const late = vi.fn()

  await act(async () => {
    render(<MultiSubscriber paths={["README.md"]} onEvent={first} />, host)
  })
  const socket = Socket.instances[0]
  if (!socket) throw new Error("Missing socket")
  socket.onopen?.()

  socket.emit({ type: "cursor", path: "README.md", line: 20 })
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20)
  })
  expect(first).toHaveBeenCalledWith({
    type: "cursor",
    path: "README.md",
    line: 20,
  })

  await act(async () => {
    render(
      <>
        <MultiSubscriber paths={["README.md"]} onEvent={first} />
        <MultiSubscriber paths={["README.md"]} onEvent={late} />
      </>,
      host,
    )
  })
  expect(late).toHaveBeenCalledWith({
    type: "cursor",
    path: "README.md",
    line: 20,
  })
})
