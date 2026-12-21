import type { CompileResponse, D2 } from "@d2lang/d2"
import { isRenderedAndUnchanged } from "./content-hash"
import { resolveD2Imports } from "./d2-imports"
import { partitionByViewport, yieldToMain } from "./render-priority"
import { sanitizeSvg } from "./sanitize-svg"
import { getIsDark } from "./theme"

let d2Promise: Promise<D2> | null = null
const blockDeps = new WeakMap<HTMLElement, string[]>()

function getD2(): Promise<D2> {
  if (!d2Promise) {
    d2Promise = import("@d2lang/d2")
      .then(({ D2: D2Class }) => new D2Class())
      .catch((err) => {
        d2Promise = null
        throw err
      })
  }
  return d2Promise
}

async function compileD2(
  d2: D2,
  source: string,
  path?: string,
  onDeps?: (deps: string[]) => void,
): Promise<CompileResponse> {
  if (!path || !source.includes("@")) {
    onDeps?.([])
    return d2.compile(source)
  }
  const resolved = await resolveD2Imports(d2, source, path)
  onDeps?.(resolved.deps)
  if (resolved.deps.length === 0) return d2.compile(source)
  return d2.compile({ fs: resolved.fs, inputPath: resolved.inputPath })
}

export async function renderD2(
  source: string,
  path?: string,
  onDeps?: (deps: string[]) => void,
): Promise<string> {
  const d2 = await getD2()
  const result = await compileD2(d2, source, path, onDeps)
  return d2.render(result.diagram, {
    ...result.renderOptions,
    noXMLTag: true,
    themeID: getIsDark() ? 200 : 0,
  })
}

export async function renderD2Blocks(
  container: HTMLElement,
  path?: string,
  isStale?: () => boolean,
): Promise<string[]> {
  const placeholders =
    container.querySelectorAll<HTMLElement>(".d2-placeholder")
  if (placeholders.length === 0) return []

  const d2 = await getD2()
  if (isStale?.()) return []
  const isDark = getIsDark()
  const [viewport, offscreen] = partitionByViewport(placeholders)

  for (const el of viewport) {
    if (isStale?.()) return []
    await renderOne(d2, el, isDark, path, isStale)
  }

  for (const el of offscreen) {
    await yieldToMain()
    if (isStale?.()) return []
    await renderOne(d2, el, isDark, path, isStale)
  }

  if (isStale?.()) return []
  const allDeps = new Set<string>()
  for (const el of placeholders) {
    for (const dep of blockDeps.get(el) ?? []) allDeps.add(dep)
  }
  return [...allDeps]
}

async function renderOne(
  d2: D2,
  el: HTMLElement,
  isDark: boolean,
  path?: string,
  isStale?: () => boolean,
): Promise<void> {
  const source = el.dataset["d2"]
  if (!source) return
  const cacheKey = path && source.includes("@") ? `${path}\0${source}` : source
  if (isRenderedAndUnchanged(el, cacheKey, "d2")) return

  // Clear rendered marker so an interrupted run never poisons cache.
  el.classList.remove("d2-rendered", "diagram-rendered")

  try {
    const result = await compileD2(d2, source, path, (deps) => {
      if (!isStale?.()) blockDeps.set(el, deps)
    })
    if (isStale?.()) return
    const svg = await d2.render(result.diagram, {
      ...result.renderOptions,
      noXMLTag: true,
      themeID: isDark ? 200 : 0,
    })
    if (isStale?.()) return
    el.innerHTML = sanitizeSvg(svg)
    el.classList.remove("d2-error", "diagram-error")
    el.classList.add("d2-rendered", "diagram-rendered")
  } catch {
    if (isStale?.()) return
    el.textContent = "D2 render error"
    el.classList.remove("d2-rendered", "diagram-rendered")
    el.classList.add("d2-error", "diagram-error")
  }
}
