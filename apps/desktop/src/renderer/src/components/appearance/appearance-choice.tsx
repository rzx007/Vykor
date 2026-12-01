import { Check, Ellipsis } from "lucide-react"
import { useId, type ReactNode } from "react"
import { Button } from "@renderer/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@renderer/components/ui/dropdown-menu"
import { cn } from "@renderer/lib/utils"

export function AppearanceChoices({
  label,
  id,
  children,
}: {
  label: string
  id?: string
  children: ReactNode
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      id={id}
      className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,7.75rem),8.5rem))] gap-2"
    >
      {children}
    </div>
  )
}

export function AppearanceChoiceMenu({ label, children }: { label: string; children: ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={label}
        render={
          <Button size="icon-sm" shape="circle" variant="ghost" className="bg-background/90" />
        }
      >
        <Ellipsis aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-32">
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function AppearanceChoice({
  name,
  title,
  source,
  selected,
  onSelect,
  preview,
  detail,
  actions,
  disabled = false,
}: {
  name: string
  title: string
  source: string
  selected: boolean
  onSelect: () => void
  preview: ReactNode
  detail?: string
  actions?: ReactNode
  disabled?: boolean
}) {
  const inputId = useId()
  const descriptionId = inputId + "-source"
  return (
    <div className="appearance-choice relative min-w-0">
      <input
        id={inputId}
        type="radio"
        name={name}
        aria-label={title}
        aria-describedby={descriptionId}
        className="peer sr-only"
        checked={selected}
        onChange={onSelect}
        disabled={disabled}
      />
      <label
        htmlFor={inputId}
        className={cn(
          "relative flex h-full min-w-0 cursor-pointer flex-col overflow-hidden rounded-xl border border-border transition-colors hover:border-foreground/35 motion-reduce:transition-none",
          "peer-checked:border-primary peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring peer-disabled:cursor-default peer-disabled:opacity-60"
        )}
      >
        <span
          aria-hidden="true"
          className="flex h-12 w-full items-center justify-center overflow-hidden bg-muted/40"
        >
          {preview}
        </span>
        <span className="flex min-w-0 flex-col gap-0.5 px-2.5 py-2">
          <span className="flex items-center justify-between gap-1 text-sm font-medium">
            <span className="truncate" title={title}>
              {title}
            </span>
            {selected && (
              <Check
                aria-hidden="true"
                className="size-3.5 shrink-0 text-primary"
                strokeWidth={2.5}
              />
            )}
          </span>
          <span className="flex min-w-0 gap-1 text-xs text-muted-foreground" id={descriptionId}>
            <span className="truncate" title={source}>
              {source}
            </span>
            {detail && <span className="shrink-0">· {detail}</span>}
          </span>
        </span>
      </label>
      {actions && <div className="appearance-choice-actions absolute top-1 right-1">{actions}</div>}
    </div>
  )
}
