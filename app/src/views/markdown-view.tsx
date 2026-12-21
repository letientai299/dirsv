import morphdom from "morphdom"
import type { RefObject } from "preact"
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks"
import { FocusOverlay } from "../components/focus-overlay"
import { TableOfContents } from "../components/toc"
import { resetRendered, simpleHash } from "../lib/content-hash"
import { renderD2Blocks } from "../lib/d2-render"
import { renderDbmlBlocks } from "../lib/dbml-render"
import { injectFigureToolbars } from "../lib/figure-toolbar"
import { renderGraphvizBlocks } from "../lib/graphviz-render"
import { markChanged } from "../lib/highlight"
import { renderKatexBlocks } from "../lib/katex-render"
import type { MarkdownResult } from "../lib/markdown"
import {
  renderMarkdown,
  renderMarkdownHighlighted,
  renderMdx,
  renderMdxHighlighted,
} from "../lib/markdown"
import { handleRelativeLinkClick, rewriteMediaSrc } from "../lib/markdown-urls"
import { renderMermaidBlocks } from "../lib/mermaid-render"
import { renderPlantumlBlocks } from "../lib/plantuml-render"
import { preloadDiagramBundles } from "../lib/preload-diagrams"
import type { EditorState } from "../lib/use-editor-sync"
import { useEditorSyncState } from "../lib/use-editor-sync"
import type { FocusItem } from "../lib/use-focus-overlay"
import { useFocusOverlay } from "../lib/use-focus-overlay"
import { isFileEvent, useWSMany } from "../lib/use-ws"
import "github-markdown-css/github-markdown.css"
import "katex/dist/katex.min.css"
import "remark-github-blockquote-alert/alert.css"

const SOURCE_LINE_SEL = "[data-source-line]"

interface Props {
  path: string
  content: string
  changedLinesRef: RefObject<number[] | null>
}

export function MarkdownView({ content, path, changedLinesRef }: Props) {
  const [rendered, setRendered] = useState<{
    path: string
    result: MarkdownResult
  } | null>(null)
  const result = rendered?.result ?? null
  const resultPath = rendered?.path ?? path
  const [error, setError] = useState<string | null>(null)
  const [trackedD2, setTrackedD2] = useState<{ path: string; deps: string[] }>({
    path,
    deps: [],
  })
  const d2GenRef = useRef(0)
  const d2Deps = trackedD2.path === resultPath ? trackedD2.deps : []
  const contentRef = useRef<HTMLElement>(null)
  const prevContentRef = useRef("")
  const prevPathRef = useRef("")
  const scrolledHashRef = useRef("")
  // True when content changed after initial render — triggers highlight on morphdom.
  const liveReloadRef = useRef(false)
  const focus = useFocusOverlay()

  // --- Editor sync (cursor, selection, scroll from nvim) ---
  const overlayRef = useRef<HTMLDivElement>(null)

  // Hook first — refs are available before the syncRef closure reads them.
  const { editorRef, consumeScroll } = useEditorSyncState(
    path,
    contentRef,
    () => syncRef.current(),
  )

  // Imperative highlight + scroll — called from WS events (no re-render)
  // and from the morphdom/Shiki effect (reapply after DOM replace).
  // biome-ignore lint/suspicious/noEmptyBlockStatements: noop placeholder, overwritten immediately below
  const syncRef = useRef(() => {})
  syncRef.current = () => {
    const article = contentRef.current
    const overlay = overlayRef.current
    if (!article || !overlay) return
    positionHighlightOverlay(article, overlay, editorRef.current)
    consumeScroll((line) => findSourceLineElement(article, line))
  }

  // Reapply overlay position after morphdom/Shiki replaces the DOM.
  // biome-ignore lint/correctness/useExhaustiveDependencies: result triggers reapply after DOM replace
  useEffect(() => {
    syncRef.current()
  }, [result])

  useEffect(() => {
    // Skip re-render if both path and content are unchanged (WS may re-fetch same file).
    if (content === prevContentRef.current && path === prevPathRef.current)
      return

    // Live reload = same path, different content, not initial render.
    const isNewPath = path !== prevPathRef.current
    liveReloadRef.current =
      !isNewPath &&
      prevContentRef.current !== "" &&
      content !== prevContentRef.current

    prevContentRef.current = content
    if (isNewPath) scrolledHashRef.current = ""
    prevPathRef.current = path

    preloadDiagramBundles(content)

    // Keep old result visible — no setResult(null) flash.
    setError(null)
    let cancelled = false

    const isMdx = /\.mdx$/i.test(path)
    const renderPlain = isMdx ? renderMdx : renderMarkdown
    const renderHighlighted = isMdx
      ? renderMdxHighlighted
      : renderMarkdownHighlighted

    // First pass: render without syntax highlighting for fast initial paint.
    renderPlain(content)
      .then((r) => {
        if (cancelled) return
        setRendered({ path, result: r })
        if (!r.needsHighlight) return
        return renderHighlighted(content)
          .then((highlighted) => {
            if (!cancelled) setRendered({ path, result: highlighted })
          })
          .catch(() => {
            // Keep plain output when highlighting fails.
          })
      })
      .catch((err: Error) => {
        if (!cancelled) setError(err.message)
      })

    return () => {
      cancelled = true
    }
  }, [content, path])

  // Update page title with the first h1 heading when available.
  useEffect(() => {
    if (!rendered) return
    const h1 = rendered.result.headings.find((h) => h.depth === 1)
    document.title = h1 ? `${h1.text} - ${rendered.path}` : rendered.path
  }, [rendered])

  // Patch the DOM incrementally instead of replacing innerHTML wholesale.
  // morphdom diffs old ↔ new and only touches changed nodes, preserving
  // scroll position, focus, and already-rendered mermaid diagrams.
  // biome-ignore lint/correctness/useExhaustiveDependencies: changedLinesRef is a stable ref read imperatively
  useEffect(() => {
    const el = contentRef.current
    if (!el || !rendered) return

    if (!el.hasChildNodes()) {
      el.innerHTML = rendered.result.html
    } else {
      patchDom(el, rendered.result.html)
      highlightChangedLines(el, liveReloadRef, changedLinesRef)
    }

    rewriteMediaSrc(el, rendered.path)
    void renderKatexBlocks(el)
    void renderMermaidBlocks(el)
    renderPlantumlBlocks(el)
    void renderGraphvizBlocks(el)
    const d2Gen = ++d2GenRef.current
    const isD2Stale = () => d2GenRef.current !== d2Gen
    const docPath = rendered.path
    void renderD2Blocks(el, docPath, isD2Stale).then((deps) => {
      if (!isD2Stale()) setTrackedD2({ path: docPath, deps })
    })
    void renderDbmlBlocks(el)
    injectFigureToolbars(el)

    // Scroll to hash fragment after first render for this path.
    // Covers both fresh page loads and SPA navigations with a fragment.
    const hash = location.hash.slice(1)
    if (hash && hash !== scrolledHashRef.current) {
      const target = document.getElementById(hash)
      if (target) {
        target.scrollIntoView()
        scrolledHashRef.current = hash
      }
    }
    return () => {
      d2GenRef.current++
    }
  }, [rendered])

  // Re-render mermaid diagrams when the user toggles the colour scheme.
  // Mermaid has built-in dark/default themes. Graphviz and PlantUML use
  // explicit colours from the source — they're theme-agnostic.
  const onLinkClick = useCallback(
    (e: MouseEvent) => handleRelativeLinkClick(e, path),
    [path],
  )

  const renderingRef = useRef(false)

  const reRenderD2 = useCallback(async () => {
    const el = contentRef.current
    if (!el) return
    const d2Gen = ++d2GenRef.current
    const isD2Stale = () => d2GenRef.current !== d2Gen
    resetRendered(el, "d2")
    const deps = await renderD2Blocks(el, resultPath, isD2Stale)
    if (isD2Stale()) return
    setTrackedD2({ path: resultPath, deps })
    const { items } = collectFocusItems(el)
    focus.updateItems(items)
  }, [focus, resultPath])

  useWSMany(d2Deps, (ev) => {
    if (isFileEvent(ev)) void reRenderD2()
  })

  const reRenderDiagrams = useCallback(async () => {
    if (renderingRef.current) return
    renderingRef.current = true
    const el = contentRef.current
    if (!el) {
      renderingRef.current = false
      return
    }
    const d2Gen = ++d2GenRef.current
    const isD2Stale = () => d2GenRef.current !== d2Gen
    resetRendered(el, "mermaid")
    resetRendered(el, "d2")
    try {
      const [, deps] = await Promise.all([
        renderMermaidBlocks(el),
        renderD2Blocks(el, resultPath, isD2Stale),
      ])
      if (!isD2Stale()) setTrackedD2({ path: resultPath, deps })
    } finally {
      renderingRef.current = false
    }
    // updateItems is a no-op when overlay is closed (state null → null).
    if (!isD2Stale()) {
      const { items } = collectFocusItems(el)
      focus.updateItems(items)
    }
  }, [focus, resultPath])

  useEffect(() => {
    const onThemeChange = () => void reRenderDiagrams()
    window.addEventListener("theme-change", onThemeChange)
    return () => window.removeEventListener("theme-change", onThemeChange)
  }, [reRenderDiagrams])

  const tocHeadings = useMemo(
    () => result?.headings.filter((h) => h.depth > 1) ?? [],
    [result],
  )

  // Open focus overlay for a given DOM element inside the article.
  const openFocusFor = useCallback(
    (target: HTMLElement) => {
      const el = contentRef.current
      if (!el) return
      const { items, index } = collectFocusItems(el, target)
      if (items.length > 0) focus.open(items, index)
    },
    [focus],
  )

  // Event delegation: dblclick on images/videos/diagrams opens focus mode.
  // Works regardless of when elements appear in the DOM (async diagram renders).
  const onDblClick = useCallback(
    (e: MouseEvent) => {
      const target = findFocusTarget(e.target as HTMLElement)
      if (!target) return
      e.preventDefault()
      openFocusFor(target)
    },
    [openFocusFor],
  )

  // Enter key on focused images / .figure-container wrappers opens focus mode.
  const onContentKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (e.key !== "Enter") return
      const el = e.target as HTMLElement
      if (el.tagName === "IMG") {
        e.preventDefault()
        openFocusFor(el)
        return
      }
      if (el.classList.contains("figure-container")) {
        const diagram = el.querySelector<HTMLElement>(".diagram-rendered")
        if (diagram) {
          e.preventDefault()
          openFocusFor(diagram)
        }
      }
    },
    [openFocusFor],
  )

  // Listen for "focus-expand" custom events from the figure toolbar expand button.
  const onFocusExpand = useCallback(
    (e: Event) => {
      const target = (e as CustomEvent).detail?.element as
        | HTMLElement
        | undefined
      if (target) openFocusFor(target)
    },
    [openFocusFor],
  )

  // Attach focus-expand listener. Depends on `result` so it re-runs after the
  // article mounts (result null → loading div, result set → article exists).
  // biome-ignore lint/correctness/useExhaustiveDependencies: result triggers re-attach when article mounts
  useEffect(() => {
    const el = contentRef.current
    if (!el) return
    el.addEventListener("focus-expand", onFocusExpand)
    return () => el.removeEventListener("focus-expand", onFocusExpand)
  }, [result, onFocusExpand])

  if (error) return <div class="error">Render error: {error}</div>
  if (result === null) return <div class="loading">Rendering...</div>

  return (
    <div class="md-layout">
      <div class="md-article-wrap">
        <div ref={overlayRef} class="md-editor-highlight" />
        <article
          ref={contentRef}
          class="markdown-body"
          onClick={onLinkClick}
          onDblClick={onDblClick}
          onKeyDown={onContentKeyDown}
        />
      </div>
      <TableOfContents headings={tocHeadings} contentRef={contentRef} />
      {focus.overlayProps ? <FocusOverlay {...focus.overlayProps} /> : null}
    </div>
  )
}

/**
 * Find the deepest element whose data-source-line is closest to (and ≤) the
 * target line. When multiple elements share the same source line, pick the
 * deepest (most specific) one — e.g. a <li> over its parent <ul>.
 */
function findSourceLineElement(
  container: HTMLElement,
  line: number,
): HTMLElement | null {
  const nodes = container.querySelectorAll<HTMLElement>(SOURCE_LINE_SEL)
  if (nodes.length === 0) return null

  let best: HTMLElement | null = null
  let bestLine = -1

  for (const node of nodes) {
    const sl = Number(node.dataset["sourceLine"])
    if (sl <= line && sl > bestLine) {
      bestLine = sl
      best = node
    } else if (sl === bestLine && best && best.contains(node)) {
      // Same line but deeper in the DOM — prefer the more specific element.
      best = node
    }
  }
  return best
}

/** Collect the source-line elements that match the editor state.
 *  Uses `trigger` to decide mode — selection events keep cursor in state.
 *  Filters to deepest-only elements so ancestor rects don't inflate the overlay. */
function collectHighlightTargets(
  article: HTMLElement,
  state: EditorState,
): { targets: HTMLElement[]; mode: "cursor" | "selected" } {
  if (state.trigger === "selection" && state.selection) {
    const start = Math.min(state.selection.startLine, state.selection.endLine)
    const end = Math.max(state.selection.startLine, state.selection.endLine)
    const all: HTMLElement[] = []
    for (const node of article.querySelectorAll<HTMLElement>(SOURCE_LINE_SEL)) {
      const sl = Number(node.dataset["sourceLine"])
      if (sl >= start && sl <= end) all.push(node)
    }
    const targets = filterDeepest(all)
    return { targets, mode: "selected" }
  }

  if (state.cursor) {
    const el = findSourceLineElement(article, state.cursor.line)
    return { targets: el ? [el] : [], mode: "cursor" }
  }

  return { targets: [], mode: "cursor" }
}

/** Position the highlight overlay to cover the bounding rect of matched
 *  source-line elements. Zero layout shift — the overlay is absolutely
 *  positioned and pointer-events:none. */
function positionHighlightOverlay(
  article: HTMLElement,
  overlay: HTMLDivElement,
  state: EditorState,
): void {
  const { targets, mode } = collectHighlightTargets(article, state)
  if (targets.length === 0) {
    overlay.style.display = "none"
    return
  }

  // Union bounding rect relative to the positioning parent (.md-article-wrap).
  const wrapRect =
    overlay.parentElement?.getBoundingClientRect() ??
    article.getBoundingClientRect()
  let top = Number.POSITIVE_INFINITY
  let bottom = Number.NEGATIVE_INFINITY
  for (const el of targets) {
    const r = el.getBoundingClientRect()
    if (r.top < top) top = r.top
    if (r.bottom > bottom) bottom = r.bottom
  }

  overlay.style.display = "block"
  overlay.style.top = `${top - wrapRect.top}px`
  overlay.style.height = `${bottom - top}px`
  overlay.className = `md-editor-highlight md-editor-highlight--${mode}`
}

function elementToFocusItem(el: HTMLElement): FocusItem | null {
  if (el.tagName === "IMG") {
    const img = el as HTMLImageElement
    return { type: "image", src: img.src, alt: img.alt || "" }
  }
  if (el.tagName === "VIDEO") {
    const video = el as HTMLVideoElement
    return { type: "video", src: video.src }
  }
  if (el.classList.contains("diagram-rendered")) {
    const svg = el.querySelector("svg")
    return svg ? { type: "diagram", svg: svg.outerHTML } : null
  }
  return null
}

/** Collect all graphical content elements from the article in DOM order. */
function collectFocusItems(
  container: HTMLElement,
  target?: HTMLElement,
): { items: FocusItem[]; index: number } {
  const items: FocusItem[] = []
  let index = 0

  for (const el of container.querySelectorAll<HTMLElement>(
    "img, video, .diagram-rendered",
  )) {
    const item = elementToFocusItem(el)
    if (!item) continue
    if (
      target &&
      (el === target || el.contains(target) || target.contains(el))
    ) {
      index = items.length
    }
    items.push(item)
  }

  return { items, index }
}

/** Walk up from the event target to find a focusable graphical element. */
function findFocusTarget(el: HTMLElement | null): HTMLElement | null {
  while (el) {
    if (el.tagName === "IMG" || el.tagName === "VIDEO") return el
    if (el.classList.contains("diagram-rendered")) return el
    if (el.classList.contains("markdown-body")) return null
    el = el.parentElement
  }
  return null
}

/** Keep only deepest elements — drop ancestors that contain another match. */
function filterDeepest(els: HTMLElement[]): HTMLElement[] {
  return els.filter((el) => !els.some((o) => o !== el && el.contains(o)))
}

// --- morphdom helpers: stable keys & source preservation for diagrams/KaTeX ---

// Keep in sync with dataAttr values in rehype-{mermaid,graphviz,plantuml,d2,dbml}.ts
const DIAGRAM_ATTRS = ["mermaid", "graphviz", "plantuml", "d2", "dbml"] as const

/** Read the diagram source data attribute from a figure-container's placeholder child. */
function figureSource(fig: HTMLElement): string | undefined {
  const child = fig.querySelector<HTMLElement>(".diagram-placeholder")
  if (!child) return undefined
  for (const attr of DIAGRAM_ATTRS) {
    const v = child.dataset[attr]
    if (v) return v
  }
  return undefined
}

/** Return a stable key for elements morphdom should track across DOM diffs. */
function morphdomNodeKey(el: HTMLElement): string | undefined {
  if (el.classList.contains("figure-container")) {
    const src = figureSource(el)
    if (src) return `fig-${simpleHash(src)}`
  }
  if (el.dataset["katex"]) {
    return `katex-${simpleHash(el.dataset["katex"])}`
  }
  return undefined
}

/** Decide whether morphdom should update an element or preserve it as-is. */
function shouldUpdateEl(fromEl: HTMLElement, toEl: HTMLElement): boolean {
  // Preserve live-reload highlight so the Shiki re-render pass
  // doesn't strip the animation class mid-flight.
  if (fromEl.classList.contains("changed")) {
    toEl.classList.add("changed")
  }
  // Preserve rendered figure-containers (diagrams + toolbar) when
  // the diagram source is unchanged — avoids expensive re-renders.
  if (
    fromEl.classList.contains("figure-container") &&
    fromEl.querySelector(".diagram-rendered")
  ) {
    const fromSrc = figureSource(fromEl)
    if (fromSrc && fromSrc === figureSource(toEl)) return false
  }
  // Preserve rendered KaTeX when source is unchanged.
  if (
    fromEl.classList.contains("katex-rendered") &&
    fromEl.dataset["katex"] &&
    fromEl.dataset["katex"] === toEl.dataset["katex"]
  ) {
    return false
  }
  return !fromEl.isEqualNode(toEl)
}

/** Incrementally patch the article DOM using morphdom. */
function patchDom(el: HTMLElement, html: string): void {
  const tmp = document.createElement("article")
  tmp.innerHTML = html
  morphdom(el, tmp, {
    childrenOnly: true,
    getNodeKey(node) {
      if (!(node instanceof HTMLElement)) return undefined
      return morphdomNodeKey(node)
    },
    onBeforeElUpdated: shouldUpdateEl,
  })
}

/** Highlight changed lines using backend-computed indices mapped to data-source-line. */
function highlightChangedLines(
  el: HTMLElement,
  liveReloadRef: { current: boolean },
  changedLinesRef: { current: number[] | null },
): void {
  if (liveReloadRef.current && changedLinesRef.current) {
    const changed = new Set(changedLinesRef.current)
    changedLinesRef.current = null
    const matched: HTMLElement[] = []
    for (const node of el.querySelectorAll<HTMLElement>(SOURCE_LINE_SEL)) {
      const line = Number(node.dataset["sourceLine"]) - 1
      if (changed.has(line)) matched.push(node)
    }
    for (const node of filterDeepest(matched)) {
      markChanged(node)
    }
  }
  liveReloadRef.current = false
}
