import { render } from "preact"
import { act } from "preact/test-utils"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { useModalKeys } from "../lib/use-keys"
import { TocToggle } from "./toc-toggle"

function Modal({ onKey }: { onKey: (event: KeyboardEvent) => void }) {
  useModalKeys(onKey)
  return null
}

let host: HTMLDivElement

beforeEach(() => {
  vi.stubGlobal("innerWidth", 1280)
  const stored = new Map<string, string>()
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    clear: () => stored.clear(),
  })
  localStorage.clear()
  host = document.createElement("div")
  document.body.append(host)
})

afterEach(async () => {
  await act(() => render(null, host))
  host.remove()
  localStorage.clear()
  delete document.documentElement.dataset["tocVisible"]
  vi.unstubAllGlobals()
})

it("shares visibility between the button and Option+B", async () => {
  await act(() => render(<TocToggle />, host))
  const button = host.querySelector("button")
  expect(button?.getAttribute("aria-pressed")).toBe("true")
  await act(() => button?.click())
  expect(document.documentElement.dataset["tocVisible"]).toBe("false")
  await act(() => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "KeyB",
        key: "∫",
        altKey: true,
      }),
    )
  })
  expect(button?.getAttribute("aria-pressed")).toBe("true")
  expect(document.documentElement.dataset["tocVisible"]).toBe("true")
})

it("restores hidden visibility after remounting", async () => {
  await act(() => render(<TocToggle />, host))
  await act(() => host.querySelector("button")?.click())
  await act(() => render(null, host))
  delete document.documentElement.dataset["tocVisible"]
  await act(() => render(<TocToggle />, host))
  expect(host.querySelector("button")?.getAttribute("aria-pressed")).toBe(
    "false",
  )
  expect(document.documentElement.dataset["tocVisible"]).toBe("false")
})

it("ignores typing, modified keys, and key repeats", async () => {
  await act(() => render(<TocToggle />, host))
  const input = document.createElement("input")
  host.append(input)
  await act(() => {
    input.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "KeyB",
        altKey: true,
        bubbles: true,
      }),
    )
    for (const extra of [
      { repeat: true },
      { ctrlKey: true },
      { metaKey: true },
      { shiftKey: true },
    ]) {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyB", altKey: true, ...extra }),
      )
    }
  })
  expect(document.documentElement.dataset["tocVisible"]).toBe("true")
})

it("defaults to hidden on narrow screens", async () => {
  vi.stubGlobal("innerWidth", 900)
  await act(() => render(<TocToggle />, host))
  expect(host.querySelector("button")?.getAttribute("aria-pressed")).toBe(
    "false",
  )
  await act(() => host.querySelector("button")?.click())
  expect(document.documentElement.dataset["tocVisible"]).toBe("true")
})

it("honors saved visibility on narrow screens", async () => {
  vi.stubGlobal("innerWidth", 900)
  localStorage.setItem("dirsv-toc-visible", "true")
  await act(() => render(<TocToggle />, host))
  expect(host.querySelector("button")?.getAttribute("aria-pressed")).toBe(
    "true",
  )
})

it("works when storage is unavailable", async () => {
  vi.spyOn(localStorage, "getItem").mockImplementation(() => {
    throw new Error("Storage blocked")
  })
  vi.spyOn(localStorage, "setItem").mockImplementation(() => {
    throw new Error("Storage blocked")
  })
  await act(() => render(<TocToggle />, host))
  await act(() => host.querySelector("button")?.click())
  expect(document.documentElement.dataset["tocVisible"]).toBe("false")
})

it("moves focus out of the hidden table of contents", async () => {
  await act(() =>
    render(
      <>
        <TocToggle />
        <div class="file-content" tabIndex={-1}>
          <nav class="toc">
            <a href="#heading">Heading</a>
          </nav>
        </div>
      </>,
      host,
    ),
  )
  host.querySelector("a")?.focus()
  await act(() => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", { code: "KeyB", altKey: true }),
    )
  })
  expect(document.activeElement).toBe(host.querySelector(".file-content"))
  expect(document.documentElement.dataset["tocVisible"]).toBe("false")
})

it("ignores the shortcut while a modal is open", async () => {
  const onKey = vi.fn()
  await act(() =>
    render(
      <>
        <TocToggle />
        <Modal onKey={onKey} />
      </>,
      host,
    ),
  )
  await act(() => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", { code: "KeyB", altKey: true }),
    )
  })
  expect(onKey).toHaveBeenCalledOnce()
  expect(document.documentElement.dataset["tocVisible"]).toBe("true")
})
