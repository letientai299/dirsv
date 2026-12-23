import { createHighlighter, type HighlighterCore } from "shiki"
import { describe, expect, it } from "vitest"
import { renderMarkdownHighlighted } from "./markdown"
import { TLA_LANGUAGES } from "./tla-shiki"

const source = [
  "---- MODULE Authz ----",
  "\\* Verified caller",
  'Actors == {"alice", "bob"}',
  "VARIABLE grants",
  "Init == grants = {}",
  "Spec == Init /\\ [][Next]_grants",
  "====",
].join("\n")

describe("TLA+ highlighting", () => {
  it.each([
    "(* outer (* inner *)\nVARIABLE hidden\n*)\nVARIABLE visible",
    "Foo == {x \\in S : (* }\nVARIABLE hidden\n*) TRUE}\nVARIABLE visible",
    "Foo == [x \\in S |-> (* ]\nVARIABLE hidden\n*) TRUE]\nVARIABLE visible",
  ])("highlights snippets after comments in %s", async (snippet) => {
    const { html } = await renderMarkdownHighlighted(
      `\`\`\`tla\n${snippet}\n\`\`\``,
    )
    const doc = new DOMParser().parseFromString(html, "text/html")
    const tokens = Array.from(doc.querySelectorAll(".line > span"))
    const commented = tokens.find(
      (token) => token.textContent === "VARIABLE hidden",
    )
    const keyword = tokens.find((token) => token.textContent === "VARIABLE")
    const name = tokens.find((token) => token.textContent === " visible")
    expect(commented).toBeDefined()
    expect(keyword).toBeDefined()
    expect(name).toBeDefined()
    expect(keyword?.getAttribute("style")).not.toBe(
      commented?.getAttribute("style"),
    )
    expect(keyword?.getAttribute("style")).not.toBe(name?.getAttribute("style"))
  })

  it("colors TLC directives, comments and constants", async () => {
    const highlighter: HighlighterCore = await createHighlighter({
      langs: TLA_LANGUAGES,
      themes: ["github-light", "github-dark"],
    })
    const config =
      '\\* Model\nSPECIFICATION Spec\nCONSTANT Policy = "ordered"\nINVARIANTS TypeOK\nPROPERTIES Completes\nPOSTCONDITIONS Done'
    try {
      for (const theme of ["github-light", "github-dark"]) {
        const { tokens, fg } = highlighter.codeToTokens(config, {
          lang: "tlc",
          theme,
        })
        for (const text of [
          "\\* Model",
          "SPECIFICATION",
          "CONSTANT",
          '"ordered"',
          "INVARIANTS",
          "PROPERTIES",
          "POSTCONDITIONS",
        ]) {
          const token = tokens
            .flat()
            .find((item) => item.content.includes(text))
          expect(token, text).toBeDefined()
          expect(token?.color, text).not.toBe(fg)
        }
      }
    } finally {
      highlighter.dispose()
    }
  })

  it.each(["tlc", "tlaplus_cfg"])(
    "highlights %s configuration fences",
    async (lang) => {
      const { html } = await renderMarkdownHighlighted(
        `\`\`\`${lang}\nSPECIFICATION Spec\nINVARIANTS TypeOK\n\`\`\``,
      )
      expect(html).toContain("--shiki-light:")
      expect(html).toContain("--shiki-dark:")
    },
  )
  it("colors comments, keywords, strings and operators", async () => {
    const highlighter: HighlighterCore = await createHighlighter({
      langs: TLA_LANGUAGES,
      themes: ["github-light", "github-dark"],
    })
    try {
      for (const theme of ["github-light", "github-dark"]) {
        const { tokens, fg } = highlighter.codeToTokens(source, {
          lang: "tla",
          theme,
        })
        for (const text of [
          "\\* Verified caller",
          '"alice"',
          "VARIABLE",
          "/\\",
        ]) {
          const token = tokens
            .flat()
            .find((item) => item.content.includes(text))
          expect(token, text).toBeDefined()
          expect(token?.color, text).not.toBe(fg)
        }
        expect(
          tokens
            .map((line) => line.map((token) => token.content).join(""))
            .join("\n"),
        ).toBe(source)
      }
    } finally {
      highlighter.dispose()
    }
  })

  it.each(["tla", "tlaplus", "tla+"])("highlights %s fences", async (lang) => {
    const { html } = await renderMarkdownHighlighted(
      `\`\`\`${lang}\n${source}\n\`\`\``,
    )
    expect(html).toContain('class="shiki')
    expect(html).toContain("--shiki-light:")
    expect(html).toContain("--shiki-dark:")
    expect(html).toContain("VARIABLE")
  })
})
