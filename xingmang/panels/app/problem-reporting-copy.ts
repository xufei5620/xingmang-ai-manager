const privacyExclusions = '不含对话、文件、账号和 API Key'

/** 第一次打开时说的那一句。要跟下面的原文对得上，改一处就两处一起改。 */
export const problemReportingBrief = `出错时自动发送错误报告，${privacyExclusions}`

/** 原文，在「设置 › 数据隐私」里。 */
export const problemReportingExplanation = `两项都打开时，星芒才会在出错时自动发送问题编号和检查结果，方便我们尽快修好。报告还会说明哪一步没成、日期和次数、星芒版本和系统。此时每天的匿名使用统计也会带上问题编号和次数。${privacyExclusions}。`

export const problemReportingUnavailable = `设置恢复前不会发送问题编号和检查结果。错误报告和匿名使用统计均${privacyExclusions}。`
