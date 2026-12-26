import type { MailBlankKind, MailDraftPart } from '../ui-bridge/core/mail-contract'
import { readChineseNumber, readEnglishMonth } from './mail-dates'
import { removeInvisibleCharacters } from './mime-decode'

/**
 * 回信草稿里的价钱、日期、数量、电话、地址、账号、链接，信里和客户那句话里都没有的，
 * 就是 AI 编的（或者被信里的话骗着写的）。这里不靠 AI 自觉，在本机逐个核对，对不上的换成空，客户填完才能复制。
 */

const blankLabels: Readonly<Record<MailBlankKind, string>> = { price: '价格', date: '日期', quantity: '数量', phone: '电话', address: '地址', account: '账号', link: '链接' }

interface Fact {
  readonly kind: MailBlankKind
  readonly start: number
  readonly end: number
  /** 换过写法也认得出是同一个：四十只和 40 只，1 月 5 日和 January 5。 */
  readonly value: string
  /** 光一个数，没写单位。 */
  readonly bare: boolean
}

const chineseNumber = '[一二两三四五六七八九十百千万零〇]{1,8}'
const digits = '\\d+(?:,\\d{3})*(?:\\.\\d+)?'
const units = '(?:只|个|件|套|箱|份|台|张|本|人|位|间|盒|瓶|页|次|名|辆|条|双|组|批|公斤|千克|克|斤|吨|米|厘米|毫米|平方米|平米|小时|分钟|天|周|年|折|%|％|percent|pcs|pieces?|units?|sets?|boxes|copies|people|persons?|rooms?|nights?|hours?|minutes?|days?|weeks?|months?|kg|km|cm|mm|m²)'
const currencies = '(?:元|块钱|块|圆|美元|美金|欧元|英镑|港币|港元|日元|人民币|rmb|cny|usd|eur|gbp|hkd|jpy|dollars?|euros?|pounds?|yuan)'
const monthNames = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)'
const scales: Readonly<Record<string, number>> = { 万: 10_000, 千: 1_000, 百: 100, k: 1_000 }
const englishNumbers: Readonly<Record<string, number>> = {
  three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100, thousand: 1_000,
}
const weekdayNames: readonly string[] = ['日', '一', '二', '三', '四', '五', '六']
const englishWeekdayNames: readonly string[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

/** 读成一个数：9,600、1.2 万、四十。读不出来给原文。 */
function readAmount(text: string): string {
  const compact = text.replace(/[\s,]/g, '')
  const match = /^(\d+(?:\.\d+)?)(万|千|百|k)?$/i.exec(compact)
  if (match) {
    return String(Math.round(Number(match[1]) * (scales[match[2]?.toLowerCase()] ?? 1) * 1_000) / 1_000)
  }
  let total = 0
  let section = 0
  let digit = 0
  for (const character of compact.replace(/[两俩]/g, '二').replace(/〇/g, '零')) {
    const value = '零一二三四五六七八九'.indexOf(character)
    if (value >= 0) digit = value
    else if (character === '万') {
      total += (section + digit || 1) * 10_000
      section = 0
      digit = 0
    } else {
      const scale = character === '十' ? 10 : character === '百' ? 100 : character === '千' ? 1_000 : 0
      if (scale === 0) return compact
      section += (digit || 1) * scale
      digit = 0
    }
  }
  return String(total + section + digit)
}

interface FactRule {
  readonly kind: MailBlankKind
  readonly pattern: RegExp
  /** null 是认错了，不算。 */
  readonly read: (match: RegExpMatchArray) => string | null
  readonly bare?: true
}

function onlyDigits(text: string): string {
  return text.replace(/\D/g, '')
}

function readClock(match: RegExpMatchArray): string {
  const [, , hourText, minuteText = '0', half] = match
  const hour = readChineseNumber(hourText) ?? 0
  return `clock:${hour % 12}:${half ? 30 : Number(minuteText)}`
}

// 从上到下认，认出来的位置后面的规则不再碰。
const rules: readonly FactRule[] = [
  { kind: 'link', pattern: /(?:https?:\/\/|www\.)[^\s<>"'“”，。；、！？（）【】]+|\[链接[^\]]{0,100}\]/gi, read: ([text]) => text.toLowerCase().replace(/^https?:\/\/|\/$/g, '') },
  { kind: 'account', pattern: /[a-z0-9._%+-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){1,5}/gi, read: ([text]) => text.toLowerCase() },
  { kind: 'link', pattern: /(?<![a-z0-9.-])(?:[a-z0-9-]{1,63}\.){1,5}(?:com|cn|net|org|io|cc|co|top|xyz|info|shop|site|app|dev|example|test|invalid|me|tv|vip|link|ltd|hk|tw|jp|uk|de|fr|eu)(?:\/[^\s<>"'“”，。；、！？（）]*)?(?![a-z0-9-])/gi, read: ([text]) => text.toLowerCase() },
  { kind: 'phone', pattern: /(?<!\d)(?:\+?\d{1,3}[ -]?)?1[3-9]\d(?:[ -]?\d{4}){2}(?!\d)|(?<!\d)0\d{2,3}[ -]?\d{7,8}(?!\d)|(?<!\d)[48]00[ -]?\d{3}[ -]?\d{4}(?!\d)|(?<!\d)\+\d{1,3}(?:[ -]?\(?\d{1,5}\)?){2,5}(?!\d)|(?<!\d)\(?\d{3}\)?[ -]\d{3}[ -]\d{4}(?!\d)/g, read: ([text]) => onlyDigits(text).slice(-10) },
  { kind: 'account', pattern: /(?<!\d)\d{4}(?:[ -]?\d{4}){2,4}(?:[ -]?\d{1,3})?(?!\d)|(?<!\d)\d{9,24}(?!\d)/g, read: ([text]) => onlyDigits(text) },
  { kind: 'account', pattern: /(?:账号|帐号|账户|微信号?|qq号?|卡号|户名|account(?: number| no\.?)?|wechat(?: id)?)\s*(?:是|为|is)?\s*[:：]?\s*([a-z0-9][a-z0-9_-]{4,40})/gi, read: ([, value]) => /\d|_/.test(value) ? value.toLowerCase() : null },
  // 地址排在日期前面：“幸福路 18 号”的 18 号不是日子。
  { kind: 'address', pattern: /[\u4e00-\u9fff]{2,16}(?:路|街|大道|巷|弄|胡同)\s*\d{1,5}\s*号?(?:[\u4e00-\u9fff\d -]{0,20}(?:室|楼|层|栋|单元))?/g, read: ([text]) => text.replace(/\s/g, '') },
  { kind: 'address', pattern: /\b\d{1,5}\s+(?:[a-z]+\s+){1,4}(?:street|st|road|rd|avenue|ave|lane|ln|drive|dr|boulevard|blvd)\b\.?/gi, read: ([text]) => text.toLowerCase().replace(/[\s.]+/g, ' ').trim() },
  { kind: 'date', pattern: /(\d{4})\s*[年/.-]\s*(\d{1,2})\s*[月/.-]\s*(\d{1,2})\s*[日号]?/g, read: ([, year, month, day]) => `date:${Number(year)}:${Number(month)}:${Number(day)}` },
  { kind: 'date', pattern: new RegExp(`(\\d{1,2}|${chineseNumber})\\s*月\\s*(\\d{1,2}|${chineseNumber})\\s*[日号]?`, 'g'), read: ([, month, day]) => `date::${readChineseNumber(month) ?? month}:${readChineseNumber(day) ?? day}` },
  { kind: 'date', pattern: new RegExp(`\\b(${monthNames})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`, 'gi'), read: ([, month, day, year = '']) => `date:${year}:${readEnglishMonth(month.toLowerCase())}:${Number(day)}` },
  { kind: 'date', pattern: new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${monthNames})\\b\\.?(?:,?\\s+(\\d{4}))?`, 'gi'), read: ([, day, month, year = '']) => `date:${year}:${readEnglishMonth(month.toLowerCase())}:${Number(day)}` },
  { kind: 'date', pattern: new RegExp(`(?<!\\d)(\\d{1,2}|${chineseNumber})\\s*[日号](?!内|之内|以内|楼|店|线)`, 'g'), read: ([, day]) => `date:::${readChineseNumber(day) ?? day}` },
  { kind: 'date', pattern: new RegExp(`(\\d{1,2}|${chineseNumber})\\s*月(?:份|底|初|中旬|末)`, 'g'), read: ([, month]) => `date::${readChineseNumber(month) ?? month}:` },
  { kind: 'date', pattern: /(?:下下个?|下个?|本|这个?|上个?)?(?:周|星期|礼拜)([一二三四五六日天])/g, read: ([, name]) => `weekday:${weekdayNames.indexOf(name === '天' ? '日' : name)}` },
  { kind: 'date', pattern: /\b(mon|tues|wednes|thurs|fri|satur|sun)day\b/gi, read: ([, name]) => `weekday:${englishWeekdayNames.indexOf(name.slice(0, 3).toLowerCase())}` },
  { kind: 'date', pattern: /大后天|后天|明天|明早|明晚|明日|今天|今晚|今日|下周|下个?月|月底|年底|(?<=\b)(?:tomorrow|today|tonight|next week|next month)(?=\b)/gi, read: ([text]) => `relative:${readRelative(text.toLowerCase())}` },
  { kind: 'date', pattern: /(上午|下午|早上|晚上|中午|凌晨|傍晚)?\s*(?<!\d)(\d{1,2})[:：](\d{2})(?!\d)()/g, read: readClock },
  { kind: 'date', pattern: /(上午|下午|早上|晚上|中午|凌晨|傍晚)\s*(\d{1,2}|[一二两三四五六七八九十]{1,3})\s*[点时](?:\s*(\d{1,2})\s*分?)?(半)?/g, read: readClock },
  { kind: 'date', pattern: /()(?<!\d)(\d{1,2})\s*点(?:\s*(\d{1,2})\s*分)?(半)?/g, read: readClock },
  { kind: 'date', pattern: /()\b(\d{1,2})(?::(\d{2}))?\s*(?:[ap]\.?m\b\.?|o'clock)()/gi, read: readClock },
  { kind: 'price', pattern: new RegExp(`[¥￥$€£]\\s*(${digits}\\s*[万千k]?)`, 'gi'), read: ([, amount]) => readAmount(amount) },
  { kind: 'price', pattern: new RegExp(`(?<![\\d.])(${digits}\\s*[万千百k]?)\\s*${currencies}(?![a-z])`, 'gi'), read: ([, amount]) => readAmount(amount) },
  { kind: 'price', pattern: new RegExp(`(${chineseNumber})\\s*(?:元|块钱|块|美元|美金|欧元)`, 'g'), read: ([, amount]) => readAmount(amount) },
  { kind: 'quantity', pattern: new RegExp(`(?<![\\d.])(${digits}\\s*[万千百]?)\\s*(${units})(?![a-z])`, 'gi'), read: ([, amount]) => readAmount(amount) },
  // “一个”“两位”是平常说话，三以上才像在说数量。
  { kind: 'quantity', pattern: new RegExp(`(${chineseNumber})\\s*(?:只|件|套|箱|份|台|张|本|人|间|盒|瓶|页|辆|双|批|公斤|斤|吨|米|小时|天|折|个(?:工作日|小时|月|人|星期))`, 'g'), read: ([, amount]) => Number(readAmount(amount)) >= 3 ? readAmount(amount) : null },
  { kind: 'quantity', pattern: new RegExp(`(?<![\\d.a-z])${digits}(?![\\d.])`, 'gi'), read: ([amount]) => readAmount(amount), bare: true },
  { kind: 'quantity', pattern: /\b(?:three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)\b/gi, read: ([name]) => String(englishNumbers[name.toLowerCase()]), bare: true },
  // 圆圈数字、别的文字里的数字：读不出是几，草稿里不该有。
  { kind: 'quantity', pattern: /(?:(?![0-9])\p{N}(?<![〇零一二三四五六七八九十百千万]))+/gu, read: ([text]) => text, bare: true },
]

function readRelative(text: string): string {
  if (/今|today|tonight/.test(text)) return '0'
  if (/大后天/.test(text)) return '3'
  if (/后天/.test(text)) return '2'
  if (/明|tomorrow/.test(text)) return '1'
  if (/周|week/.test(text)) return 'next-week'
  return /月底/.test(text) ? 'month-end' : /年底/.test(text) ? 'year-end' : 'next-month'
}

/** 全角的数字、字母、冒号换成半角，长度不变，找到的位置还对得上原文。 */
function foldWidth(text: string): string {
  return text.replace(/[\uff10-\uff1a\uff20-\uff3a\uff41-\uff5a\uff0e\uff0b\uff0d]/g, (character) => String.fromCharCode(character.charCodeAt(0) - 0xfee0))
}

function findFacts(text: string): readonly Fact[] {
  const facts: Fact[] = []
  // 认出来的换成同样长的占位，位置不变，后面的规则又认不到它。
  let rest = foldWidth(text)
  for (const { kind, pattern, read, bare = false } of rules) {
    const taken: Fact[] = []
    for (const match of rest.matchAll(pattern)) {
      const value = match[0].trim() ? read(match) : null
      if (value === null) continue
      const start = match.index + (match[0].length - match[0].trimStart().length)
      taken.push({ kind, start, end: match.index + match[0].trimEnd().length, value, bare })
    }
    if (taken.length === 0) continue
    let next = ''
    let position = 0
    for (const { start, end } of taken) {
      next += rest.slice(position, start) + '\u0001'.repeat(end - start)
      position = end
    }
    rest = next + rest.slice(position)
    facts.push(...taken)
  }
  return facts.sort((left, right) => left.start - right.start)
}

/** 草稿写得比原话粗可以（“5 日”对“1 月 5 日”），写得比原话细不行：多出来的年份、月份是猜的。 */
function matchesDate(draft: string, source: string): boolean {
  if (draft === source) return true
  if (!draft.startsWith('date:') || !source.startsWith('date:')) return false
  const [wanted, known] = [draft.split(':').slice(1), source.split(':').slice(1)]
  return wanted.every((part, index) => part === '' || part === known[index])
}

function isKnown(fact: Fact, sources: readonly Fact[]): boolean {
  switch (fact.kind) {
    case 'date':
      return sources.some((source) => source.kind === 'date' && matchesDate(fact.value, source.value))
    case 'price':
    case 'quantity':
      return sources.some((source) => (source.kind === 'price' || source.kind === 'quantity') && source.value === fact.value && (source.kind === fact.kind || source.bare || fact.bare))
    case 'account':
    case 'phone':
      // 同一个号码，带不带区号、中间有没有空格，写法会不一样。
      return sources.some((source) => (source.kind === 'account' || source.kind === 'phone')
        && (source.value === fact.value || (Math.min(source.value.length, fact.value.length) >= 7 && (source.value.endsWith(fact.value) || fact.value.endsWith(source.value)))))
    default:
      return sources.some((source) => source.kind === fact.kind && source.value === fact.value)
  }
}

const placeholder = /\{\{\s*([^{}]{0,40}?)\s*\}\}|[[【](?:请?填写?|待填|your|insert)\s*([^\]】]{0,30})[\]】]|_{2,}|(?<![a-z0-9])[x×]{2,}(?![a-z0-9])/gi

function readBlankKind(name: string): MailBlankKind {
  if (/价|金额|费用|price|amount|cost/i.test(name)) return 'price'
  if (/日期|时间|几号|date|time/i.test(name)) return 'date'
  if (/电话|手机|phone|tel/i.test(name)) return 'phone'
  if (/地址|地点|address|place/i.test(name)) return 'address'
  if (/链接|网址|link|url|website/i.test(name)) return 'link'
  if (/账号|账户|帐号|卡号|微信|邮箱|account|email|wechat/i.test(name)) return 'account'
  return 'quantity'
}

interface Blank {
  readonly kind: MailBlankKind
  readonly start: number
  readonly end: number
}

/** 每一处编出来的都换成空。`sources` 是信的标题、正文和客户那句话。 */
function findBlanks(text: string, sources: readonly string[]): readonly Blank[] {
  const blanks: Blank[] = []
  const rest = text.replace(placeholder, (whole, first: string | undefined, second: string | undefined, start: number) => {
    blanks.push({ kind: readBlankKind(first ?? second ?? ''), start, end: start + whole.length })
    return '\u0001'.repeat(whole.length)
  })
  const known = sources.flatMap((source) => findFacts(removeInvisibleCharacters(source)))
  blanks.push(...findFacts(rest).filter((fact) => !isKnown(fact, known)))
  return blanks.sort((left, right) => left.start - right.start)
}

export function buildDraftParts(draft: string, sources: readonly string[]): readonly MailDraftPart[] {
  const parts: MailDraftPart[] = []
  let position = 0
  for (const { kind, start, end } of findBlanks(draft, sources)) {
    if (start > position) parts.push({ kind: 'text', text: draft.slice(position, start) })
    const previous = parts.at(-1)
    // “2027 年 1 月 5 日 14:00”连着的几个同类空，合成一个就够填。
    if (previous?.kind === 'text' && !previous.text.trim() && parts.at(-2)?.kind === 'blank') {
      const before = parts.at(-2)
      if (before?.kind === 'blank' && before.blank === kind) {
        parts.pop()
        position = end
        continue
      }
    }
    if (!(previous?.kind === 'blank' && previous.blank === kind)) parts.push({ kind: 'blank', blankId: `b${parts.length}`, blank: kind, label: blankLabels[kind] })
    position = end
  }
  if (position < draft.length) parts.push({ kind: 'text', text: draft.slice(position) })
  return parts
}

/** 中文意思只给客户看，编出来的一样不能照抄，不然客户会当成信里真写了。 */
export function maskUnknownFacts(text: string, sources: readonly string[]): string {
  let masked = ''
  let position = 0
  for (const { kind, start, end } of findBlanks(text, sources)) {
    masked += `${text.slice(position, start)}（${blankLabels[kind]}待填）`
    position = end
  }
  return masked + text.slice(position)
}

function readNumbers(text: string): ReadonlySet<string> {
  const numbers = new Set<string>()
  for (const [value] of text.normalize('NFKC').matchAll(/\d[\d,]*(?:\.\d+)?/g)) numbers.add(String(Number(value.replaceAll(',', ''))))
  return numbers
}

/** 译文里的数跟原文对不对得上。英文月份翻成中文会多出一个数，那不算错。 */
export function numbersDiffer(original: string, translated: string): boolean {
  const [source, target] = [readNumbers(original), readNumbers(translated)]
  if ([...source].some((value) => !target.has(value))) return true
  const months = new Set([...original.matchAll(new RegExp(`\\b${monthNames}\\b`, 'gi'))].map(([name]) => String(readEnglishMonth(name.toLowerCase()))))
  return [...target].some((value) => !source.has(value) && !months.has(value))
}
