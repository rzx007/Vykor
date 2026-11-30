import { connectDesktopHost } from "@vykor/plugins/desktop-sdk"

const compose = document.querySelector<HTMLButtonElement>("#compose")!
const settings = document.querySelector<HTMLButtonElement>("#settings")!
const tabs = [compose, settings]
for (const tab of tabs) {
  tab.onclick = () => {
    for (const item of tabs) {
      const selected = item === tab
      item.setAttribute("aria-selected", String(selected))
      item.tabIndex = selected ? 0 : -1
      document.getElementById(item.getAttribute("aria-controls")!)!.hidden = !selected
    }
  }
  tab.onkeydown = event => {
    const other = tab === compose ? settings : compose
    const target = event.key === "Home" ? compose : event.key === "End" ? settings :
      event.key === "ArrowLeft" || event.key === "ArrowRight" ? other : undefined
    if (target) { event.preventDefault(); target.focus(); target.click() }
  }
}

const status = document.querySelector<HTMLElement>("#status")!
async function connect() {
  const host = await connectDesktopHost()
  const note = document.querySelector<HTMLTextAreaElement>("#note")!
  const compact = document.querySelector<HTMLInputElement>("#compact")!
  const save = document.querySelector<HTMLButtonElement>("#save")!
  const close = document.querySelector<HTMLButtonElement>("#close")!
  const stored = await host.state.read()
  if (stored && typeof stored === "object" && !Array.isArray(stored)) {
    note.value = typeof stored.note === "string" ? stored.note : ""
    compact.checked = stored.compact === true
  }
  const applySpacing = () => document.body.classList.toggle("compact", compact.checked)
  applySpacing()
  note.oninput = () => { status.textContent = "尚未保存" }
  compact.onchange = () => { applySpacing(); status.textContent = "尚未保存" }
  note.disabled = compact.disabled = save.disabled = close.disabled = false
  save.onclick = async () => {
    save.disabled = true
    const values = { note: note.value, compact: compact.checked }
    try {
      await host.state.write(values)
      status.textContent = note.value === values.note && compact.checked === values.compact ? "已保存" : "尚未保存"
    } catch { status.textContent = "保存失败，请重试。" }
    finally { save.disabled = false }
  }
  close.onclick = () => { void host.view.close().catch(() => { status.textContent = "未能关闭工作台。" }) }
}
void connect().catch(() => { status.textContent = "工作台尚未连接到桌面。" })
