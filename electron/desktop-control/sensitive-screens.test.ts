import { describe, expect, it } from 'vitest'
import { classifyWebAddress, findSensitiveScreenText } from './sensitive-screens'

describe('findSensitiveScreenText', () => {
  it('finds the words the contract lists, however they are spaced or disguised', () => {
    for (const title of ['微信支付', '收银台', '某行网银', '转账给张三', '添加银行卡', 'Checkout', 'Payment details', 'Online Banking', 'My Wallet', 'Enter CVV', '支 付', '支\u200b付', 'ＰＡＹＭＥＮＴ']) {
      expect(findSensitiveScreenText(title), title).toBe('payment')
    }
    for (const title of ['登录', '登 录 - 进销存', '修改密码', '输入验证码', '口令', '助记词', '导出私钥', 'Password', 'Log in', 'Login - Stock', 'Sign-in', 'signin', 'Seed phrase', 'One-time code']) {
      expect(findSensitiveScreenText(title), title).toBe('password')
    }
  })

  it('leaves ordinary titles alone', () => {
    for (const title of ['出库单 - 进销存', '12 月第 4 周订单.xlsx', '付款单列表', 'Designing a poster', 'Blogging', 'Signing off', '']) {
      expect(findSensitiveScreenText(title), title).toBeNull()
    }
  })
})

describe('classifyWebAddress', () => {
  it('lets ordinary pages through', () => {
    for (const address of ['https://erp.example.com/orders/12', 'erp.example.com/orders', 'http://192.168.1.5:8080/stock', 'localhost:3000/stock']) {
      expect(classifyWebAddress(address), address).toBeNull()
    }
  })

  it('blocks payment, bank and sign-in pages', () => {
    for (const address of ['https://www.alipay.com/x', 'https://cashier.alipay.com', 'mybank.icbc.com.cn', 'https://shop.example.com/checkout?id=1', 'https://shop.example.com/%E6%94%AF%E4%BB%98']) {
      expect(classifyWebAddress(address), address).toBe('payment')
    }
    for (const address of ['https://accounts.google.com/', 'https://erp.example.com/login', 'https://erp.example.com/#/sign-in', 'https://erp.example.com/user_login.aspx']) {
      expect(classifyWebAddress(address), address).toBe('password')
    }
  })

  it('does not take a lookalike host for a known one', () => {
    expect(classifyWebAddress('https://notalipay.com/')).toBeNull()
    expect(classifyWebAddress('https://alipay.com./')).toBe('payment')
  })

  it('blocks browser pages, local files, scripts and anything unreadable', () => {
    for (const address of ['chrome://settings/passwords', 'edge://extensions', 'about:config', 'file:///C:/a.html', 'javascript:alert(1)', 'data:text/html,x', 'https://user:pass@example.com/', '', 'not an address']) {
      expect(classifyWebAddress(address), address).toBe('system')
    }
  })
})
