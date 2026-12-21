import { useCallback, useEffect, useRef, useState } from "preact/hooks"
import { renderD2 } from "../lib/d2-render"
import { isFileEvent, useWSMany } from "../lib/use-ws"
import { DiagramView } from "./diagram-view"

interface Props {
  path: string
  content: string
}

export function D2View({ path, content }: Props) {
  const [tracked, setTracked] = useState<{ path: string; deps: string[] }>({
    path,
    deps: [],
  })
  const [reloadTick, setReloadTick] = useState(0)
  const renderGenRef = useRef(0)

  const deps = tracked.path === path ? tracked.deps : []

  useEffect(
    () => () => {
      renderGenRef.current++
    },
    [],
  )

  useEffect(() => {
    const onThemeChange = () => setReloadTick((n) => n + 1)
    window.addEventListener("theme-change", onThemeChange)
    return () => window.removeEventListener("theme-change", onThemeChange)
  }, [])

  useWSMany(deps, (ev) => {
    if (isFileEvent(ev)) setReloadTick((n) => n + 1)
  })

  // reloadTick forces DiagramView to re-render when imported files or theme change.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadTick invalidates render identity
  const render = useCallback(
    (src: string) => {
      const gen = ++renderGenRef.current
      return renderD2(src, path, (nextDeps) => {
        if (renderGenRef.current !== gen) return
        setTracked((prev) =>
          prev.path === path &&
          prev.deps.length === nextDeps.length &&
          prev.deps.every((p, i) => p === nextDeps[i])
            ? prev
            : { path, deps: nextDeps },
        )
      })
    },
    [path, reloadTick],
  )

  return (
    <DiagramView
      content={content}
      render={render}
      label="D2"
      class="diagram-standalone"
    />
  )
}
