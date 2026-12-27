const rule = '='.repeat(80)
const permission = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.`

interface Sample {
  title: string
  license: string
  source: string
  text?: string
}

const samples: ReadonlyArray<Sample> = [
  { title: 'Electron 45.7.0', license: 'MIT', source: 'https://github.com/electron/electron', text: 'Copyright (c) Electron contributors' },
  { title: '@fontsource-variable/inter 5.3.2', license: 'OFL-1.1', source: 'https://github.com/fontsource/font-files' },
  { title: '@fontsource-variable/noto-sans-sc 5.3.2', license: 'OFL-1.1', source: 'https://github.com/fontsource/font-files' },
  { title: '@xyflow/react 12.11.3', license: 'MIT', source: 'https://github.com/xyflow/xyflow' },
  { title: 'mediabunny 1.61.4', license: 'MPL-2.0', source: 'https://github.com/Vanilagy/mediabunny' },
  { title: 'react 19.2.8', license: 'MIT', source: 'https://github.com/facebook/react', text: `Copyright (c) Meta Platforms, Inc. and affiliates.\n\n${permission}` },
  { title: 'react-dom 19.2.8', license: 'MIT', source: 'https://github.com/facebook/react' },
]

/** 跟出包时生成的 THIRD-PARTY-NOTICES.txt 同一个格式，只放几条。 */
export const sampleNotices = `第三方组件许可清单\n\n${samples.map(({ title, license, source, text }) => `${rule}\n${title}\nLicense: ${license}\nSource: ${source}\n${text ? `\n${text}\n` : ''}`).join('\n')}\n${rule}\n`
