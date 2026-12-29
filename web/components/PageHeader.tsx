import type { ReactNode } from 'react'

/** 页首。窄屏上带打开菜单的按钮。 */
export function PageHeader({ menu, title, children }: { menu: ReactNode; title: ReactNode; children?: ReactNode }) {
  return (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b px-4">
      {menu}
      <h1 className="min-w-0 flex-1 truncate text-[15px] font-semibold">{title}</h1>
      {children}
    </header>
  )
}
