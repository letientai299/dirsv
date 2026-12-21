import type { ValidationReport, ValidationRequest } from "@d2lang/d2"
import { describe, expect, it, vi } from "vitest"
import {
  type D2Validator,
  extractMissingImports,
  isSafeImportPath,
  resolveD2Imports,
  toInputPath,
} from "./d2-imports"

function makeReport(messages: string[]): ValidationReport {
  return {
    format_version: "1.0",
    valid: messages.length === 0,
    error_count: messages.length,
    warning_count: 0,
    diagnostics: messages.map((message) => ({ severity: "error", message })),
  }
}

describe("toInputPath", () => {
  it.each([
    ["/v2/all.d2", "v2/all.d2"],
    ["all.d2", "all.d2"],
    ["///a/b.d2", "a/b.d2"],
    ["/", "index.d2"],
    ["", "index.d2"],
  ])("normalizes %j to %j", (input, want) => {
    expect(toInputPath(input)).toBe(want)
  })
})

describe("isSafeImportPath", () => {
  it.each([
    ["auth.d2", true],
    ["v2/auth.d2", true],
    ["a/b/my file.d2", true],
    ["", false],
    ["/etc/passwd.d2", false],
    ["../outside.d2", false],
    ["a/../outside.d2", false],
    ["..", false],
  ])("checks %j -> %s", (input, want) => {
    expect(isSafeImportPath(input)).toBe(want)
  })
})

describe("extractMissingImports", () => {
  it("extracts, unquotes, deduplicates, and filters unsafe paths", () => {
    const report = makeReport([
      'failed to import "v2/auth.d2": file does not exist',
      'failed to import "v2/auth.d2": file does not exist',
      'failed to import "v2/my \\"quoted\\".d2": file does not exist',
      'failed to import "../outside.d2": file does not exist',
      'failed to import "/abs/file.d2": file does not exist',
      "syntax error: unexpected token",
    ])
    expect(extractMissingImports(report.diagnostics)).toEqual([
      "v2/auth.d2",
      'v2/my "quoted".d2',
    ])
  })
})

describe("resolveD2Imports", () => {
  it("skips validation when source has no @ character", async () => {
    const validate = vi.fn()
    const loader = vi.fn()
    const res = await resolveD2Imports(
      { validate },
      "a -> b",
      "/v2/simple.d2",
      loader,
    )
    expect(validate).not.toHaveBeenCalled()
    expect(loader).not.toHaveBeenCalled()
    expect(res).toEqual({
      fs: { "v2/simple.d2": "a -> b" },
      inputPath: "v2/simple.d2",
      deps: [],
    })
  })

  it("resolves direct and transitive imports without duplicate loads", async () => {
    const files: Record<string, string> = {
      "v2/auth.d2": "users: { shape: sql-table }",
      "v2/authz.d2": "users: @auth.users\nroles: @shared/roles",
      "v2/shared/roles.d2": "role: { shape: sql-table }",
    }
    const importsByFile: Record<string, string[]> = {
      "v2/all.d2": ["v2/auth.d2", "v2/authz.d2"],
      "v2/authz.d2": ["v2/auth.d2", "v2/shared/roles.d2"],
    }
    const validator: D2Validator = {
      async validate(req: ValidationRequest) {
        const msgs: string[] = []
        for (const file of Object.keys(req.fs)) {
          for (const dep of importsByFile[file] ?? []) {
            if (!(dep in req.fs)) {
              msgs.push(`failed to import "${dep}": file does not exist`)
            }
          }
        }
        return makeReport(msgs)
      },
    }
    const loader = vi.fn(async (p: string) => files[p] ?? null)

    const res = await resolveD2Imports(
      validator,
      "...@auth\n...@authz",
      "/v2/all.d2",
      loader,
    )

    expect(res.inputPath).toBe("v2/all.d2")
    expect(res.deps).toEqual([
      "v2/auth.d2",
      "v2/authz.d2",
      "v2/shared/roles.d2",
    ])
    expect(Object.keys(res.fs).sort()).toEqual([
      "v2/all.d2",
      "v2/auth.d2",
      "v2/authz.d2",
      "v2/shared/roles.d2",
    ])
    expect(loader).toHaveBeenCalledTimes(3)
  })

  it("keeps missing files in deps and stops without looping", async () => {
    const validate = vi.fn(async () =>
      makeReport(['failed to import "v2/missing.d2": file does not exist']),
    )
    const loader = vi.fn(async () => null)

    const res = await resolveD2Imports(
      { validate },
      "...@missing",
      "/v2/all.d2",
      loader,
    )

    expect(validate).toHaveBeenCalledTimes(1)
    expect(loader).toHaveBeenCalledTimes(1)
    expect(res.deps).toEqual(["v2/missing.d2"])
    expect(res.fs).toEqual({ "v2/all.d2": "...@missing" })
  })
})
