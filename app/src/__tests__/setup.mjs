import { Blob } from "node:buffer"

// Shiki decompresses WASM through Blob.stream().
Object.defineProperty(globalThis, "Blob", {
  value: Blob,
  writable: true,
  configurable: true,
})
