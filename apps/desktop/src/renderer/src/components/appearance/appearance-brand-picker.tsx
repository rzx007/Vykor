import { useRef, useState } from "react"
import { safeImageMediaTypeFromName, validateSafeImageBytes } from "@shared/safe-image-preview"
import { ImagePlus, Plus } from "lucide-react"
import { Button } from "@renderer/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@renderer/components/ui/dialog"
import { DropdownMenuItem } from "@renderer/components/ui/dropdown-menu"
import { Input } from "@renderer/components/ui/input"
import { desktopExtensionKey, type DesktopBrandChoice } from "@shared/desktop-extension-types"
import { useDesktopExtensions } from "../desktop/shell/desktop-extensions/context"
import { AppearanceChoice, AppearanceChoiceMenu, AppearanceChoices } from "./appearance-choice"
import {
  BrandLabel,
  builtinBrand,
  personalBrandOption,
  pluginBrandOption,
  selectedBrand,
  type BrandOption,
} from "./appearance-brand"

function idOf(value: DesktopBrandChoice) {
  if (!value) return "builtin"
  return "localId" in value ? value.localId : desktopExtensionKey(value)
}

async function thumbnail(url: string) {
  const image = new Image()
  image.src = url
  await image.decode()
  const scale = Math.min(1, 96 / Math.max(image.naturalWidth, image.naturalHeight))
  const canvas = document.createElement("canvas")
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
  const context = canvas.getContext("2d")
  if (!context) throw new Error("无法生成图标预览。")
  context.drawImage(image, 0, 0, canvas.width, canvas.height)
  return canvas.toDataURL("image/png")
}

async function copyIcon(brand: BrandOption) {
  const api = window.desktop.desktopExtensions
  if (!brand.entry && !brand.local) return null
  const src = brand.local
    ? await api.localImage({ ...brand.local, kind: "image" })
    : await api.image({ key: brand.entry!, kind: "image" })
  if (!src) throw new Error("无法读取当前品牌的图标。")
  return thumbnail(src)
}

async function readBrandIcon(file: File) {
  if (
    !["image/png", "image/jpeg", "image/webp"].includes(file.type) ||
    file.size > 8 * 1024 * 1024
  ) {
    throw new Error("请选择 8 MB 以内的 PNG、JPEG 或 WebP 图片。")
  }
  const mime = safeImageMediaTypeFromName(file.name)
  if (
    !mime ||
    mime !== file.type ||
    !validateSafeImageBytes(new Uint8Array(await file.slice(0, 16).arrayBuffer()), mime)
  ) {
    throw new Error("图片内容与格式不匹配。")
  }
  const url = URL.createObjectURL(file)
  try {
    return await thumbnail(url)
  } finally {
    URL.revokeObjectURL(url)
  }
}

type Draft = { id?: string; name: string; icon: string | null }

export function AppearanceBrandPicker() {
  const host = useDesktopExtensions()
  return host?.snapshot ? <BrandPicker key={host.snapshot.sourceKey} /> : null
}

function BrandPicker() {
  const host = useDesktopExtensions()!
  const snapshot = host.snapshot!
  const current = selectedBrand(snapshot)
  const options = [
    builtinBrand,
    ...(snapshot.prefs.personalBrands ?? []).map((brand) =>
      personalBrandOption(brand, snapshot.sourceKey)
    ),
    ...(snapshot.online
      ? snapshot.entries.filter((entry) => entry.placement === "shell.brand").map(pluginBrandOption)
      : []),
  ]
  const [draft, setDraft] = useState<Draft | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const fileInput = useRef<HTMLInputElement>(null)
  const nameInput = useRef<HTMLInputElement>(null)
  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError("")
    try {
      await action()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "品牌操作失败，请重试。")
    } finally {
      setBusy(false)
    }
  }

  function closeEditor() {
    if (busy) return
    setDraft(null)
    setError("")
  }

  function openFromBrand(brand: BrandOption) {
    void run(async () => {
      const value = brand.value
      setDraft({
        id: value && "localId" in value ? value.localId : undefined,
        name: brand.name,
        icon: await copyIcon(brand),
      })
    })
  }

  return (
    <section aria-label="应用内品牌" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-heading text-lg font-semibold">应用内品牌</h2>
        <Button
          variant="ghost"
          shape="pill"
          size="sm"
          className="appearance-section-actions"
          disabled={busy}
          onClick={() => {
            setError("")
            setDraft({ name: "", icon: null })
          }}
        >
          <Plus aria-hidden="true" data-icon="inline-start" />
          新建品牌
        </Button>
      </div>
      <AppearanceChoices label="应用内品牌" id="shell.brand">
        {options.map((brand) => (
          <AppearanceChoice
            key={idOf(brand.value)}
            name="brand"
            title={brand.title}
            source={brand.source}
            selected={idOf(brand.value) === idOf(current.value)}
            disabled={busy}
            onSelect={() => void run(() => host.save({ kind: "brand", value: brand.value }))}
            actions={
              brand.value && (
                <AppearanceChoiceMenu label={brand.title + "的品牌操作"}>
                  <DropdownMenuItem disabled={busy} onClick={() => openFromBrand(brand)}>
                    {"localId" in brand.value ? "编辑品牌" : "以此新建"}
                  </DropdownMenuItem>
                </AppearanceChoiceMenu>
              )
            }
            preview={
              <span className="flex h-full w-full flex-col justify-center gap-2 px-2.5">
                <span className="flex min-w-0 items-center gap-1.5 truncate text-sm font-semibold">
                  <BrandLabel brand={brand} />
                </span>
                <span className="h-1 w-2/5 rounded-full bg-foreground/15" />
              </span>
            }
          />
        ))}
      </AppearanceChoices>
      {draft && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) closeEditor()
          }}
        >
          <DialogContent initialFocus={nameInput} showCloseButton={!busy}>
            <DialogHeader>
              <DialogTitle>{draft.id ? "编辑品牌" : "新建品牌"}</DialogTitle>
              <DialogDescription>在侧栏预览中更换图标、填写品牌名称。</DialogDescription>
            </DialogHeader>
            <form
              className="grid gap-3"
              onSubmit={(event) => {
                event.preventDefault()
                if (busy || !draft.name.trim()) return
                void run(async () => {
                  await host.save({
                    kind: "saveBrand",
                    id: draft.id,
                    name: draft.name.trim(),
                    icon: draft.icon,
                  })
                  setDraft(null)
                })
              }}
            >
              <div
                aria-label="侧栏品牌预览"
                className="flex min-w-0 items-center gap-2 rounded-lg border border-sidebar-border bg-sidebar p-3 text-sidebar-foreground"
              >
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  className="relative shrink-0"
                  aria-label="更换品牌图标"
                  title="更换品牌图标"
                  disabled={busy}
                  onClick={() => fileInput.current?.click()}
                >
                  {draft.icon ? (
                    <>
                      <img src={draft.icon} alt="" className="size-5 object-contain" />
                      <Plus
                        aria-hidden="true"
                        className="absolute -right-1 -bottom-1 size-3 rounded-full bg-background text-foreground ring-1 ring-border"
                      />
                    </>
                  ) : (
                    <ImagePlus aria-hidden="true" />
                  )}
                </Button>
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  ref={fileInput}
                  hidden
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0]
                    event.currentTarget.value = ""
                    if (!file) return
                    void run(async () => {
                      const icon = await readBrandIcon(file)
                      setDraft((previous) => previous && { ...previous, icon })
                    })
                  }}
                />
                <Input
                  aria-label="品牌名称"
                  placeholder="品牌名称"
                  ref={nameInput}
                  className="min-w-0 flex-1 border-transparent bg-transparent font-semibold shadow-none hover:border-border"
                  value={draft.name}
                  maxLength={80}
                  disabled={busy}
                  onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                />
              </div>
              {error && (
                <p role="alert" className="text-xs text-destructive">
                  {error}
                </p>
              )}
              <DialogFooter>
                <Button
                  type="button"
                  size="sm"
                  shape="pill"
                  variant="ghost"
                  disabled={busy}
                  onClick={closeEditor}
                >
                  取消
                </Button>
                <Button type="submit" size="sm" shape="pill" disabled={busy || !draft.name.trim()}>
                  保存并使用
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}
      {error && !draft && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </section>
  )
}
