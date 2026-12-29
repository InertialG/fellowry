import { useEffect, useRef, type ReactNode } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

/** 页首。滚动时留在顶部，窄屏上带返回列表的入口。 */
export function PageBar({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <header className="bar">
      <a className="back" href="#" aria-label="返回列表">‹</a>
      <h2>{title}</h2>
      {children}
    </header>
  )
}

/** 收起不常用的操作。点菜单外面或按 Esc 关闭。 */
export function Menu({ label, children }: { label: string; children: ReactNode }) {
  const root = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    const close = () => { if (root.current) root.current.open = false }
    const onPointer = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) close() }
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') close() }
    document.addEventListener('pointerdown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('pointerdown', onPointer); document.removeEventListener('keydown', onKey) }
  }, [])
  return (
    <details ref={root} className="menu">
      <summary>{label}</summary>
      <div className="menu-items" onClick={(event) => { if ((event.target as Element).closest('button')) root.current!.open = false }}>{children}</div>
    </details>
  )
}

/** 成员的回答。不解析 HTML；图片只显示为链接，页面不会替用户去访问外部地址。 */
export function Reply({ text }: { text: string }) {
  return (
    <div className="reply">
      <Markdown remarkPlugins={[remarkGfm]} components={{
        a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer">{children}</a>,
        img: ({ src, alt }) => <a href={typeof src === 'string' ? src : undefined} target="_blank" rel="noreferrer">{alt || '图片'}</a>,
        table: ({ children }) => <div className="table"><table>{children}</table></div>,
      }}>{text}</Markdown>
    </div>
  )
}

/** 有鼠标的设备。触屏上不自动弹出键盘，回车也只换行。 */
export const hasMouse = () => matchMedia('(hover: hover) and (pointer: fine)').matches
