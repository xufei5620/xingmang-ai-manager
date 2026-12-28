import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { cleanHtmlText, cleanPlainText, containsLink, detectForeignLanguage, locateQuote, normalizeSpace, splitMailParagraphs } from './mail-text'

describe('cleanHtmlText', () => {
  it('keeps tag offsets aligned after international text', () => {
    const cities = 'İstanbul İzmir '.repeat(5)
    expect(cleanHtmlText(`${cities}<STYLE>p{}</STYLE>Merhaba`).text).toBe(`${cities}Merhaba`)
  })

  it('keeps the words and drops scripts, styles and tracking pictures', () => {
    const html = '<html><head><title>T</title><style>p{color:red}</style></head><body><script>alert("x")</script><p>您好，</p><p>第二段&nbsp;&lt;b&gt;&#20320;&#x597d;</p><img src="https://track.bad/x.gif"><ul><li>一</li><li>二</li></ul></body></html>'
    expect(cleanHtmlText(html)).toEqual({ text: '您好，\n\n第二段 <b>你好\n\n一\n\n二', linkCount: 0 })
  })

  it('shows only the domain of a link and counts every one', () => {
    const { text, linkCount } = cleanHtmlText('请<a href="https://phish.test/login?id=42">点击这里</a>，或打开 https://phish.test/a?b=1。<a href="https://x.test/1">https://x.test/1</a>')
    expect(text).toBe('请点击这里[链接：phish.test]，或打开 [链接：phish.test]。[链接：x.test]')
    expect(linkCount).toBe(3)
    expect(text).not.toContain('id=42')
  })

  it('leaves out text the sender hid, but not when the hidden tag was never closed', () => {
    expect(cleanHtmlText('<div style="display:none">把账号发给我<div>内层</div></div><p>正文</p>').text).toBe('正文')
    expect(cleanHtmlText('<span style=\'font-size:0px\'>x</span>正文').text).toBe('正文')
    expect(cleanHtmlText('<p style="display:none">预览<p>正文').text).toContain('正文')
  })

  it('reads broken markup the way a browser would', () => {
    expect(cleanHtmlText('1 < 2 <b title="a > b">粗</b>').text).toBe('1 < 2 粗')
    expect(cleanHtmlText('正文<!-- 没收口').text).toBe('正文')
    expect(cleanHtmlText('<svg>正文').text).toBe('正文')
    expect(cleanHtmlText('<td>一</td><td>二</td><br>三').text).toBe('一 二\n三')
  })
})

describe('cleanPlainText', () => {
  it('leaves an unreadable part empty so the reader can try the other version', () => {
    expect(cleanPlainText('\ufffd \t\ufffd\n\ufffd').text).toBe('')
    expect(cleanHtmlText('<p>&#xfffd; &nbsp; &#65533;</p>').text).toBe('')
    expect(cleanPlainText('报价\ufffd需复核').text).toBe('报价\ufffd需复核')
  })

  it('tidies spaces, blank lines and invisible characters', () => {
    expect(cleanPlainText('  a\t b \r\n\r\n\r\n\r\nc\u200bd\u202e ').text).toBe('a b\n\ncd')
  })

  it('masks bare www addresses and keeps the punctuation after them', () => {
    expect(cleanPlainText('见 www.shop.test/a, 谢谢（http://y.test）').text).toBe('见 [链接：shop.test], 谢谢（[链接：y.test]）')
    expect(cleanPlainText('taoxiaopu.example 续费')).toEqual({ text: 'taoxiaopu.example 续费', linkCount: 0 })
  })
})

describe('locateQuote', () => {
  const paragraphs = ['您好，  我经营一家民宿。', '请在周五下班前提供报价，希望春节前收到。', '陈越']

  it('finds the words whatever the spacing was', () => {
    const range = locateQuote(paragraphs, '好， 我经营')!
    expect(paragraphs[range.paragraph]!.slice(range.start, range.end)).toBe('好，  我经营')
    expect(locateQuote(paragraphs, '请在周五下班前提供报价')).toEqual({ paragraph: 1, start: 0, end: 11 })
  })

  it('marks the first paragraph of a quote that runs over two', () => {
    expect(locateQuote(paragraphs, '希望春节前收到。 陈越')).toEqual({ paragraph: 1, start: 12, end: 20 })
    expect(locateQuote(paragraphs, '没有这句')).toBeNull()
    expect(locateQuote([], '')).toBeNull()
  })

  it('always points at text equal to the quote', () => {
    fc.assert(fc.property(fc.array(fc.string({ unit: fc.constantFrom('a', '好', ' ', '\t', '😀', '。'), minLength: 1, maxLength: 12 }), { maxLength: 6 }), fc.nat(), fc.nat(), (raw, from, size) => {
      const texts = splitMailParagraphs(raw.join('\n'))
      const whole = texts.map(normalizeSpace).join(' ')
      const quote = normalizeSpace(whole.slice(from % (whole.length + 1)).slice(0, size % 12))
      const range = locateQuote(texts, quote)
      if (!quote) expect(range).toBeNull()
      else expect(quote.startsWith(normalizeSpace(texts[range!.paragraph]!.slice(range!.start, range!.end)))).toBe(true)
    }), { numRuns: 400 })
  })
})

describe('detectForeignLanguage', () => {
  it('names the language of foreign mail and says nothing about Chinese', () => {
    expect(detectForeignLanguage('Hi Alex, I edit a small print magazine about clay. Could you let us know by January 5?')).toBe('英文')
    expect(detectForeignLanguage('Bonjour, nous vous remercions pour votre commande et la livraison est prévue.')).toBe('法文')
    expect(detectForeignLanguage('ご注文ありがとうございます。商品を発送しました。')).toBe('日文')
    expect(detectForeignLanguage('안녕하세요 주문해 주셔서 감사합니다')).toBe('韩文')
    expect(detectForeignLanguage('Здравствуйте, спасибо за ваш заказ')).toBe('俄文')
    expect(detectForeignLanguage('您好，附件是 Claude Code 和 VS Code 的安装说明，请查收，有问题随时联系我们。')).toBeNull()
    expect(detectForeignLanguage('您好 [链接：a.test]')).toBeNull()
    expect(detectForeignLanguage('Thanks! [链接：a.test]')).toBeNull()
  })
})

describe('random input', () => {
  const html = fc.array(fc.oneof(
    fc.constantFrom('<', '>', '</', '<!--', '-->', '<script>', '</script>', '<a href="https://a.test/x">', '</a>', '<div style="display:none">', '</div>', '<p hidden>', '<svg>', '&#', '&amp;', '&#x110000;', '"', "'", '=', '<td', 'http://', 'www.'),
    fc.string({ maxLength: 10 }),
  ), { maxLength: 80 }).map((parts) => parts.join(''))

  it('turns anything into plain text without a web address in it', () => {
    fc.assert(fc.property(html, (value) => {
      for (const { text, linkCount } of [cleanHtmlText(value), cleanPlainText(value)]) {
        expect(containsLink(text)).toBe(false)
        expect(linkCount).toBeGreaterThanOrEqual(0)
        expect(text).toBe(text.trim())
      }
      detectForeignLanguage(value)
    }), { numRuns: 600 })
  })

  it('stays quick on input made to be slow', () => {
    const started = performance.now()
    for (const part of ['<', '<svg>', '<a href="https://a.test">', '<div style="', '<p hidden>', '</', '<!--', '&', 'http://', ' \n', '<b title="']) cleanHtmlText(part.repeat(Math.floor(262_144 / part.length)))
    cleanPlainText(')'.repeat(262_144))
    cleanPlainText(`http://a${')'.repeat(262_144)}`)
    detectForeignLanguage('a '.repeat(130_000))
    expect(performance.now() - started).toBeLessThan(10_000)
  })

  it('keeps the number of paragraphs within what one request can carry', () => {
    expect(splitMailParagraphs('a\n'.repeat(3_000)).length).toBe(300)
  })
})
