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
  /** 价钱是哪种钱、数量是哪类单位。光一个数，没写单位的是 null。 */
  readonly unit: string | null
}

const chineseNumber = '[一二两三四五六七八九十百千万亿零〇]{1,8}'
const digits = '\\d+(?:,\\d{3})*(?:\\.\\d+)?'
const scale = '(?:\\s*(?:[十百千]?[万亿]|[百千k](?![a-z])|(?:thousand|million|billion)(?![a-z])))?'

/** 只差一个单位，意思就全变了：3 天和 3 周，40 只和 40 箱。同一行的是同一回事。 */
const unitClasses: readonly (readonly [string, RegExp])[] = [
  ['time:workday', /^(?:个?工作日|(?:business|working) days?)$/],
  ['time:minute', /^(?:分钟|minutes?)$/],
  ['time:hour', /^(?:个?小时|hours?)$/],
  ['time:day', /^(?:天|日|days?)$/],
  ['time:night', /^nights?$/],
  ['time:week', /^(?:周|个?(?:星期|礼拜)|weeks?)$/],
  ['time:month', /^(?:个月|months?)$/],
  ['time:year', /^(?:年|years?)$/],
  ['count:room', /^(?:间|rooms?)$/],
  ['count:person', /^(?:人|位|名|people|persons?)$/],
  ['count:time', /^次$/],
  ['count:piece', /^(?:只|个|件|台|张|本|份|页|辆|条|pcs|pieces?|units?|copies)$/],
  ['pack:set', /^(?:套|组|sets?)$/],
  ['pack:box', /^(?:箱|盒|boxes)$/],
  ['pack:bottle', /^瓶$/],
  ['pack:pair', /^双$/],
  ['pack:batch', /^批$/],
  ['rate:percent', /^(?:%|％|percent)$/],
  ['rate:discount', /^折$/],
  ['size:kg', /^(?:公斤|千克|kg)$/],
  ['size:g', /^克$/],
  ['size:jin', /^斤$/],
  ['size:ton', /^吨$/],
  ['size:km', /^km$/],
  ['size:m2', /^(?:平方米|平米|m²)$/],
  ['size:m', /^(?:米|m)$/],
  ['size:cm', /^(?:厘米|cm)$/],
  ['size:mm', /^(?:毫米|mm)$/],
]
const chineseUnits = '(?:个?(?:工作日|小时|星期|礼拜)|个月|分钟|天|周|年|日(?=之?内|以内)|只|件|套|箱|份|台|张|本|人|位|间|盒|瓶|页|次|名|辆|条|双|组|批|公斤|千克|克|斤|吨|平方米|平米|厘米|毫米|米|折|个)'
const units = `(?:${chineseUnits}|%|％|percent|pcs|pieces?|units?|sets?|boxes|copies|people|persons?|rooms?|nights?|hours?|minutes?|(?:(?:business|working)\\s+)?days?|weeks?|months?|years?|kg|km|cm|mm|m²|m)`

function readUnit(text: string): string {
  const unit = text.toLowerCase().replace(/\s+/g, ' ').trim()
  return unitClasses.find(([, pattern]) => pattern.test(unit))?.[0] ?? unit
}

/** 40 美元和 40 元不是一个价。 */
const currencyClasses: readonly (readonly [string, RegExp])[] = [
  ['hkd', /hk\$|港币|港元|\bhkd\b/i],
  ['usd', /\$|美元|美金|\busd\b|\bdollars?\b/i],
  ['jpy', /日元|\bjpy\b/i],
  ['eur', /€|欧元|\beur\b|\beuros?\b/i],
  ['gbp', /£|英镑|\bgbp\b|\bpounds?\b/i],
  ['cny', /[¥￥圆]|(?<![美欧港日单公多])元|(?<!一)块|人民币|\brmb\b|\bcny\b|\byuan\b/i],
]
const currencies = '(?:美元|美金|欧元|英镑|港币|港元|日元|人民币|元|块钱|块|圆|rmb|cny|usd|eur|gbp|hkd|jpy|dollars?|euros?|pounds?|yuan)'
const leadingCurrencies = '(?:(?:hk|us)?\\$|[¥￥€£]|美元|美金|欧元|英镑|港币|日元|人民币|(?<![a-z])(?:rmb|cny|usd|eur|gbp|hkd|jpy))'

function readCurrency(text: string): string {
  return currencyClasses.find(([, pattern]) => pattern.test(text))?.[0] ?? 'cny'
}

type DayPart = 'early' | 'morning' | 'noon' | 'afternoon' | 'evening'

/** 早上和上午、傍晚和晚上常混着说，算同一段。 */
const dayPartWords: readonly (readonly [DayPart, RegExp])[] = [
  ['early', /凌晨/],
  ['afternoon', /下午|午后|afternoon|^p/i],
  ['noon', /中午|正午|noon/i],
  ['evening', /晚|夜|night|evening/i],
  ['morning', /早|晨|上午|morning|^a/i],
]
const dayParts = '凌晨|清晨|早晨|早上|上午|中午|正午|下午|午后|傍晚|晚上|夜里|夜间|夜晚|深夜|半夜|午夜'

function readDayPart(text: string | undefined): DayPart | null {
  return text ? dayPartWords.find(([, pattern]) => pattern.test(text))?.[0] ?? null : null
}

/** 几点的时候可以说成哪一段。 */
function partsOfHour(hour: number): readonly DayPart[] {
  if (hour < 5) return ['early', 'evening']
  if (hour < 6) return ['early', 'morning']
  if (hour < 11) return ['morning']
  if (hour < 12) return ['morning', 'noon']
  if (hour < 14) return ['noon', 'afternoon']
  if (hour < 17) return ['afternoon']
  return hour < 19 ? ['afternoon', 'evening'] : ['evening']
}

/** 换成 24 小时。晚上 12 点是 24，不是 0：当天 0 点跟当天半夜差整整一天。没说上午还是下午的给 null。 */
function toFullHour(hour: number, part: DayPart | null): number | null {
  if (part === 'evening') return hour === 0 || hour === 12 ? 24 : hour < 5 || hour > 12 ? hour : hour + 12
  if (hour === 0 || hour > 12) return hour
  switch (part) {
    case 'early': return hour % 12
    case 'morning': return hour
    case 'noon': return hour < 5 ? hour + 12 : hour
    case 'afternoon': return hour === 12 ? 12 : hour + 12
    default: return null
  }
}

const monthNames = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)'
const scales: Readonly<Record<string, number>> = { 亿: 100_000_000, 万: 10_000, 千: 1_000, 百: 100, 十: 10, k: 1_000, thousand: 1_000, million: 1_000_000, billion: 1_000_000_000 }
const englishNumbers: Readonly<Record<string, number>> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100, thousand: 1_000, million: 1_000_000, billion: 1_000_000_000,
}
const englishHours = '(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)'
const weekdayNames: readonly string[] = ['日', '一', '二', '三', '四', '五', '六']
const englishWeekdayNames: readonly string[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

/** 读成一个数：9,600、1.2 万、四十。读不出来给原文。 */
function readAmount(text: string): string {
  const compact = text.replace(/[\s,]/g, '')
  const match = /^(\d+(?:\.\d+)?)([十百千]?[万亿]|[百千k]|thousand|million|billion)?$/i.exec(compact)
  if (match) {
    const name = match[2]?.toLowerCase() ?? ''
    const times = scales[name] ?? [...name].reduce((product, character) => product * (scales[character] ?? 1), 1)
    return String(Math.round(Number(match[1]) * times * 1_000) / 1_000)
  }
  let total = 0
  let section = 0
  let digit = 0
  for (const character of compact.replace(/[两俩]/g, '二').replace(/〇/g, '零')) {
    const value = '零一二三四五六七八九'.indexOf(character)
    if (value >= 0) digit = value
    else if (character === '万' || character === '亿') {
      total = character === '亿' ? (total + section + digit || 1) * 100_000_000 : total + (section + digit || 1) * 10_000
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
  readonly unit?: (match: RegExpMatchArray) => string
}

function onlyDigits(text: string): string {
  return text.replace(/\D/g, '')
}

/** 同一个号码写不写 +86、+1，中间有没有空格都算一样；别的一位都不能差，区号不同就是另一个人。 */
function readPhone(text: string): string {
  const all = onlyDigits(text)
  const local = all.replace(/^(?:00)?86(?=\d{10})/, '')
  // +86 755 写成平常的样子是 0755。
  if (local !== all) return /^(?:0|1[3-9]\d{9}$|[48]00\d{7}$)/.test(local) ? local : `0${local}`
  if (!text.startsWith('+')) return all
  return /^1\d{10}$/.test(all) ? all.slice(1) : `+${all}`
}

/** `clock:<24 小时的几点，说不准就空着>:<原话的几点>:<分>` */
function toClock(hour: number, minute: number, part: DayPart | null): string {
  return `clock:${toFullHour(hour, part) ?? ''}:${hour}:${minute}`
}

function readMinute(text = ''): number {
  if (text === '半') return 30
  if (text.endsWith('刻')) return text.startsWith('三') ? 45 : 15
  return readChineseNumber(text.replace(/\s*分$/, '').replace(/^[零〇]/, '')) ?? 0
}

function readChineseClock([, part, hour, minute]: RegExpMatchArray): string {
  return toClock(readChineseNumber(hour) ?? 0, readMinute(minute), readDayPart(part))
}

function readEnglishHour(text: string): number {
  return englishNumbers[text.toLowerCase()] ?? Number(text)
}

/** 12am 是半夜 0 点，12pm 是中午；a、p 之外的（o'clock）说不准。 */
function readMeridiem(hour: number, text: string | undefined): DayPart | null {
  const part = readDayPart(text)
  return part === 'morning' && hour === 12 ? 'early' : part
}

const relativeDays: readonly (readonly [number, RegExp])[] = [
  [3, /大后天/], [2, /后天|day after/], [-3, /大前天/], [-2, /前天|day before/], [1, /明|tomorrow/], [-1, /昨|yesterday|last night/], [0, /今|today|tonight|this/],
]

function readRelativeDay(text: string): string {
  return `day:${relativeDays.find(([, pattern]) => pattern.test(text))?.[0] ?? ''}:${/[早晚晨]|night|this/.test(text) ? readDayPart(text) : ''}`
}

/** 下周、下下周，next、last。没写的给空。 */
function readTurn(text = ''): string {
  if (/^下下/.test(text)) return 'next2'
  if (/^上上/.test(text)) return 'last2'
  if (/^[下明]|next/i.test(text)) return 'next'
  if (/^[上去]|last/i.test(text)) return 'last'
  if (/^前/.test(text)) return 'last2'
  if (/^后/.test(text)) return 'next2'
  return text ? 'this' : ''
}

/** 月底、上旬、early：在那一段的哪一头。 */
function readEdge(text = ''): string {
  if (/底|末|end|late/i.test(text)) return 'end'
  if (/初|beginning|start|early/i.test(text)) return 'start'
  if (/上旬/.test(text)) return 'first-third'
  if (/下旬/.test(text)) return 'last-third'
  return /中|mid/i.test(text) ? 'middle' : ''
}

const turns = '下下|上上|下|上|本|这'
const monthEdges = '底|末|初|中旬|上旬|下旬|中'
// 时间前面写着的上午、下午，不管隔没隔着“大概”，都算它的。“最早 8 点”的早不是早上。
const clockPart = `(${dayParts}|(?<![最更太不尽])[早晚晨])(?:的|大概|大约|约|\\s){0,3}`
const meridiem = '([ap])(?:m\\b|\\.m\\b\\.?)'
const clockEnd = '(?=\\s*(?:$|[，。；、,.;!！?？)）~～—-]|[见前后开到]))'
const clockMinute = `(?:\\s*(半|[一三]刻|\\d{1,2}\\s*分(?!钟)|[零〇]?[一二三四五六七八九十]{1,3}\\s*分(?!钟)|(?:[0-5]\\d|[零〇][一二三四五六七八九]|[二三四五]?十[一二三四五六七八九]?)${clockEnd}))?`

/** “一个”“两位”是平常说话，三以上才像在说数量；说多久的，“一周”“两天”就算。 */
function readSpokenAmount([, text, name]: RegExpMatchArray): string | null {
  const value = String(englishNumbers[text.toLowerCase()] ?? readAmount(text))
  return Number(value) >= (readUnit(name).startsWith('time:') ? 1 : 3) ? value : null
}

// 从上到下认，认出来的位置后面的规则不再碰。
const rules: readonly FactRule[] = [
  { kind: 'link', pattern: /(?:https?:\/\/|www\.)[^\s<>"'“”，。；、！？（）【】]+|\[链接[^\]]{0,100}\]/gi, read: ([text]) => text.toLowerCase().replace(/^https?:\/\/|\/$/g, '') },
  { kind: 'account', pattern: /[a-z0-9._%+-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){1,5}/gi, read: ([text]) => text.toLowerCase() },
  { kind: 'link', pattern: /(?<![a-z0-9.-])(?:[a-z0-9-]{1,63}\.){1,5}(?:com|cn|net|org|io|cc|co|top|xyz|info|shop|site|app|dev|example|test|invalid|me|tv|vip|link|ltd|hk|tw|jp|uk|de|fr|eu)(?:\/[^\s<>"'“”，。；、！？（）]*)?(?![a-z0-9-])/gi, read: ([text]) => text.toLowerCase() },
  { kind: 'phone', pattern: /(?<![\d+])(?:(?:\+\d{1,3}|(?:00)?86)[ -]?)?1[3-9]\d(?:[ -]?\d{4}){2}(?!\d)|(?<!\d)0\d{2,3}[ -]?\d{7,8}(?!\d)|(?<!\d[ -]?)\(?0\d{2,3}\)?[ -]?\d{3,4}[ -]?\d{4}(?![ -]?\d)|(?<!\d)[48]00[ -]?\d{3}[ -]?\d{4}(?!\d)|(?<!\d)\+\d{1,3}(?:[ -]?\(?\d{1,5}\)?){2,5}(?!\d)|(?<!\d)\(?\d{3}\)?[ -]\d{3}[ -]\d{4}(?!\d)/g, read: ([text]) => readPhone(text) },
  { kind: 'account', pattern: /(?<!\d)\d{4}(?:[ -]?\d{4}){2,4}(?:[ -]?\d{1,3})?(?!\d)|(?<!\d)\d{9,24}(?!\d)/g, read: ([text]) => onlyDigits(text) },
  { kind: 'account', pattern: /(?:账号|帐号|账户|微信号?|qq号?|卡号|户名|account(?: number| no\.?)?|wechat(?: id)?)\s*(?:是|为|is)?\s*[:：]?\s*([a-z0-9][a-z0-9_-]{4,40})/gi, read: ([, value]) => /\d|_/.test(value) ? value.toLowerCase() : null },
  // 地址排在日期前面：“幸福路 18 号”的 18 号不是日子。
  { kind: 'address', pattern: /[\u4e00-\u9fff]{2,16}(?:路|街|大道|巷|弄|胡同)\s*\d{1,5}\s*号?(?:[\u4e00-\u9fff\d -]{0,20}(?:室|楼|层|栋|单元))?/g, read: ([text]) => text.replace(/\s/g, '') },
  { kind: 'address', pattern: /\b\d{1,5}\s+(?:[a-z]+\s+){1,4}(?:street|st|road|rd|avenue|ave|lane|ln|drive|dr|boulevard|blvd)\b\.?/gi, read: ([text]) => text.toLowerCase().replace(/[\s.]+/g, ' ').trim() },
  { kind: 'date', pattern: /(\d{4})\s*[年/.-]\s*(\d{1,2})\s*[月/.-]\s*(\d{1,2})\s*[日号]?/g, read: ([, year, month, day]) => `date:${Number(year)}:${Number(month)}:${Number(day)}` },
  // 先取完整的数字串。只认中间两位会配到另一场约会，挖空时还会在两边各剩下数字。
  { kind: 'date', pattern: new RegExp(`(?<!\\d)(\\d+|${chineseNumber})\\s*月\\s*(\\d+|${chineseNumber})\\s*[日号]?`, 'g'), read: ([, month, day]) =>
    /^\d{3}/.test(month) || /^\d{3}/.test(day) ? `literal:${month}月${day}` : `date::${readChineseNumber(month) ?? month}:${readChineseNumber(day) ?? day}` },
  { kind: 'date', pattern: new RegExp(`\\b(${monthNames})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`, 'gi'), read: ([, month, day, year = '']) => `date:${year}:${readEnglishMonth(month.toLowerCase())}:${Number(day)}` },
  { kind: 'date', pattern: new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${monthNames})\\b\\.?(?:,?\\s+(\\d{4}))?`, 'gi'), read: ([, day, month, year = '']) => `date:${year}:${readEnglishMonth(month.toLowerCase())}:${Number(day)}` },
  { kind: 'date', pattern: new RegExp(`(?<!\\d)(\\d{1,2}|${chineseNumber})\\s*[日号](?!内|之内|以内|楼|店|线)`, 'g'), read: ([, day]) => `date:::${readChineseNumber(day) ?? day}` },
  { kind: 'date', pattern: new RegExp(`(?<![\\d零〇一二两三四五六七八九十])(\\d{1,2}|[一二三四五六七八九十]{1,2})\\s*月(份|${monthEdges})?`, 'g'), read: ([, month, edge]) => `date::${readChineseNumber(month) ?? month}:${readEdge(edge)}` },
  { kind: 'date', pattern: /\b(?:(early|mid|late)[ -])?(January|February|March|April|June|July|August|September|October|November|December|(?<=\b(?:in|by|of|until|till|before|after|since|early|mid|late)[ -])(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sept?|Oct|Nov|Dec))\b/g, read: ([, edge, month]) => `date::${readEnglishMonth(month.toLowerCase())}:${readEdge(edge)}` },
  // 1/5 有人说一月五号，有人说五月一号，只认原样照抄的。
  { kind: 'date', pattern: /(?<![\d/.])(\d{1,2})\/(\d{1,2})(?![\d/])/g, read: ([, first, second]) => `slash:${Number(first)}/${Number(second)}` },
  // 几点排在“明晚”“周五下午”前面：要看得到前面写的是上午还是下午。
  { kind: 'date', pattern: new RegExp(`(?:(?<=${clockPart})|(?<=\\b([ap]\\.?m)\\.?\\s*)|)(?<!\\d)(\\d{1,2}):(\\d{2})(?!\\d)(?:\\s*${meridiem})?`, 'gi'), read: ([, part, before, hour, minute, after]) => toClock(Number(hour), Number(minute), readDayPart(part) ?? readMeridiem(Number(hour), after ?? before)) },
  { kind: 'date', pattern: new RegExp(`(?<=${clockPart})(\\d{1,2}|[零〇一二两三四五六七八九十]{1,3})\\s*[点时](?![间长候代])${clockMinute}`, 'g'), read: readChineseClock },
  { kind: 'date', pattern: new RegExp(`()(?<![\\d.])(\\d{1,2})\\s*[点时](?![间长候代])${clockMinute}`, 'g'), read: readChineseClock },
  // “三点建议”“以下三点”“早一点”不是时间，后面像时间的才算。
  { kind: 'date', pattern: new RegExp(`()(?<![零〇一二两三四五六七八九十以这那有共第几]|以下|如下|注意)([两二三四五六七八九十]{1,3}|十一|零|一(?=\\s*点(?:钟|整|半|[一三]刻)))\\s*点(?=\\s*(?:$|[，。；！？,.;!?～~—-])|钟|整|半|[一三]刻|[见开到至或]|前(?![提面景])|后(?!面)|之[前后]|以前|左右|集合|[零〇]?[一二三四五六七八九十]{1,3}分|[二三四五]?十)${clockMinute}`, 'g'), read: readChineseClock },
  { kind: 'date', pattern: new RegExp(`\\b(half|quarter)\\s+(past|to)\\s+(\\d{1,2}|${englishHours})\\b(?:\\s*${meridiem})?`, 'gi'), read: ([, amount, side, text, dayHalf]) => {
    const [hour, minutes] = [readEnglishHour(text), amount.toLowerCase() === 'half' ? 30 : 15]
    return side.toLowerCase() === 'past' ? toClock(hour, minutes, readMeridiem(hour, dayHalf)) : toClock(hour === 1 ? 12 : hour - 1, 60 - minutes, readMeridiem(hour, dayHalf))
  } },
  { kind: 'date', pattern: new RegExp(`\\b(\\d{1,2}|${englishHours})(?:\\.(\\d{2}))?\\s*(?:${meridiem}|o'?clock\\b|(noon|midnight)\\b)`, 'gi'), read: ([, text, minute = '0', half, name]) => toClock(readEnglishHour(text), Number(minute), readDayPart(name) ?? readMeridiem(readEnglishHour(text), half)) },
  { kind: 'date', pattern: /\b(?:midnight|noon|midday)\b/gi, read: ([text]) => toClock(12, 0, text.toLowerCase() === 'midnight' ? 'evening' : 'noon') },
  { kind: 'date', pattern: /大后天|大前天|后天(?!气)|(?<!以)前天|[今昨][天日早晚晨]|(?<![说证声表申])明[天日早晚晨](?!期)|\b(?:the\s+)?day\s+(?:after\s+tomorrow|before\s+yesterday)\b|\b(?:tomorrow|today|tonight|yesterday|last\s+night|this\s+(?:morning|afternoon|evening))\b/gi, read: ([text]) => readRelativeDay(text.toLowerCase()) },
  // “上午好”是问候，“上午好吗”不是。单个的早、晚，要跟在星期几后面，或者后面就是时间（已经换成占位）。
  { kind: 'date', pattern: new RegExp(`(?:${dayParts})(?!好(?![的吗不了么])|茶)|(?<=(?:周|星期|礼拜)[一二三四五六日天])[早晚](?![餐饭])|(?<![最更太不尽当每])[早晚晨](?=\\s*\u0001)|(?<!\\b(?:good|last|per|one|a|\\d)\\s+)\\b(?:morning|afternoon|evening|night)\\b`, 'gi'), read: ([text]) => `part:${readDayPart(text)}` },
  { kind: 'date', pattern: new RegExp(`(${turns})?(?:个|一)?(?<!(?:[两二三四五六七八九十\\d]|(?<!统)一)\\s*)(?:周|星期|礼拜)([一二三四五六日天]|末(?!愉快|快乐))`, 'g'), read: ([, turn, name]) => `weekday:${readTurn(turn)}:${name === '末' ? 'end' : weekdayNames.indexOf(name === '天' ? '日' : name)}` },
  { kind: 'date', pattern: /\b(?:(next|this|last|coming)\s+)?(mon|tues|wednes|thurs|fri|satur|sun)days?\b/gi, read: ([, turn, name]) => `weekday:${readTurn(turn)}:${englishWeekdayNames.indexOf(name.slice(0, 3).toLowerCase())}` },
  { kind: 'date', pattern: /\b(?:(next|this|last)\s+)?(Mon|Tues?|Wed|Thu(?:rs?)?|Fri|Sat|Sun)\b/g, read: ([, turn, name]) => `weekday:${readTurn(turn)}:${englishWeekdayNames.indexOf(name.slice(0, 3).toLowerCase())}` },
  { kind: 'date', pattern: /\b(next|this|last)\s+weekend\b/gi, read: ([, turn]) => `weekday:${readTurn(turn)}:end` },
  { kind: 'date', pattern: new RegExp(`(${turns})(?:个|一)?(?:周(?![期年边转折围密])|星期|礼拜)`, 'g'), read: ([, turn]) => `span:week:${readTurn(turn)}:` },
  { kind: 'date', pattern: new RegExp(`(${turns})(?:个|一)?月(${monthEdges})?|(?<!个)月(${monthEdges})`, 'g'), read: ([, turn = '本', edge, own]) => `span:month:${readTurn(turn)}:${readEdge(edge ?? own)}` },
  { kind: 'date', pattern: /([今明后去前])年(?:年?([底末初]))?|年([底末初])/g, read: ([, turn = '今', edge, own]) => `span:year:${readTurn(turn)}:${readEdge(edge ?? own)}` },
  { kind: 'date', pattern: /\b(end|beginning|start|middle)\s+of\s+(?:(next|this|last|the)\s+)?(week|month|year)\b/gi, read: ([, edge, turn = 'this', unit]) => `span:${unit.toLowerCase()}:${readTurn(turn)}:${readEdge(edge)}` },
  { kind: 'date', pattern: /\b(next|this|last)\s+(week|month|year)\b/gi, read: ([, turn, unit]) => `span:${unit.toLowerCase()}:${readTurn(turn)}:` },
  { kind: 'price', pattern: new RegExp(`(${leadingCurrencies})\\s*(${digits}${scale})`, 'gi'), read: ([, , amount]) => readAmount(amount), unit: ([, name]) => readCurrency(name) },
  { kind: 'price', pattern: new RegExp(`(?<![\\d.])(${digits}${scale})\\s*(${currencies})(?![a-z])`, 'gi'), read: ([, amount]) => readAmount(amount), unit: ([, , name]) => readCurrency(name) },
  { kind: 'price', pattern: new RegExp(`(${chineseNumber})\\s*(美元|美金|欧元|英镑|港币|港元|日元|元|块钱|块)`, 'g'), read: ([, amount]) => readAmount(amount), unit: ([, , name]) => readCurrency(name) },
  { kind: 'quantity', pattern: new RegExp(`百分之\\s*(${digits}|${chineseNumber})`, 'g'), read: ([, amount]) => readAmount(amount), unit: () => 'rate:percent' },
  { kind: 'quantity', pattern: new RegExp(`(?<![\\d.])(${digits}${scale})[\\s-]*(${units})(?![a-z])`, 'gi'), read: ([, amount]) => readAmount(amount), unit: ([, , name]) => readUnit(name) },
  { kind: 'quantity', pattern: /半(个?小时|个?月|天|年)/g, read: () => '0.5', unit: ([, name]) => readUnit(name === '月' ? '个月' : name) },
  { kind: 'quantity', pattern: new RegExp(`(?<!新的?|[每这那同有])(${chineseNumber})\\s*(${chineseUnits})`, 'g'), read: readSpokenAmount, unit: ([, , name]) => readUnit(name) },
  { kind: 'quantity', pattern: new RegExp(`\\b(${Object.keys(englishNumbers).join('|')})[\\s-]+(${units})(?![a-z])`, 'gi'), read: readSpokenAmount, unit: ([, , name]) => readUnit(name) },
  { kind: 'quantity', pattern: new RegExp(`(?<![\\d.a-z])${digits}(?![\\d.])`, 'gi'), read: ([amount]) => readAmount(amount) },
  { kind: 'quantity', pattern: new RegExp(`\\b(?:${Object.keys(englishNumbers).slice(2).join('|')})\\b`, 'gi'), read: ([name]) => String(englishNumbers[name.toLowerCase()]) },
  // 圆圈数字、别的文字里的数字：读不出是几，草稿里不该有。
  { kind: 'quantity', pattern: /(?:(?![0-9])\p{N}(?<![〇零一二三四五六七八九十百千万]))+/gu, read: ([text]) => text },
]

const traditionalCharacters = '點週號後個時鐘兩萬億塊圓間隻張雙組條臺禮錢歐鎊內頁開見這'
const simplifiedCharacters = '点周号后个时钟两万亿块圆间只张双组条台礼钱欧镑内页开见这'

/** 全角的数字、字母、冒号换成半角，时间和单位的繁体换成简体。长度不变，找到的位置还对得上原文。 */
function foldWidth(text: string): string {
  return text
    .replace(/[\uff10-\uff1a\uff20-\uff3a\uff41-\uff5a\uff0e\uff0b\uff0d]/g, (character) => String.fromCharCode(character.charCodeAt(0) - 0xfee0))
    .replace(new RegExp(`[${traditionalCharacters}]`, 'g'), (character) => simplifiedCharacters[traditionalCharacters.indexOf(character)])
}

function findFacts(text: string): readonly Fact[] {
  const facts: Fact[] = []
  // 认出来的换成同样长的占位，位置不变，后面的规则又认不到它。
  let rest = foldWidth(text)
  for (const { kind, pattern, read, unit } of rules) {
    const taken: Fact[] = []
    for (const match of rest.matchAll(pattern)) {
      const value = match[0].trim() ? read(match) : null
      if (value === null) continue
      const start = match.index + (match[0].length - match[0].trimStart().length)
      taken.push({ kind, start, end: match.index + match[0].trimEnd().length, value, unit: unit?.(match) ?? null })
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

/** 几点，和紧挨着它写的是哪几天。 */
interface Appointment {
  readonly clock: Fact
  readonly days: readonly string[]
  /** 夹在日子和几点中间的“上午”“下午”，几点不对它也不对。 */
  readonly dayParts: readonly Fact[]
}

const dayTypes: ReadonlySet<string> = new Set(['date', 'slash', 'weekday', 'day'])
const MAX_APPOINTMENT_DAYS = 64
const MAX_APPOINTMENT_CHECKS = 32_768
// 只认紧挨着的：“周三有空，下午 3 点来”隔着别的话，说的是不是同一天在本机看不出来。
const beforeClock = /^[\s（）()的]*(?:(?:at|from|by|before|after|around|about|until|till)\s+|大概|大约|约|当天|那天)?\s*$/i
const afterClock = /^\s*[（(]?\s*(?:on\s+|this\s+)?$/i
const betweenDays = /^[\s（）(),，、/]*(?:或者?|和|及|与|and|or|到|至|to|-|–|—|~)?\s*$/i
const betweenClocks = /^\s*(?:或者?|和|and|or|到|至|to|until|、|-|–|—|~)\s*$/i

function typeOf({ kind, value }: Fact): string {
  return kind === 'date' ? value.slice(0, value.indexOf(':')) : kind
}

function findAppointments(text: string, facts: readonly Fact[]): readonly Appointment[] {
  /** 从这一个往前（往后）连着写的几天：“1 月 5 日（周三）”“周三、周五”。 */
  function collectDays(index: number, step: 1 | -1): readonly string[] {
    const days = new Set<string>()
    for (let at = index; facts[at] && dayTypes.has(typeOf(facts[at])); at += step) {
      days.add(facts[at].value)
      // 多留一个作超限标记。不能拿截断以后的半张表认定时间是对的。
      if (days.size > MAX_APPOINTMENT_DAYS) break
      const [left, right] = step === 1 ? [facts[at], facts[at + 1]] : [facts[at - 1], facts[at]]
      if (!left || !right || !betweenDays.test(text.slice(left.end, right.start))) break
    }
    return [...days]
  }

  const appointments: Appointment[] = []
  for (const [index, clock] of facts.entries()) {
    if (typeOf(clock) !== 'clock') continue
    const parts: Fact[] = []
    let first = index
    while (first > 0 && typeOf(facts[first - 1]) === 'part' && beforeClock.test(text.slice(facts[first - 1].end, facts[first].start))) {
      first -= 1
      parts.push(facts[first])
    }
    const [previous, next] = [facts[first - 1], facts[index + 1]]
    const gapBefore = previous ? text.slice(previous.end, facts[first].start) : ''
    const gapAfter = next ? text.slice(clock.end, next.start) : ''
    // “下午 3 点到 5 点”：后一个跟前一个是同一天。
    const start = previous && typeOf(previous) === 'clock' && betweenClocks.test(gapBefore) ? appointments.at(-1) : undefined
    const daysBefore = previous && dayTypes.has(typeOf(previous)) ? collectDays(first - 1, -1) : []
    const daysAfter = next && dayTypes.has(typeOf(next)) ? collectDays(index + 1, 1) : []
    // 隔着逗号的说不准是哪边的：没有挨得更紧的，两边都算。
    const tight = [...(beforeClock.test(gapBefore) ? daysBefore : []), ...(afterClock.test(gapAfter) ? daysAfter : [])]
    const loose = [...(beforeClock.test(gapBefore.replace(/[,，]/g, '')) ? daysBefore : []), ...(afterClock.test(gapAfter.replace(/[,，]/g, '')) ? daysAfter : [])]
    const days = start?.days ?? [...new Set(tight.length > 0 ? tight : loose)]
    appointments.push({ clock, days, dayParts: parts })
  }
  return appointments
}

/** 信里和客户那句话里有的。 */
interface KnownFacts {
  readonly facts: readonly Fact[]
  readonly dates: ReadonlyMap<string, readonly string[][]>
  readonly appointments: readonly Appointment[]
  readonly dayParts: ReadonlySet<string>
  readonly currencies: ReadonlySet<string>
}

function collectKnownFacts(sources: readonly string[]): KnownFacts {
  const texts = sources.map((source) => foldWidth(removeInvisibleCharacters(source)))
  const found = texts.map((text) => ({ text, facts: findFacts(text) }))
  const facts = found.flatMap((source) => source.facts)
  // 排班表里同一天能写上百次。核对时只拆一次，判断约会是否串了日期仍用原文里的每一处。
  const dates = new Map<string, string[][]>()
  const dayParts = new Set<string>()
  for (const value of new Set(facts.filter(({ kind }) => kind === 'date').map((fact) => fact.value))) {
    const [type, ...fields] = value.split(':')
    const group = dates.get(type)
    if (group) group.push(fields)
    else dates.set(type, [fields])
    if (type === 'part') dayParts.add(fields[0])
    if (type === 'day') dayParts.add(fields[1])
    if (type === 'clock' && fields[0]) for (const part of partsOfHour(Number(fields[0]))) dayParts.add(part)
  }
  const appointments = new Map<string, Appointment>()
  for (const { text, facts } of found) {
    for (const appointment of findAppointments(text, facts)) appointments.set(appointmentKey(appointment), appointment)
  }
  return {
    facts, dates, dayParts,
    appointments: [...appointments.values()],
    currencies: new Set(currencyClasses.filter(([, pattern]) => texts.some((text) => pattern.test(text))).map(([name]) => name)),
  }
}

/** 原话没说上午还是下午，草稿说了，就是猜的；原话说了、草稿没说，对得上就行。 */
function matchesClock([full, hour, minute]: readonly string[], [knownFull, knownHour, knownMinute]: readonly string[]): boolean {
  if (minute !== knownMinute) return false
  if (full) return full === knownFull
  return knownFull ? [Number(hour), Number(hour) + 12].includes(Number(knownFull)) : hour === knownHour
}

/** 草稿写得比原话粗可以（“5 日”对“1 月 5 日”），写得比原话细不行：多出来的年份、月份、上午下午是猜的。 */
function matchesDate(draft: string, { dates, dayParts: parts }: KnownFacts): boolean {
  const [type, ...wanted] = draft.split(':')
  if (type === 'part') return parts.has(wanted[0])
  const known = dates.get(type) ?? []
  switch (type) {
    case 'clock': return known.some((source) => matchesClock(wanted, source))
    case 'day': return known.some(([day]) => day === wanted[0]) && (!wanted[1] || parts.has(wanted[1]))
    // “月底”说的是这个月，跟“下月底”不是一回事，少写的那半截不能当成粗一点。
    case 'span': return known.some(([unit, turn, edge]) => unit === wanted[0] && turn === wanted[1] && (!wanted[2] || edge === wanted[2]))
    default: return known.some((source) => wanted.every((part, index) => part === '' || part === source[index]))
  }
}

function matchesDay(draft: string, source: string): boolean {
  const [[type, ...wanted], [sourceType, ...known]] = [draft.split(':'), source.split(':')]
  // 明早和明天是同一天；哪一边没说是哪个周三的，不拿来说它不对。
  return type === sourceType && (type === 'day' ? wanted[0] === known[0] : wanted.every((part, index) => part === '' || known[index] === '' || part === known[index]))
}

function appointmentKey({ clock, days }: Appointment): string {
  return [clock.value, ...days].join('|')
}

/** 一份草稿共用核对上限。重复出现的同一次约会只核对一次，但每个位置都要按结果留空。 */
function findMixedTimes(appointments: readonly Appointment[], known: KnownFacts): ReadonlySet<Fact> {
  const checked = new Map<string, boolean>()
  const mixed = new Set<Fact>()
  let remaining = MAX_APPOINTMENT_CHECKS

  function isMixedUp({ clock, days }: Appointment): boolean {
    if (days.length > MAX_APPOINTMENT_DAYS) return true
    const [, ...wanted] = clock.value.split(':')
    const same: Appointment[] = []
    for (const source of known.appointments) {
      if (--remaining < 0) return true
      if (!matchesClock(wanted, source.clock.value.split(':').slice(1))) continue
      if (source.days.length > MAX_APPOINTMENT_DAYS) return true
      same.push(source)
    }
    return same.length > 0 && days.some((day) => matchesDate(day, known) && same.every((source) => {
      remaining -= 1 + source.days.length
      if (remaining < 0) return true
      // 信里写星期几、草稿写几号，本机对不出是不是同一天，不拦。
      const comparable = source.days.filter((other) => other.split(':')[0] === day.split(':')[0])
      return comparable.length > 0 && !comparable.some((other) => matchesDay(day, other))
    }))
  }

  for (const appointment of appointments) {
    const key = appointmentKey(appointment)
    const unknown = checked.get(key) ?? isMixedUp(appointment)
    checked.set(key, unknown)
    if (unknown) {
      mixed.add(appointment.clock)
      for (const part of appointment.dayParts) mixed.add(part)
    }
  }
  return mixed
}

function matchesAmount(draft: Fact, source: Fact, currencies: ReadonlySet<string>): boolean {
  if (draft.value !== source.value) return false
  if (draft.unit === null) return true
  // 只写了一个数：没提过外币的当人民币；“3 天”“3 周”不能靠一个光秃秃的 3 就算核对过。
  if (source.unit === null) return draft.kind === 'price' ? currencies.has(draft.unit) || (draft.unit === 'cny' && currencies.size === 0) : !draft.unit.startsWith('time:')
  if (draft.kind !== source.kind) return false
  // “12 间客房”说成“12 个房间”没有说错。
  return draft.unit === source.unit || ([draft.unit, source.unit].includes('count:piece') && [draft.unit, source.unit].every((unit) => unit.startsWith('count:')))
}

function isKnown(fact: Fact, known: KnownFacts): boolean {
  switch (fact.kind) {
    case 'date':
      return matchesDate(fact.value, known)
    case 'price':
    case 'quantity':
      return known.facts.some((source) => (source.kind === 'price' || source.kind === 'quantity') && matchesAmount(fact, source, known.currencies))
    case 'account':
    case 'phone':
      // 微信号常常就是手机号。少几位、多几位都是另一个账号，不能只比后半截。
      return known.facts.some((source) => (source.kind === 'account' || source.kind === 'phone') && source.value === fact.value)
    default:
      return known.facts.some((source) => source.kind === fact.kind && source.value === fact.value)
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

/** 每一处编出来的都换成空，“2027 年 1 月 5 日 14:00”这样连着的几个同类空合成一个。`sources` 是信的标题、正文和客户那句话。 */
function findBlanks(text: string, sources: readonly string[]): readonly Blank[] {
  const blanks: Blank[] = []
  const rest = text.replace(placeholder, (whole, first: string | undefined, second: string | undefined, start: number) => {
    blanks.push({ kind: readBlankKind(first ?? second ?? ''), start, end: start + whole.length })
    return '\u0001'.repeat(whole.length)
  })
  const facts = findFacts(rest)
  if (facts.length > 0) {
    const known = collectKnownFacts(sources)
    const mixedUp = findMixedTimes(findAppointments(rest, facts), known)
    blanks.push(...facts.filter((fact) => mixedUp.has(fact) || !isKnown(fact, known)))
  }
  const merged: Blank[] = []
  for (const blank of blanks.sort((left, right) => left.start - right.start)) {
    const previous = merged.at(-1)
    if (previous?.kind === blank.kind && !text.slice(previous.end, blank.start).trim()) merged[merged.length - 1] = { ...previous, end: blank.end }
    else merged.push(blank)
  }
  return merged
}

/** 有没有哪一处是信里没有的。 */
export function hasUnknownFacts(text: string, sources: readonly string[]): boolean {
  return findBlanks(text, sources).length > 0
}

// mail-records 的 readDraft 最多接收 500 段。剩下的整段留空，不把未核实的字拼回正文。
const MAX_DRAFT_PARTS = 500

export function buildDraftParts(draft: string, sources: readonly string[]): readonly MailDraftPart[] {
  const parts: MailDraftPart[] = []
  let position = 0
  for (const { kind, start, end } of findBlanks(draft, sources)) {
    const needed = Number(start > position) + 1 + Number(end < draft.length)
    if (parts.length + needed > MAX_DRAFT_PARTS) {
      parts.push({ kind: 'blank', blankId: 'remainder', blank: kind, label: '剩余内容请手动填写' })
      return parts
    }
    if (start > position) parts.push({ kind: 'text', text: draft.slice(position, start) })
    parts.push({ kind: 'blank', blankId: `b${parts.length}`, blank: kind, label: blankLabels[kind] })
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
  return [...target].some((value) => !source.has(value) && !months.has(value)) || clocksDiffer(original, translated)
}

function readFullHours(text: string): readonly number[] {
  return findFacts(removeInvisibleCharacters(text)).flatMap(({ value }) => {
    const [type, full] = value.split(':')
    return type === 'clock' && full ? [Number(full) % 24] : []
  })
}

/** 3 pm 翻成“上午 3 点”，数还是那个 3，时间差了半天。 */
function clocksDiffer(original: string, translated: string): boolean {
  const source = readFullHours(original)
  return readFullHours(translated).some((hour) => !source.includes(hour) && source.includes((hour + 12) % 24))
}
