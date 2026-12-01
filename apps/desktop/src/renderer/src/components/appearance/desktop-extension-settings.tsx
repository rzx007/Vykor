import { useState, type ReactNode } from "react"
import { EyeOff, Image as ImageIcon, ImagePlus } from "lucide-react"
import { AoraAvatar } from "@renderer/components/desktop/shared/aora-bot/aora-avatar"
import {
  entryKey,
  useDesktopExtensions,
} from "@renderer/components/desktop/shell/desktop-extensions/context"
import { ExtensionImage } from "@renderer/components/desktop/shell/desktop-extensions/image"
import { Button } from "@renderer/components/ui/button"
import { desktopExtensionKey, type DesktopStartVisual } from "@shared/desktop-extension-types"
import { AppearanceChoice, AppearanceChoices } from "./appearance-choice"

type VisualOption = { value: DesktopStartVisual; title: string; source: string; preview: ReactNode }

function optionId(value: DesktopStartVisual): string {
  if (typeof value === "string") return value
  return "localId" in value ? "local:" + value.localId : desktopExtensionKey(value)
}

export function DesktopExtensionSettings() {
  const host = useDesktopExtensions()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const snapshot = host?.snapshot
  if (!host || !snapshot) return null

  const placeholder = <ImageIcon className="size-6 text-muted-foreground" />
  const imageClass = "size-full object-contain p-1.5"
  const options: VisualOption[] = [
    {
      value: "builtin",
      title: "默认造型",
      source: "内置",
      preview: <AoraAvatar name="default" size={36} staticOnly />,
    },
    ...snapshot.localAssets.map((asset) => ({
      value: { localId: asset.id },
      title: asset.title,
      source: "我的图片",
      preview: (
        <ExtensionImage
          local={{ sourceKey: snapshot.sourceKey, id: asset.id }}
          kind="cover"
          alt=""
          className={imageClass}
          fallback={placeholder}
        />
      ),
    })),
    ...(snapshot.online ? snapshot.entries : [])
      .filter((entry) => entry.placement === "start.visual")
      .map((entry) => ({
        value: entryKey(entry),
        title: entry.title,
        source: "插件 · " + (entry.pluginDisplayName ?? entry.pluginId),
        preview:
          entry.cover || entry.image ? (
            <ExtensionImage
              entry={entry}
              kind="cover"
              alt=""
              className={imageClass}
              fallback={placeholder}
            />
          ) : (
            placeholder
          ),
      })),
    {
      value: "hidden",
      title: "隐藏",
      source: "内置",
      preview: <EyeOff className="size-6 text-muted-foreground" />,
    },
  ]
  const stored = optionId(snapshot.prefs.startVisual)
  const active = options.some((option) => optionId(option.value) === stored) ? stored : "builtin"
  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError("")
    try {
      await action()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "造型设置未保存，请重试。")
    } finally {
      setBusy(false)
    }
  }
  return (
    <section aria-label="起始页造型" className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="font-heading text-lg font-semibold">起始页造型</h2>
        <Button
          shape="pill"
          variant="ghost"
          size="sm"
          disabled={busy}
          className="appearance-section-actions"
          aria-label="导入本机图片或动画"
          onClick={() => void run(host.importVisual)}
        >
          <ImagePlus aria-hidden="true" data-icon="inline-start" />
          导入
        </Button>
      </div>
      <AppearanceChoices label="起始页造型" id="start.visual">
        {options.map((option) => {
          const id = optionId(option.value)
          return (
            <AppearanceChoice
              key={id}
              name="start-visual"
              title={option.title}
              source={option.source}
              preview={option.preview}
              selected={active === id}
              disabled={busy}
              onSelect={() =>
                void run(() => host.save({ kind: "startVisual", value: option.value }))
              }
            />
          )
        })}
      </AppearanceChoices>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </section>
  )
}
