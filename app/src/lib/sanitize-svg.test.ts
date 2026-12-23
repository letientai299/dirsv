import { describe, expect, it } from "vitest"
import { sanitizeSvg } from "./sanitize-svg"

function parseSvg(source: string): SVGSVGElement | null {
  const container = document.createElement("div")
  container.innerHTML = sanitizeSvg(source)
  return container.querySelector("svg")
}

describe("sanitizeSvg", () => {
  it("preserves Mermaid HTML labels and formatting", () => {
    const svg = parseSvg(`<svg xmlns="http://www.w3.org/2000/svg">
      <foreignObject width="120" height="72">
        <div xmlns="http://www.w3.org/1999/xhtml" style="display: table-cell; text-align: center">
          <span class="nodeLabel"><p><strong>Task</strong><br />Discussion</p></span>
        </div>
      </foreignObject>
    </svg>`)

    expect(svg?.querySelector("foreignObject div")?.namespaceURI).toBe(
      "http://www.w3.org/1999/xhtml",
    )
    expect(svg?.querySelector(".nodeLabel strong")?.textContent).toBe("Task")
    expect(svg?.querySelector(".nodeLabel br")).not.toBeNull()
    expect(svg?.querySelector("foreignObject div")?.getAttribute("style")).toBe(
      "display: table-cell; text-align: center",
    )
  })

  it("preserves SVG arrow references and filters", () => {
    const svg = parseSvg(`<svg xmlns="http://www.w3.org/2000/svg">
      <defs>
        <marker id="arrow"><path d="M0 0L10 5L0 10z" /></marker>
        <filter id="shadow"><feGaussianBlur stdDeviation="2" /></filter>
      </defs>
      <path marker-end="url(#arrow)" filter="url(#shadow)" d="M0 0L20 20" />
    </svg>`)

    expect(svg?.querySelector("marker#arrow path")).not.toBeNull()
    expect(svg?.querySelector("filter#shadow feGaussianBlur")).not.toBeNull()
    expect(
      svg?.querySelector("path[marker-end]")?.getAttribute("marker-end"),
    ).toBe("url(#arrow)")
  })

  it("removes executable content from SVG and HTML labels", () => {
    const svg =
      parseSvg(`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">
      <script>alert(1)</script>
      <foreignObject>
        <div xmlns="http://www.w3.org/1999/xhtml" onclick="alert(1)">
          <script>alert(1)</script>
          <iframe src="https://example.com"></iframe>
          <a href="javascript:alert(1)">Label</a>
          <img src="missing" onerror="alert(1)" />
        </div>
      </foreignObject>
    </svg>`)

    expect(svg?.querySelector("script, iframe")).toBeNull()
    expect(svg?.hasAttribute("onload")).toBe(false)
    expect(svg?.querySelector("[onclick], [onerror]")).toBeNull()
    expect(svg?.querySelector("a")?.hasAttribute("href")).toBe(false)
    expect(svg?.querySelector("div")?.textContent).toContain("Label")
  })
})
