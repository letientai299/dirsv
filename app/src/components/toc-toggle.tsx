import { useCallback, useLayoutEffect, useState } from "preact/hooks"
import { toggleToc } from "../lib/shortcuts"
import { useKeys } from "../lib/use-keys"

const STORAGE_KEY = "dirsv-toc-visible"

function readVisible(): boolean {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (stored === "true" || stored === "false") return stored === "true"
  } catch {
    // Storage may be unavailable.
  }
  return window.innerWidth > 1024
}

export function TocToggle() {
  const [visible, setVisible] = useState(readVisible)

  useLayoutEffect(() => {
    document.documentElement.dataset["tocVisible"] = String(visible)
    try {
      localStorage.setItem(STORAGE_KEY, String(visible))
    } catch {
      // Storage may be unavailable.
    }
  }, [visible])

  const toggle = useCallback(() => {
    if (document.activeElement?.closest(".toc")) {
      document.querySelector<HTMLElement>(".file-content")?.focus({
        preventScroll: true,
      })
    }
    setVisible((current) => !current)
  }, [])

  useKeys((e) => {
    if (!toggleToc.match(e) || e.repeat) return
    e.preventDefault()
    toggle()
  })

  return (
    <button
      type="button"
      class="theme-toggle"
      onClick={toggle}
      aria-label="Toggle table of contents"
      aria-pressed={visible}
      title="Toggle table of contents (Alt+B)"
    >
      <svg
        width="16"
        height="16"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        aria-hidden="true"
      >
        <path d="M1 3h2m2 0h10M1 8h2m2 0h10M1 13h2m2 0h10" />
      </svg>
    </button>
  )
}
