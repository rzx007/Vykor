// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest"
import { ELEMENT_INSPECT_SCRIPT, pinTargetsScript, targetProbeScript, type InspectedPage } from "../browser-page-inspection"

/** jsdom 没有排版，按 data-top 给每个元素一个固定位置。 */
function layout(): void {
  for (const element of document.querySelectorAll<HTMLElement>("*")) {
    const top = Number(element.dataset.top ?? 10)
    element.getBoundingClientRect = () => ({ top, bottom: top + 20, left: 10, right: 90, width: 80, height: 20, x: 10, y: top }) as DOMRect
    element.scrollIntoView = () => undefined
    element.getClientRects = () => [] as unknown as DOMRectList
    Object.defineProperty(element, "innerText", { configurable: true, get: () => element.textContent })
  }
}

const inspect = () => {
  layout()
  return new Function(`return ${ELEMENT_INSPECT_SCRIPT}`)() as InspectedPage
}

describe("page inspection", () => {
  beforeEach(() => {
    document.body.innerHTML = ""
  })

  it("lists on-screen elements even when 80 others come first in the document", () => {
    document.body.innerHTML =
      Array.from({ length: 90 }, (_, i) => `<button data-top="-500">above ${i}</button>`).join("") +
      `<button data-top="100">on screen</button>`
    const names = inspect().elements.map((element) => element.name)
    expect(names).toHaveLength(80)
    expect(names[0]).toBe("on screen")
  })

  it("names input buttons by their value and confirms risky ones", () => {
    document.body.innerHTML = `<input type="button" value="删除账户"><form><input type="submit" value="Pay now"></form>`
    expect(inspect().elements).toMatchObject([
      { role: "button", name: "删除账户", requiresConfirmation: true },
      { role: "button", name: "Pay now", requiresConfirmation: true },
    ])
  })
})

describe("target probe", () => {
  type Probe = { error?: string; x?: number; y?: number; editable?: boolean; inForm?: boolean }
  const probe = (html: string, covered?: string) => {
    document.body.innerHTML = html
    layout()
    const target = document.querySelector("#t")!
    document.elementFromPoint = () => (covered ? document.querySelector(covered) : target)
    const element = inspect().elements.find((item) => item.selector.endsWith("#t"))!
    return new Function(`return ${targetProbeScript(element, "click")}`)() as Promise<Probe>
  }

  it("returns the centre of a clickable element", async () => {
    await expect(probe(`<button id="t">Go</button>`)).resolves.toMatchObject({ x: 50, y: 20 })
  })

  it("says the panel is collapsed when the page has no width", async () => {
    const width = window.innerWidth
    window.innerWidth = 1
    await expect(probe(`<button id="t">Go</button>`)).resolves.toMatchObject({ error: expect.stringContaining("collapsed") })
    window.innerWidth = width
  })

  const typeInto = async (html: string, role: string, text: string) => {
    document.body.innerHTML = html
    layout()
    const script = targetProbeScript({ selector: "#t", role, name: "" }, "type", text)
    return await (new Function(`return ${script}`)() as Promise<Probe & { done?: boolean }>)
  }

  it("refuses to type into controls that only react to clicks", async () => {
    for (const [type, role] of [["checkbox", "checkbox"], ["radio", "textbox"], ["file", "textbox"]]) {
      await expect(typeInto(`<input id="t" type="${type}">`, role!, "yes")).resolves.toMatchObject({ error: expect.stringContaining("not editable") })
    }
  })

  it("fills pickers and reports a value the control rejects", async () => {
    await expect(typeInto(`<input id="t" type="date">`, "textbox", "2026-12-24")).resolves.toEqual({ done: true })
    await expect(typeInto(`<input id="t" type="date" value="2026-01-01">`, "textbox", "tomorrow"))
      .resolves.toMatchObject({ error: expect.stringContaining("not accepted") })
    expect(document.querySelector<HTMLInputElement>("#t")!.value).toBe("2026-01-01")
  })

  it("refuses a disabled element", async () => {
    await expect(probe(`<button id="t" disabled>Go</button>`)).resolves.toMatchObject({ error: expect.stringContaining("disabled") })
  })

  it("refuses a covered element and names what covers it", async () => {
    await expect(probe(`<button id="t">Go</button><div class="modal">x</div>`, ".modal"))
      .resolves.toMatchObject({ error: expect.stringContaining("div.modal") })
  })

  it("refuses a pinned target once another element has taken its place", async () => {
    document.body.innerHTML = `<ul><li><button>删除</button></li><li><button>删除</button></li></ul>`
    layout()
    const element = inspect().elements[0]!
    document.elementFromPoint = () => document.querySelector("button")
    new Function(pinTargetsScript([element.selector]))()
    document.querySelector("li")!.remove()
    await expect(new Function(`return ${targetProbeScript({ ...element, pinned: true }, "click")}`)())
      .resolves.toMatchObject({ error: expect.stringContaining("changed") })
  })

  it("keeps an editable region's identity after text is typed into it", async () => {
    document.body.innerHTML = `<div contenteditable="true" id="t"></div>`
    layout()
    const element = inspect().elements[0]!
    document.querySelector("#t")!.textContent = "你好"
    await expect(new Function(`return ${targetProbeScript(element, "press")}`)())
      .resolves.not.toMatchObject({ error: expect.stringContaining("Page changed") })
  })
})
