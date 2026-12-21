import type {
  ValidationDiagnostic,
  ValidationReport,
  ValidationRequest,
} from "@d2lang/d2"
import { prefetch } from "./content-cache"

const MISSING_IMPORT_RE =
  /^failed to import "((?:[^"\\]|\\.)+)": file does not exist$/
const MAX_IMPORT_DEPTH = 16
const MAX_IMPORT_FILES = 64

export interface D2Validator {
  validate(input: ValidationRequest): Promise<ValidationReport>
}

export type D2FileLoader = (relPath: string) => Promise<string | null>

export interface ResolvedD2 {
  fs: Record<string, string>
  inputPath: string
  deps: string[]
}

export function toInputPath(filePath: string): string {
  return filePath.replace(/^\/+/, "") || "index.d2"
}

export function isSafeImportPath(path: string): boolean {
  if (!path || path.startsWith("/")) return false
  return !path.split("/").some((seg) => seg === "..")
}

function unquotePath(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string
  } catch {
    return raw
  }
}

export function extractMissingImports(
  diagnostics: readonly ValidationDiagnostic[],
): string[] {
  const seen = new Set<string>()
  const missing: string[] = []
  for (const d of diagnostics) {
    const match = MISSING_IMPORT_RE.exec(d.message)
    if (!match?.[1]) continue
    const path = unquotePath(match[1])
    if (!isSafeImportPath(path) || seen.has(path)) continue
    seen.add(path)
    missing.push(path)
  }
  return missing
}

async function defaultLoader(relPath: string): Promise<string | null> {
  try {
    const result = await prefetch(`/${relPath}`)
    return result.kind === "text" ? result.content : null
  } catch {
    return null
  }
}

export async function resolveD2Imports(
  d2: D2Validator,
  source: string,
  filePath: string,
  loadFile: D2FileLoader = defaultLoader,
): Promise<ResolvedD2> {
  const inputPath = toInputPath(filePath)
  const fs: Record<string, string> = { [inputPath]: source }
  if (!source.includes("@")) return { fs, inputPath, deps: [] }

  const attempted = new Set<string>([inputPath])
  const deps: string[] = []

  for (let depth = 0; depth < MAX_IMPORT_DEPTH; depth++) {
    const report = await d2.validate({ fs, inputPath })
    const missing = extractMissingImports(report.diagnostics).filter(
      (p) => !attempted.has(p),
    )
    if (missing.length === 0) break

    const remaining = MAX_IMPORT_FILES - Object.keys(fs).length
    if (remaining <= 0) break
    const batch = missing.slice(0, remaining)
    for (const p of batch) {
      attempted.add(p)
      deps.push(p)
    }

    const loaded = await Promise.all(
      batch.map(async (p) => [p, await loadFile(p)] as const),
    )
    let added = 0
    for (const [p, content] of loaded) {
      if (content === null) continue
      fs[p] = content
      added++
    }
    if (added === 0) break
  }

  return { fs, inputPath, deps }
}
