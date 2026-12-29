import { cva, type VariantProps } from 'class-variance-authority'
import { clsx, type ClassValue } from 'clsx'
import { X } from 'lucide-react'
import { Dialog as RadixDialog, DropdownMenu, Popover as RadixPopover, Slot } from 'radix-ui'
import { forwardRef, type ComponentProps, type ReactNode } from 'react'
import { twMerge } from 'tailwind-merge'
import { ROLES } from '../../core/roles.ts'

export const cn = (...values: ClassValue[]) => twMerge(clsx(values))

const button = cva(
  'inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg text-sm font-medium transition-colors disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-4 [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        primary: 'bg-primary text-primary-foreground hover:bg-primary/90',
        outline: 'border bg-background hover:bg-muted',
        ghost: 'text-muted-foreground hover:bg-muted hover:text-foreground',
        danger: 'bg-danger text-background hover:bg-danger/90',
      },
      size: { md: 'h-10 px-4', sm: 'h-8 px-2.5 text-[13px]', icon: 'size-10', 'icon-sm': 'size-8' },
    },
    defaultVariants: { variant: 'outline', size: 'md' },
  },
)

export const Button = forwardRef<HTMLButtonElement, ComponentProps<'button'> & VariantProps<typeof button> & { asChild?: boolean }>(
  ({ className, variant, size, asChild, type = 'button', ...props }, ref) => {
    const Component = asChild ? Slot.Root : 'button'
    return <Component ref={ref} className={cn(button({ variant, size }), className)} {...(asChild ? {} : { type })} {...props} />
  },
)

export const inputStyle = 'w-full rounded-lg border bg-background px-3 py-2 text-sm outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25'

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="grid gap-1.5 text-sm">
      <span className="font-medium">{label}</span>
      {children}
      {hint && <span className="text-xs leading-5 text-muted-foreground">{hint}</span>}
    </label>
  )
}

const overlay = 'fixed inset-0 z-40 bg-black/40 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0'

type ModalProps = { open: boolean; onClose: () => void; title: string; description?: ReactNode; children: ReactNode; className?: string }

/** 居中的对话框，窄屏上从底部升起。 */
export function Modal({ open, onClose, title, description, children, className }: ModalProps) {
  return (
    <RadixDialog.Root open={open} onOpenChange={(next) => { if (!next) onClose() }}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className={overlay} />
        <RadixDialog.Content
          {...(description ? {} : { 'aria-describedby': undefined })}
          // 页面顶部的提示里有登录链接，点它不关闭对话框，未保存的内容还在。
          onInteractOutside={(event) => { if ((event.target as Element | null)?.closest('p[role=alert]')) event.preventDefault() }}
          className={cn(
            'fixed z-50 flex max-h-[88dvh] w-full flex-col bg-background shadow-xl outline-none duration-200 data-[state=open]:animate-in data-[state=closed]:animate-out',
            'inset-x-0 bottom-0 rounded-t-2xl data-[state=open]:slide-in-from-bottom data-[state=closed]:slide-out-to-bottom',
            'sm:inset-x-auto sm:bottom-auto sm:left-1/2 sm:top-1/2 sm:max-w-lg sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-2xl sm:border sm:data-[state=open]:fade-in-0 sm:data-[state=open]:slide-in-from-bottom-4 sm:data-[state=closed]:fade-out-0 sm:data-[state=closed]:slide-out-to-bottom-4',
            className,
          )}>
          <header className="flex items-start gap-3 px-5 pb-3 pt-5">
            <div className="min-w-0 flex-1">
              <RadixDialog.Title className="text-base font-semibold">{title}</RadixDialog.Title>
              {description && <RadixDialog.Description className="mt-1 text-sm leading-6 text-muted-foreground">{description}</RadixDialog.Description>}
            </div>
            <RadixDialog.Close asChild><Button variant="ghost" size="icon-sm" aria-label="关闭" className="-mr-1.5 -mt-1"><X /></Button></RadixDialog.Close>
          </header>
          <div className="min-h-0 overflow-y-auto px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">{children}</div>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  )
}

/** 从侧边滑出的面板。 */
export function Drawer({ open, onClose, title, side = 'right', children }: ModalProps & { side?: 'left' | 'right' }) {
  return (
    <RadixDialog.Root open={open} onOpenChange={(next) => { if (!next) onClose() }}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className={overlay} />
        <RadixDialog.Content aria-describedby={undefined} className={cn(
          'fixed inset-y-0 z-50 flex w-[min(22rem,88vw)] flex-col bg-background shadow-xl outline-none duration-200 data-[state=open]:animate-in data-[state=closed]:animate-out',
          side === 'right' ? 'right-0 data-[state=open]:slide-in-from-right data-[state=closed]:slide-out-to-right'
            : 'left-0 bg-panel data-[state=open]:slide-in-from-left data-[state=closed]:slide-out-to-left',
        )}>
          <RadixDialog.Title className={side === 'left' ? 'sr-only' : 'px-5 pb-2 pt-5 text-base font-semibold'}>{title}</RadixDialog.Title>
          {side === 'right' && <RadixDialog.Close asChild><Button variant="ghost" size="icon-sm" aria-label="关闭" className="absolute right-3 top-4"><X /></Button></RadixDialog.Close>}
          <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  )
}

const floating = 'z-50 rounded-xl border bg-background p-1 shadow-lg outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95'

export function Menu({ trigger, children, align = 'end' }: { trigger: ReactNode; children: ReactNode; align?: 'start' | 'end' }) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>{trigger}</DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align={align} sideOffset={6} collisionPadding={8} className={cn(floating, 'max-h-[60dvh] min-w-44 max-w-[min(20rem,92vw)] overflow-y-auto')}>{children}</DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
}

export function MenuItem({ danger, className, ...props }: ComponentProps<typeof DropdownMenu.Item> & { danger?: boolean }) {
  return <DropdownMenu.Item className={cn(
    'flex min-h-9 cursor-pointer select-none items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm outline-none data-[highlighted]:bg-muted data-[disabled]:pointer-events-none data-[disabled]:opacity-40 [&_svg]:size-4 [&_svg]:shrink-0',
    danger && 'text-danger', className,
  )} {...props} />
}

export function Popover({ trigger, children, className, align = 'start' }: { trigger: ReactNode; children: ReactNode; className?: string; align?: 'start' | 'end' }) {
  return (
    <RadixPopover.Root>
      <RadixPopover.Trigger asChild>{trigger}</RadixPopover.Trigger>
      <RadixPopover.Portal>
        <RadixPopover.Content align={align} sideOffset={6} collisionPadding={8} className={cn(floating, 'max-h-[60dvh] w-[min(24rem,94vw)] overflow-y-auto p-4', className)}>{children}</RadixPopover.Content>
      </RadixPopover.Portal>
    </RadixPopover.Root>
  )
}

export function Badge({ tone = 'muted', className, ...props }: ComponentProps<'span'> & { tone?: 'muted' | 'growth' }) {
  return <span className={cn('inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs [&_svg]:size-3',
    tone === 'growth' ? 'bg-growth text-growth-foreground' : 'bg-muted text-muted-foreground', className)} {...props} />
}

const HUES = [152, 20, 262, 205, 340, 232, 182, 305]

function hash(id: string): number {
  let value = 0
  for (const char of id) value = (value * 31 + char.charCodeAt(0)) >>> 0
  return value
}
/** 每个讨论的颜色，用来在主干上认出它。 */
export const colorOf = (id: string) => `hsl(${HUES[hash(id) % HUES.length]} 48% 48%)`

/** 现成的角色各有固定颜色，其他成员按 ID 取色。 */
export function Avatar({ id, name, size = 'md', className }: { id: string; name: string; size?: 'sm' | 'md' | 'lg'; className?: string }) {
  const role = ROLES.findIndex((item) => item.name === name)
  const hue = HUES[role >= 0 ? role : hash(id) % HUES.length]!
  const label = /(\d+)$/.exec(name)?.[1] ?? [...name.trim()].at(-1) ?? '?'
  return (
    <span aria-hidden="true" style={{ background: `linear-gradient(140deg, hsl(${hue} 52% 48%), hsl(${hue + 24} 55% 36%))` }}
      className={cn('inline-flex shrink-0 select-none items-center justify-center rounded-full font-medium text-white',
        size === 'sm' ? 'size-6 text-[11px]' : size === 'lg' ? 'size-16 text-2xl' : 'size-9 text-sm', className)}>
      {label}
    </span>
  )
}

/** 有鼠标的设备。触屏上不自动弹出键盘，回车也只换行。 */
export const hasMouse = () => matchMedia('(hover: hover) and (pointer: fine)').matches

export function when(at: number): string {
  const date = new Date(at)
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / 86_400_000)
  if (days === 0) return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  if (days === 1) return '昨天'
  return date.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }) })
}
