import { memo } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { cn } from './components/ui.tsx'

/** 成员的回答。不解析 HTML；图片只显示为链接，页面不会替用户去访问外部地址。 */
export const Reply = memo(function Reply({ text, streaming }: { text: string; streaming?: boolean }) {
  return (
    <div className={cn('reply prose-reply', streaming && 'streaming')}>
      <Markdown remarkPlugins={[remarkGfm]} components={{
        a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer">{children}</a>,
        img: ({ src, alt }) => <a href={typeof src === 'string' ? src : undefined} target="_blank" rel="noreferrer">{alt || '图片'}</a>,
        table: ({ children }) => <div className="overflow-x-auto"><table>{children}</table></div>,
      }}>{text}</Markdown>
    </div>
  )
})
