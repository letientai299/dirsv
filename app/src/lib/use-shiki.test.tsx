import { render } from "preact"
import { act } from "preact/test-utils"
import { codeToHtml, getSingletonHighlighter } from "shiki"
import { afterEach, expect, it, vi } from "vitest"
import { useShiki } from "./use-shiki"

vi.mock("shiki", () => ({
  codeToHtml: vi.fn(),
  getSingletonHighlighter: vi.fn(),
}))

function Preview({
  content,
  lang = "text",
}: {
  content: string
  lang?: string
}) {
  const html = useShiki(content, lang)
  return <div>{html ?? content}</div>
}
const host = document.createElement("div")
afterEach(async () => {
  await act(() => render(null, host))
  vi.useRealTimers()
  vi.resetAllMocks()
})

it("falls back to current content after highlighting fails", async () => {
  vi.useFakeTimers()
  vi.mocked(codeToHtml)
    .mockResolvedValueOnce("highlighted first")
    .mockRejectedValueOnce(new Error("failed"))
  await act(async () => {
    render(<Preview content="first" />, host)
  })
  await act(async () => {
    await vi.runAllTimersAsync()
  })
  expect(host.textContent).toBe("highlighted first")
  await act(async () => {
    render(<Preview content="second" />, host)
  })
  await act(async () => {
    await vi.runAllTimersAsync()
  })
  expect(host.textContent).toBe("second")
})

it("loads TLA+ grammars and themes before rendering", async () => {
  const { createHighlighter } =
    await vi.importActual<typeof import("shiki")>("shiki")
  const { TLA_LANGUAGES } = await import("./tla-shiki")
  const highlighter = await createHighlighter({
    langs: TLA_LANGUAGES,
    themes: ["github-light", "github-dark"],
  })
  vi.mocked(getSingletonHighlighter).mockResolvedValue(highlighter)
  vi.useFakeTimers()
  await act(async () => {
    render(
      <Preview
        content={"---- MODULE Authz ----\nVARIABLE grants\n===="}
        lang="tla"
      />,
      host,
    )
  })
  await act(async () => {
    await vi.runAllTimersAsync()
  })
  expect(host.textContent).toContain("--shiki-light:")
  expect(host.textContent).toContain("--shiki-dark:")
  expect(getSingletonHighlighter).toHaveBeenCalledWith({
    langs: TLA_LANGUAGES,
    themes: ["github-light", "github-dark"],
  })
  highlighter.dispose()
})
