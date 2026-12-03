import { readFileSync } from "node:fs"
import { expect, it } from "vitest"
import { inspectImagePreviewLayout } from "../index.js"

function fixture(name: string): Uint8Array {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url))
}

it.each([
  ["image/png", "solid-11x7.png"],
  ["image/jpeg", "solid-11x7.jpg"],
  ["image/webp", "solid-11x7.webp"],
  ["image/avif", "solid-11x7.avif"],
] as const)("inspects existing %s bytes without a native image decoder", (type, name) => {
  expect(inspectImagePreviewLayout(fixture(name), type)).toEqual({ width: 11, height: 7, frames: 1 })
})

it("counts animated GIF frames and BMP dimensions", () => {
  expect(inspectImagePreviewLayout(fixture("layout-10x20-65-frames.gif"), "image/gif")).toEqual({ width: 10, height: 20, frames: 65 })
  expect(inspectImagePreviewLayout(fixture("layout-100x70.bmp"), "image/bmp")).toEqual({ width: 100, height: 70, frames: 1 })
})

it("fails closed on malformed/truncated files", () => {
  const bytes = fixture("solid-1x1.png")
  expect(inspectImagePreviewLayout(bytes.subarray(0, 30), "image/png")).toBeNull()
  expect(inspectImagePreviewLayout(new Uint8Array([1, 2, 3]), "image/jpeg")).toBeNull()
})
