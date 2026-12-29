import { api, type Act, type Preview } from './api.ts'

/** 首次把内容发给一家供应商之前的说明。确认一次后，说明不变就不再出现。 */
export function Consent({ provider, disclosure, act, onAgreed }: {
  provider: string; disclosure: NonNullable<Preview['disclosure']>; act: Act; onAgreed: () => void
}) {
  const agree = async () => {
    if (await act(() => api('POST', '/consents', { provider, disclosure: disclosure.version }))) onAgreed()
  }
  return (
    <section aria-label="发送说明" className="consent">
      <p>首次使用 {provider} 前请确认：每次提问会发送问题、固定背景、本讨论此前的消息、成员的名字和工作说明，以及勾选的经验。</p>
      <p>{disclosure.text}</p>
      <p>{disclosure.links.map((link) => <a key={link.url} href={link.url} target="_blank" rel="noreferrer">{link.label}</a>)}</p>
      <div className="row"><button type="button" className="primary" onClick={agree}>同意发送给 {provider}</button></div>
    </section>
  )
}
