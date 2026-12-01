import { isOptionalDesktopPermission } from "@vykor/protocol"
import { Switch } from "@renderer/components/ui/switch"
import { groupPermissions, uiPermissionLabels } from "./plugin-permissions"

export function InstallPermissionFields({ requested, selected, select }: {
  requested: string[]
  selected: string[]
  select: (permissions: string[]) => void
}) {
  const optional = requested.filter(isOptionalDesktopPermission)
  return (
    <div className="flex flex-col gap-3 text-sm">
      {groupPermissions(requested.filter(permission => !isOptionalDesktopPermission(permission))).map(group => (
        <div key={group.label}>
          <p className="font-medium">{group.label}</p>
          <ul className="list-disc pl-5 text-muted-foreground">
            {group.values.map(value => <li key={value}>{value}</li>)}
          </ul>
        </div>
      ))}
      {optional.length > 0 && <fieldset className="flex flex-col">
        <legend className="mb-1 font-medium">可选的会话权限</legend>
        {optional.map(permission => <label key={permission} className="flex min-h-9 cursor-pointer items-center justify-between gap-4 py-1">
          <span>{uiPermissionLabels[permission]}</span>
          <Switch
            aria-label={uiPermissionLabels[permission]}
            data-permission={permission}
            checked={selected.includes(permission)}
            onCheckedChange={checked => select(checked ? [...selected, permission] : selected.filter(p => p !== permission))}
          />
        </label>)}
      </fieldset>}
    </div>
  )
}
