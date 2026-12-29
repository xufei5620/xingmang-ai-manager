import { createHash } from 'node:crypto'

/**
 * 发过的画图技能文件的摘要（文件按 LF 换行、UTF-8 算 SHA-256），按时间先后排，行尾是日期和提交号。
 *
 * 0.1.30 起装技能时在文件夹里记一份清单（.xingmang-managed.json），升级靠它认「这个文件还是我们装进去的样子」。
 * 没有清单的文件夹只能靠这张表认：0.1.28、0.1.29 装的，从别处拷来而清单没跟着的，清单被删掉的。以前表里只有
 * 0.1.28 那一版，别的版本对不上，就被当成「客户改过」整个留着不动：说明里还写着早就删掉的分组名，旧名的那份也
 * 收不掉，Codex 里新旧两个画图技能并排（「星芒画图 skill 优化需求」A3）。
 *
 * 现在装的都有清单。这张表只管没有清单的旧文件夹，含分站前 0.2.26、0.2.27 原样的画图工具。
 */
const SHIPPED_SKILL_FILE_DIGESTS: Record<string, readonly string[]> = {
  'SKILL.md': [
    'b950e78089aa6c35a86c1b71c7c55e96e0a54cc29aa1c3b48d139e1999f77db8', // 09-02 0.1.28 0a42790e
    'cefa9aa8c7f98a8b046c9769035fcc9f0bfedbbd2d0fc18db69d508426a5c04a', // 09-03 0.1.30 266f5e8b
    '9f46f3bc3218275ef3a40d0c42d4362873eab2136069f75d30aecc2d0321a8f7', // 09-30 d3a38d1a
    '46c89425aaba8c6c3d9b00d92dfa815f0dbae061dcca20d8894be47a15d02d1f', // 10-13 01765ea4
    '294c8cdab4174ee6119408f25817248aa903d709c085efc6f2c17c8117cbe8b1', // 10-16 79f82b15
    'e09704be13577579f05a6a3cdcec740efbebe2ad12db22e4c0df2155e17c507f', // 10-22 f1de801d
    '9b202cc1206685c4036a31ee89c7ba4bc203f1a990bc3aeeaf92caeaa5662043', // 11-12 47f70995
    '72c03fa7de729e2e37d6f51e09925801a64c665456e888f52706424c635316f2', // 11-12 6f393bcf
    '2383a135ccfdeefb7a86cbc1baa3d52f768be98cbee80f8e925436d9ac0fbd24', // 11-26 57085c68
    '6544ea32d7b997fd05a626d469b070bbbf6a63a4ec6d5cb6a41a1bd9978610c5', // 11-26 19118337
    'd99a566266f77a5a31c34add36522735be9e39df76d0feca1a64f1a06b22bedf', // 11-27 752944ca
    '617d2d71b44a8b8c0d15b6564a3da9d3c92c4a42d5b614007d2ac5b5f67abd42', // 11-27 27bb8662
  ],
  'references.md': [
    '02d7c44693f21073aa8590a104e6b80f49c3ae435284a841319910feeefcf831', // 09-02 0.1.28 0a42790e
    '3f12285017c8300cf8ac5a11eb16db006f87d0c00066b1cf723700b5b675926b', // 09-03 0.1.30 266f5e8b
    '874dc6e576a85fbf4f389de68fa2cc983945e2d1947345cd9bf824acc4e404d1', // 10-13 01765ea4
    'cb6ba55533eb5278c5d6fd860072f8d9645b3876c42934ab0d74264567616a3f', // 10-16 79f82b15
    'aa4e75ec985cd9c43d97c3c78abf24deff8675ea6e3f0aae25f706746592de4f', // 11-12 47f70995
    '1f489848336c1a0dc6ffdc10703075234361e5fb1e917fcfc1bc335c6135fc7b', // 11-12 6f393bcf
    '11f38849047f7dd002a54ac2ae113729c768adf9e51be5a5c3c7212088b3606f', // 11-26 57085c68
    'b84ef8e575c744b863a9e30c22b9744c4614381b6895b3e06237c27efdf571f6', // 11-27 752944ca
  ],
  'scripts/generate.mjs': [
    '0d0ad10b80bddbc4f5b2fc668c00af773a70f3b97649181204a4e12f4080aef8', // 09-02 0.1.28 0a42790e
    '5e67c4ff64795a38b11bb488df7f0c11c6ad62547ff8e0153bce4a60c0602e75', // 09-03 0.1.30 266f5e8b
    '77b2376ed5c0d7d46fa085ae2a2fa35a9ab0db833a49181131f357ee53690592', // 10-13 01765ea4
    '77fc545a71d387b7805d8096633fe662071f6020be2ebfd67afe389a26776a4d', // 10-16 79f82b15
    'c1fe5be90eae364193035df9982eb4da91db9e8d0421a1d2a68a801c9883740e', // 11-12 47f70995
    'f406afde758f1aa6af9f284a5ec25c5ec1340fc5d5cf5691e4e7d18d5495469e', // 11-12 6f393bcf
    '9dde6d20c4d385fca27dafaed0f82006f8781a47ec40f8569c2812a1076e96e2', // 11-20 de22407f
    'd4bebbfc44b7cbe9401f50320944c6bb4c4c495f441f102aba3b16da431a4053', // 11-26 57085c68
    '2a1b3634e975fb5d010ca063ff91f82960702f6533aec20e6509ec70ff3c09ff', // 11-27 752944ca
  ],
  'scripts/image-preview.mjs': [
    '532fc6549a115fd38cab5f87675eeab6089f9c2d9748229691e6b58ab6a34e70', // 11-26 57085c68
  ],
  'scripts/mcp-server.mjs': [
    'fd8bf98785b756757e5bf0ca9a855d38051dd15d6cae6d559265fbf7b110572d', // 09-30 d3a38d1a
    '880b64835c370ce452731342354d7fe6fa81477be83b1839c1a6b43427018432', // 10-06 84e9447a
    'f98c8999dcd98a71644cef18d8dd96d30820027f85578f1a24a6d204a6b9c705', // 10-06 561bd011
    '1a0acfb71ae04052832b70e59cac2f5c76c50b110446d93e775b286374ff44e5', // 10-13 01765ea4
    'bf0c103a3a3e78b220e98f65414155bce760f125c666355ea7cbb29889c687d4', // 10-20 b6a8bba3
    '55440095dc0226179d0c975d4650e82e82fffffd00364807754843419af0e095', // 11-12 47f70995
    '3526ef14d6954a846ec433804cfa213f080d0a04e91a194d6fa4fd72ac71c9d0', // 11-12 6f393bcf
    'bbdddfb9994720d197d387f725ce2f65bbea8133a783d469ecbaea6b9b7208c1', // 11-20 de22407f
    '2835ee6df55f2b70eb7d062052154d509a3475f1923171f891f0c21fe339fbe6', // 11-26 57085c68
    'ea6044b4b467dc403b407fb41adaaac46a23e5065c885214b86864dc0fd1f034', // 11-26 19118337
    '973beb2ec37715d6ff126173f717c76d780d339e1b1f971f763339b4fa3733ce', // 11-27 752944ca
    '92e9eb86479e1f2657ecde6791308a521b69a8332df3dcafa8855abcd0f80655', // 11-27 27bb8662
    '00bc33e240892a79fe96127a2190343f0636b46a38500e4f70c457712fe95f62', // 12-02 0.2.26 f65ac090
    '8ae0541bf8fb5944896f08f2d086b273ffd094e3ff55f922621c3034102a2ef7', // 12-13 0.2.27 94ba50ac
  ],
}

export function xingmangAiSkillFileDigest(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

/**
 * 这个文件是不是某一版发出去时的原样。key 用正斜杠（'scripts/generate.mjs'）。
 *
 * 换行只差 CRLF 的也算原样：那是被别的工具转存过换行，内容一个字没动。SKILL.md 另认一种：10-22 改名以后，
 * 装进旧名文件夹的那份 name 一行写的是旧名（见 bundledSkillContentFor），renamed 给了新旧两个名字时，把那一行
 * 换回新名再比。别的差别一律算客户改过。
 */
export function isShippedXingmangAiSkillFile(
  key: string,
  content: string,
  renamed?: { from: string; to: string },
): boolean {
  const shipped = SHIPPED_SKILL_FILE_DIGESTS[key]
  if (!shipped) return false
  const unix = content.replace(/\r\n/g, '\n')
  const forms = [unix]
  if (key === 'SKILL.md' && renamed) {
    const lines = unix.split('\n')
    const index = lines.indexOf(`name: ${renamed.from}`)
    if (index !== -1) {
      lines[index] = `name: ${renamed.to}`
      forms.push(lines.join('\n'))
    }
  }
  return forms.some((form) => shipped.includes(xingmangAiSkillFileDigest(form)))
}
