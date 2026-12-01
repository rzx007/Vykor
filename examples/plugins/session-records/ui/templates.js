import { createElement, useState } from "react"

const templates = {
  "整理讨论": "请整理这次讨论的结论和待办事项。",
  "提取问题": "请列出这次讨论中尚未解决的问题。",
}

export default function Templates({ insertDraft }) {
  const [busy, setBusy] = useState(false)
  return createElement("select", {
    "aria-label": "选择记录模板",
    title: "选择记录模板",
    className: "rounded-md bg-transparent px-1 text-xs text-muted-foreground",
    value: "",
    disabled: busy,
    async onChange(event) {
      const text = templates[event.target.value]
      if (!text) return
      setBusy(true)
      try {
        await insertDraft(text)
      } finally {
        setBusy(false)
      }
    },
  }, createElement("option", { value: "", disabled: true }, "模板"),
  ...Object.keys(templates).map(name => createElement("option", { key: name, value: name }, name)))
}
