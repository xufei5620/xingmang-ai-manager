import type { InviteRecord, InviteSummary, QrModules } from '../pages/invite/types'

/** 界面稿 img/iv_qr.svg 里的那张二维码，29×29。 */
export const sampleQr: QrModules = {
  size: 29,
  modules: [
    '11111110100010110110001111111',
    '10000010111011101101001000001',
    '10111010101001111001101011101',
    '10111010011011101100101011101',
    '10111010100100011011001011101',
    '10000010001011000110001000001',
    '11111110101010101010101111111',
    '00000000011111101000100000000',
    '10011111110000001101110010111',
    '00011101100100000001010110110',
    '11010011011000110010010010100',
    '01101000001010001101101001001',
    '10111111011100100000101100001',
    '11001001110111001000101111111',
    '11000111001010010001100110101',
    '00111100010000100010001010101',
    '00011111010001101001100101000',
    '11000100011110111111100010110',
    '11110011110100011101001111001',
    '11001101001111111000010001100',
    '11010011001011011100111111110',
    '00000000110100110000100011000',
    '11111110110000110011101011000',
    '10000010111000010111100010011',
    '10111010101011111011111111010',
    '10111010110101111100000100001',
    '10111010010000010101010110111',
    '10000010001100101000010111101',
    '11111110100011010001111010000',
  ].join(''),
}

const sampleRecords: ReadonlyArray<InviteRecord> = [
  { id: 'l', account: 'l***@example.com', joinedLabel: '12 月 18 日 注册', earned: 18 },
  { id: 'w', account: 'w***@example.com', joinedLabel: '12 月 11 日 注册', earned: 12 },
  { id: 'c', account: 'c***@example.com', joinedLabel: '12 月 2 日 注册', earned: 6 },
]

export const invitedSummary: InviteSummary = {
  code: 'XMAI2026', qr: sampleQr, rebatePercent: 10, invitedCount: 3, availableReward: 12, totalReward: 36, records: null, transferAllOnly: false,
}
export const justJoinedSummary: InviteSummary = { ...invitedSummary, invitedCount: 4, availableReward: 15, totalReward: 39 }
export const nobodyYetSummary: InviteSummary = { ...invitedSummary, invitedCount: 0, availableReward: 0, totalReward: 0 }
/** 历史账号：有邀请记录，只能一次全部转入。 */
export const historySummary: InviteSummary = { ...invitedSummary, records: sampleRecords, transferAllOnly: true }
