import type {
  JSX,
  TargetedInputEvent,
  TargetedKeyboardEvent,
  TargetedMouseEvent,
} from "preact"
import { Fragment } from "preact"
import { useCallback, useEffect, useRef, useState } from "preact/hooks"
import { browse } from "../lib/api"
import { FolderIcon } from "../lib/file-icon"
import type { LayoutMode } from "../lib/layout-mode"
import {
  cycleLayoutMode,
  getLayoutMode,
  listenLayoutModeChanges,
} from "../lib/layout-mode"
import { encodePath, navigate, normalizePath } from "../lib/navigate"
import type { ShortcutDef } from "../lib/shortcuts"
import {
  focusPath,
  toggleHelp,
  toggleLayoutMode as toggleLayoutModeDef,
  toggleTheme as toggleThemeDef,
} from "../lib/shortcuts"
import {
  getEffectiveTheme,
  listenThemeChanges,
  toggleTheme,
} from "../lib/theme"
import { useKeys } from "../lib/use-keys"

interface Props {
  path: string
  shortcuts?: ShortcutDef[]
  actions?: JSX.Element
}

// Octicon sun (16px)
function SunIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M8 12a4 4 0 1 1 0-8 4 4 0 0 1 0 8Zm0-1.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Zm5.657-8.157a.75.75 0 0 1 0 1.061L12.36 4.7a.749.749 0 1 1-1.06-1.06l1.296-1.297a.75.75 0 0 1 1.06 0ZM8 0a.75.75 0 0 1 .75.75v1.5a.75.75 0 0 1-1.5 0V.75A.75.75 0 0 1 8 0ZM3.64 3.64a.749.749 0 1 1 1.06 1.06L3.404 5.997a.749.749 0 1 1-1.06-1.06L3.64 3.64ZM0 8a.75.75 0 0 1 .75-.75h1.5a.75.75 0 0 1 0 1.5H.75A.75.75 0 0 1 0 8Zm3.404 2.003a.749.749 0 1 1 1.06 1.06L3.165 12.36a.749.749 0 1 1-1.06-1.06l1.3-1.297ZM8 16a.75.75 0 0 1-.75-.75v-1.5a.75.75 0 0 1 1.5 0v1.5A.75.75 0 0 1 8 16Zm4.7-3.404a.749.749 0 1 1-1.06-1.06l1.297-1.296a.749.749 0 1 1 1.06 1.06l-1.298 1.296ZM16 8a.75.75 0 0 1-.75.75h-1.5a.75.75 0 0 1 0-1.5h1.5A.75.75 0 0 1 16 8Z" />
    </svg>
  )
}

// Octicon moon (16px)
function MoonIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M9.598 1.591a.749.749 0 0 1 .785-.175 7.001 7.001 0 1 1-8.967 8.967.75.75 0 0 1 .961-.96 5.5 5.5 0 0 0 7.046-7.046.75.75 0 0 1 .175-.786Zm1.616 1.945a7 7 0 0 1-7.678 7.678 5.499 5.499 0 1 0 7.678-7.678Z" />
    </svg>
  )
}

function RootSegment() {
  return (
    <>
      <span class="entry-icon entry-icon--folder">
        <FolderIcon />
      </span>
      <span class="breadcrumb-sep">/</span>
    </>
  )
}

function Breadcrumbs({
  path,
  onEditLast,
}: {
  path: string
  onEditLast: () => void
}) {
  const onNavClick = useCallback((e: TargetedMouseEvent<HTMLAnchorElement>) => {
    e.preventDefault()
    const href = e.currentTarget.getAttribute("href")
    if (href) navigate(decodeURIComponent(href))
  }, [])

  const editProps = {
    role: "button" as const,
    tabIndex: 0,
    onClick: onEditLast,
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key === "Enter" || e.key === " ") onEditLast()
    },
  }

  if (path === "/") {
    return (
      <span class="breadcrumb-root" {...editProps}>
        <RootSegment />
      </span>
    )
  }

  const segments = path.replace(/^\//, "").split("/")

  return (
    <>
      <a class="breadcrumb-root breadcrumb-link" href="/" onClick={onNavClick}>
        <RootSegment />
      </a>
      {segments.map((seg, i) => {
        const href = `/${segments.slice(0, i + 1).join("/")}`
        const isLast = i === segments.length - 1
        return (
          <Fragment key={href}>
            {i > 0 && <span class="breadcrumb-sep">/</span>}
            {isLast ? (
              <span class="breadcrumb-last" {...editProps}>
                {seg}
              </span>
            ) : (
              <a
                class="breadcrumb-link"
                href={encodePath(href)}
                onClick={onNavClick}
              >
                {seg}
              </a>
            )}
          </Fragment>
        )
      })}
    </>
  )
}

function PathBar({
  path,
  activateRef,
}: {
  path: string
  activateRef: { current: (() => void) | null }
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(path)
  const [error, setError] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  const activate = useCallback(() => {
    setDraft(path === "/" ? "" : path.replace(/^\//, ""))
    setEditing(true)
  }, [path])

  useEffect(() => {
    activateRef.current = activate
    return () => {
      activateRef.current = null
    }
  }, [activate, activateRef])

  useEffect(() => {
    if (editing && inputRef.current) {
      inputRef.current.focus()
      inputRef.current.select()
    }
  }, [editing])

  const cancel = useCallback(() => {
    setError(false)
    setEditing(false)
  }, [])

  const commit = useCallback(
    async (value: string) => {
      const trimmed = value.trim()
      if (!trimmed) {
        if (path === "/") return cancel()
        navigate("/")
        setEditing(false)
        return
      }
      const normalized = normalizePath(`/${trimmed}`, path)
      if (normalized === path) return cancel()
      try {
        await browse(normalized)
        setEditing(false)
        navigate(normalized)
      } catch {
        setError(false)
        requestAnimationFrame(() => {
          setError(true)
          inputRef.current?.select()
        })
      }
    },
    [path, cancel],
  )

  const onContainerClick = useCallback(
    (e: TargetedMouseEvent<HTMLDivElement>) => {
      if (e.target === e.currentTarget) activate()
    },
    [activate],
  )

  const onInput = useCallback((e: TargetedInputEvent<HTMLInputElement>) => {
    setError(false)
    setDraft((e.target as HTMLInputElement).value)
  }, [])

  const onKeyDown = useCallback(
    (e: TargetedKeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Enter") void commit((e.target as HTMLInputElement).value)
      else if (e.key === "Escape") cancel()
      else if (focusPath.match(e)) {
        e.preventDefault()
        inputRef.current?.select()
      }
    },
    [commit, cancel],
  )

  const onBlur = useCallback(() => cancel(), [cancel])

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: Alt+L shortcut provides keyboard activation
    <div
      class={`toolbar-path${editing ? " toolbar-path--editing" : ""}${error ? " toolbar-path--error" : ""}`}
      onClick={onContainerClick}
    >
      {editing ? (
        <>
          <span class="breadcrumb-root">
            <RootSegment />
          </span>
          <input
            ref={inputRef}
            class="toolbar-path-input"
            type="text"
            value={draft}
            onInput={onInput}
            onKeyDown={onKeyDown}
            onBlur={onBlur}
          />
        </>
      ) : (
        <Breadcrumbs path={path} onEditLast={activate} />
      )}
    </div>
  )
}

// Layout mode icons (16×16)
function ConstrainedIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
    >
      <rect x="3" y="3" width="10" height="2" rx="0.5" />
      <rect x="3" y="7" width="10" height="2" rx="0.5" />
      <rect x="3" y="11" width="7" height="2" rx="0.5" />
    </svg>
  )
}

function FullIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
    >
      <rect x="1" y="3" width="14" height="2" rx="0.5" />
      <rect x="1" y="7" width="14" height="2" rx="0.5" />
      <rect x="1" y="11" width="10" height="2" rx="0.5" />
    </svg>
  )
}

function SmartIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
    >
      <rect x="3" y="2" width="10" height="2" rx="0.5" />
      <rect x="3" y="6" width="10" height="2" rx="0.5" />
      <rect x="1" y="10" width="14" height="4" rx="1" />
    </svg>
  )
}

const LAYOUT_ICONS: Record<LayoutMode, () => JSX.Element> = {
  constrained: ConstrainedIcon,
  full: FullIcon,
  smart: SmartIcon,
}

const LAYOUT_LABELS: Record<LayoutMode, string> = {
  constrained: "Constrained width",
  full: "Full width",
  smart: "Smart (wide tables & diagrams)",
}

export function LayoutModeToggle() {
  const [mode, setMode] = useState<LayoutMode>(() => getLayoutMode())

  useEffect(
    () =>
      listenLayoutModeChanges((m) => {
        setMode(m)
      }),
    [],
  )

  const cycle = useCallback(() => {
    const next = cycleLayoutMode()
    setMode(next)
  }, [])

  useKeys((e) => {
    if (toggleLayoutModeDef.match(e)) {
      e.preventDefault()
      const next = cycleLayoutMode()
      setMode(next)
    }
  })

  const Icon = LAYOUT_ICONS[mode]
  return (
    <button
      type="button"
      class="theme-toggle"
      onClick={cycle}
      aria-label={`Layout: ${LAYOUT_LABELS[mode]}`}
      title={`Layout: ${LAYOUT_LABELS[mode]} (Alt+W to cycle)`}
    >
      <Icon />
    </button>
  )
}

const globalShortcuts: ShortcutDef[] = [focusPath, toggleThemeDef, toggleHelp]

function renderKeys(keys: string) {
  return keys.split(" ").map((k, i) => (
    <Fragment key={k}>
      {i > 0 && " "}
      <kbd>{k}</kbd>
    </Fragment>
  ))
}

function KeybindHelp({ shortcuts }: { shortcuts: ShortcutDef[] }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useKeys((e) => {
    if (toggleHelp.match(e)) {
      e.preventDefault()
      setOpen((v) => !v)
    } else if (e.key === "Escape") {
      setOpen(false)
    }
  })

  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener("mousedown", onClick)
    return () => document.removeEventListener("mousedown", onClick)
  }, [])

  const toggleOpen = useCallback(() => setOpen((v) => !v), [])

  const all = [...shortcuts, ...globalShortcuts]

  return (
    <div class="kb-help" ref={ref}>
      <button
        type="button"
        class="theme-toggle"
        onClick={toggleOpen}
        aria-label="Keyboard shortcuts"
        title="Keyboard shortcuts"
      >
        ?
      </button>
      {open ? (
        <div class="kb-popover">
          <div class="kb-title">Keyboard shortcuts</div>
          <table class="kb-table">
            <tbody>
              {all.map((s) => (
                <tr key={s.keys}>
                  <td>{s.description}</td>
                  <td class="kb-keys">{renderKeys(s.keys)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  )
}

export function Toolbar({ path, shortcuts, actions }: Props) {
  const [isDark, setIsDark] = useState(() => getEffectiveTheme() === "dark")
  const activateRef = useRef<(() => void) | null>(null)

  const toggle = useCallback(() => {
    const next = toggleTheme()
    setIsDark(next === "dark")
  }, [])

  useEffect(() => listenThemeChanges((t) => setIsDark(t === "dark")), [])

  useKeys((e) => {
    if (toggleThemeDef.match(e)) {
      e.preventDefault()
      toggle()
    } else if (focusPath.match(e)) {
      e.preventDefault()
      activateRef.current?.()
    }
  })

  return (
    <div class="toolbar">
      <PathBar path={path} activateRef={activateRef} />
      <div class="toolbar-actions">
        {actions}
        <KeybindHelp shortcuts={shortcuts ?? []} />
        <button
          type="button"
          class="theme-toggle"
          onClick={toggle}
          aria-label="Toggle theme"
          title="Toggle theme"
        >
          {isDark ? <SunIcon /> : <MoonIcon />}
        </button>
      </div>
    </div>
  )
}
