import { describe, expect, it } from "vitest"
import { langFromPath } from "./lang"

describe("langFromPath", () => {
  it.each([
    ["Authz.cfg", "\\* Model\nSPECIFICATION Spec\nINVARIANTS TypeOK", "tlc"],
    ["Authz.CFG", 'CONSTANT Selection = "pinned"', "tlc"],
    ["Authz.cfg", "POSTCONDITIONS Done\nSPECIFICATION Spec", "tlc"],
    ["Authz.cfg", "(* outer (* inner *) *) SPECIFICATION Spec", "tlc"],
    ["Authz.cfg", "(* outer (* inner *)\nSPECIFICATION Hidden\n*)", undefined],
    ["app.cfg", "[server]\nSPECIFICATION Something", undefined],
    ["app.cfg", "[server]\nport = 3579", undefined],
    ["app.cfg", "SPECIFICATION=value", undefined],
    ["app.cfg", "SPECIFICATION = value", undefined],
    ["app.cfg", "INIT : true", undefined],
    ["Authz.cfg", "", undefined],
    ["app.txt", "SPECIFICATION Spec", undefined],
  ])("detects configuration syntax in %s", (path, content, expected) => {
    expect(langFromPath(path, content)).toBe(expected)
  })
  const cases: [path: string, expected: string][] = [
    ["/crates/vpdf-pdf/src/document/mod.rs", "rust"],
    ["/src/main.RS", "rust"],
    ["/src/kernel.cu", "cpp"],
    ...[
      "cuh",
      "hpp",
      "hxx",
      "hh",
      "ipp",
      "tpp",
      "cc",
      "cxx",
      "cpp",
      "CUH",
      "HXX",
    ].map((ext): [string, string] => [`/src/kernel.${ext}`, "cpp"]),
    ["/src/types.pyi", "python"],
    ...[".bashrc", ".zshrc", ".bash_profile"].map((name): [string, string] => [
      `/home/${name}`,
      "shellscript",
    ]),
    ...[".gitconfig", ".gitmodules"].map((name): [string, string] => [
      `/repo/${name}`,
      "ini",
    ]),
    ...[
      "Dockerfile",
      "Containerfile",
      "Dockerfile.dev",
      "Containerfile.cuda",
      "dockerfile.prod",
      "cuda.dockerfile",
    ].map((name): [string, string] => [`/build/${name}`, "dockerfile"]),
    ["/src/CMakeLists.txt", "cmake"],
    ["/cmake/toolchain.cmake", "cmake"],
    ["/docs/paper.typ", "typst"],
    ["/api/main.tsp", "typespec"],
    ["/api/MAIN.TSP", "typespec"],
    ["/.ai/ddd/formal/Authz.tla", "tla"],
    ["/formal/Authz.TLA", "tla"],
  ]

  it.each(cases)("maps %s to %s", (path, expected) => {
    expect(langFromPath(path)).toBe(expected)
  })

  it.each(["Dockerfileish", "ContainerfileBackup", "Dockerfile."])(
    "does not match %s",
    (path) => {
      expect(langFromPath(path)).toBeUndefined()
    },
  )
})
