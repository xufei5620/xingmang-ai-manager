export interface ThirdPartyNotice {
  /** 名称和版本，清单里原样写的那一行。 */
  title: string
  license: string
  /** 来源、用在哪里和许可原文，一个字不改。 */
  text: string
}

// scripts/third-party-notices.cjs 出包时在每个组件前面画的那条线。
const rule = '='.repeat(80)

/**
 * 把随包的 THIRD-PARTY-NOTICES.txt 拆成一个个组件。许可原文必须让客户看得到，
 * 所以认不出格式时整份当成一条交出去，不能丢。
 */
export function parseThirdPartyNotices(source: string): ReadonlyArray<ThirdPartyNotice> {
  const [opening = '', ...parts] = source.replace(/\r\n?/g, '\n').split(`\n${rule}\n`)
  const notices = parts.map((part) => part.trim()).filter(Boolean).map((part) => {
    const [title, ...rest] = part.split('\n')
    return { title, license: rest.find((line) => line.startsWith('License: '))?.slice('License: '.length) ?? '', text: rest.join('\n').trim() }
  })
  if (notices.length > 0) return notices
  return opening.trim() ? [{ title: '第三方组件许可', license: '', text: opening.trim() }] : []
}
