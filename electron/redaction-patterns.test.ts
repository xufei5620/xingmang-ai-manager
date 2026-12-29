import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { redactCommandText } from './command-runner'
import { redactCrashText } from './crash-report'
import { redactDiagnosticText } from './diagnostics'
import {
  credentialArgumentValues,
  isSecretFree,
  isSensitiveFieldName,
  maskEmailAddresses,
  redactSecretFields,
  redactSecretPatterns,
  redactSecretQueryParameters,
  redactSecretShapes,
} from './redaction-patterns'
import { redactStartupSecrets } from './startup-log'

// Every value below is invented for the test: the prefixes match the vendor
// formats, the bodies are filler that no vendor ever issued.
const fakeGoogleKey = `AIza${'Fake0Test1Value2Filler3Xy'.padEnd(35, 'z')}`
const fakeGrokKey = `xai-${'FakeGrokTestValueFillerOnly0123456789'}`
const fakeRelayKey = 'sk-fake-relay-test-value'
// Built at run time so no whole token sits in the source for a scanner to flag.
const fakeJwt = [
  Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url'),
  Buffer.from('{"sub":"fake-test-user","exp":1}').toString('base64url'),
  'fake-signature_filler-0123',
].join('.')
const fakeAwsKeyId = `AKIA${'FAKE0TEST1FILLER'}`
const fakeAwsTemporaryKeyId = `ASIA${'FAKE0TEST1FILLER'}`
const fakeAliyunKeyId = `LTAI${'Fake0Test1Filler2345'}`
const fakeTencentKeyId = `AKID${'Fake0Test1Filler2Only3Value4567'.padEnd(32, 'z')}`

describe('redactSecretShapes', () => {
  it('redacts a Google API key wherever it appears', () => {
    expect(fakeGoogleKey).toHaveLength(39)
    expect(redactSecretShapes(`gemini failed with ${fakeGoogleKey}.`)).toBe('gemini failed with [REDACTED].')
    expect(redactSecretShapes(`key:${fakeGoogleKey}-`)).toBe('key:[REDACTED]')
  })

  it('redacts a Grok key but leaves the npm package name readable', () => {
    expect(redactSecretShapes(`grok rejected ${fakeGrokKey}`)).toBe('grok rejected [REDACTED]')
    expect(redactSecretShapes('npm install -g @xai-official/grok')).toBe('npm install -g @xai-official/grok')
  })

  it('keeps the existing Bearer and sk- rules, now case-insensitive for sk- everywhere', () => {
    expect(redactSecretShapes(`Authorization: Bearer ${fakeRelayKey}`)).toBe('Authorization: Bearer [REDACTED]')
    expect(redactSecretShapes(`SK-FAKE-UPPER-VALUE`)).toBe('[REDACTED]')
  })

  it('redacts credentials pasted into a Git source URL but keeps the host readable', () => {
    expect(redactSecretShapes('git clone https://fake-user:fake-pass-value@git.example.invalid/acme/demo.git failed'))
      .toBe('git clone https://[REDACTED]@git.example.invalid/acme/demo.git failed')
    expect(redactSecretShapes('git+https://fake-token-only@git.example.invalid/acme/demo'))
      .toBe('git+https://[REDACTED]@git.example.invalid/acme/demo')
    expect(redactSecretShapes('ssh://oauth2:fake-pass-value@git.example.invalid/acme'))
      .toBe('ssh://[REDACTED]@git.example.invalid/acme')
    expect(redactSecretShapes('ssh://git@github.com/acme/demo.git')).toBe('ssh://git@github.com/acme/demo.git')
    expect(redactSecretShapes('https://registry.npmjs.org/@xai-official/grok')).toBe('https://registry.npmjs.org/@xai-official/grok')
  })

  // The scheme may start after a `-`, `.` or `+` in front of it, as `\b` let it
  // before; what stands in front stays in the text.
  it('redacts a URL password whose scheme follows a dash, dot or plus in the text', () => {
    expect(redactSecretShapes('remote:-ssh://fake-user:fake-pass-value@git.example.invalid/acme'))
      .toBe('remote:-ssh://[REDACTED]@git.example.invalid/acme')
    expect(redactSecretShapes('x.git+ssh://fake-user:fake-pass-value@git.example.invalid'))
      .toBe('x.git+ssh://[REDACTED]@git.example.invalid')
    expect(redactSecretShapes('1.FTP://fake-user:fake-pass-value@ftp.example.invalid'))
      .toBe('1.FTP://[REDACTED]@ftp.example.invalid')
  })

  // Every letter after a `-`, `.` or `+` could start a scheme. Before, each one
  // read the rest of the run again looking for `://`, which took seconds here.
  it('scans a long run of letters, digits, dashes and dots in linear time', () => {
    const runs = ['ab-c.d+9'.repeat(10_000), `-${'eyJabcdefghijklmnop-'.repeat(10_000)}`]
    const started = performance.now()
    for (const run of runs) {
      expect(redactSecretShapes(run)).toBe(run)
      expect(redactSecretShapes(`${run}ssh://fake-user:fake-pass-value`)).toBe(`${run}ssh://fake-user:fake-pass-value`)
      expect(redactSecretShapes(`${run}ssh://fake-user:fake-pass-value@git.example.invalid`))
        .toBe(`${run}ssh://[REDACTED]@git.example.invalid`)
    }
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it('redacts GitHub and GitLab access tokens wherever they appear', () => {
    const classic = `ghp_${'FakeClassicTokenFiller0123'}`
    const fineGrained = `github_pat_${'Fake_Fine_Grained_Filler_0123'}`
    const gitlab = `glpat-${'Fake-GitLab-Filler-012345'}`
    expect(redactSecretShapes(`remote rejected ${classic} ${fineGrained} ${gitlab}`))
      .toBe('remote rejected [REDACTED] [REDACTED] [REDACTED]')
    expect(redactSecretShapes('ghp_short github_pat_short')).toBe('ghp_short github_pat_short')
  })

  // Why this is safe to widen: the rule only ever adds redaction, and the BEGIN
  // and END lines are kept so a reader still sees that a key was there.
  it('redacts a PEM private key block, each block on its own, and one cut off before its END line', () => {
    const block = (label: string, body: string) => `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----`
    const text = `cat ~/.ssh/id_ed25519\n${block('OPENSSH PRIVATE KEY', 'b3BlbnNzaC1rZXktdjEAAAAA\nfake-openssh-body')}\nand ${block('RSA PRIVATE KEY', 'MIIEfake-rsa-body')}\n${block('PUBLIC KEY', 'MFkwfake-public')}`
    expect(redactSecretShapes(text))
      .toBe(`cat ~/.ssh/id_ed25519\n${block('OPENSSH PRIVATE KEY', '[REDACTED]')}\nand ${block('RSA PRIVATE KEY', '[REDACTED]')}\n${block('PUBLIC KEY', 'MFkwfake-public')}`)
    expect(redactSecretShapes('-----BEGIN EC PRIVATE KEY-----\r\nfake-ec-body\r\n-----END EC PRIVATE KEY-----\r\n'))
      .toBe('-----BEGIN EC PRIVATE KEY-----\n[REDACTED]\n-----END EC PRIVATE KEY-----\r\n')
    expect(redactSecretShapes('-----BEGIN PGP PRIVATE KEY BLOCK-----\nfake-pgp-body cut off here'))
      .toBe('-----BEGIN PGP PRIVATE KEY BLOCK-----\n[REDACTED]')
  })

  // The END line of another block does not close a key that was cut off: the
  // RSA material between the two BEGIN lines is still key material.
  it('hides a cut-off private key to the end even when another block ends further down', () => {
    const text = '-----BEGIN RSA PRIVATE KEY-----\nMIIEfake-rsa-cut-off\n-----BEGIN OPENSSH PRIVATE KEY-----\nfake-openssh-body\n-----END OPENSSH PRIVATE KEY-----\nafter'
    expect(redactSecretShapes(text)).toBe('-----BEGIN RSA PRIVATE KEY-----\n[REDACTED]')
  })

  // One forward scan: the earlier regex searched for the END line again from
  // every BEGIN line, which is quadratic once a log quotes a key file many times
  // (20 000 cut-off BEGIN lines took it about ten seconds).
  it('hides thousands of key blocks in one pass', () => {
    const body = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo='.repeat(12)
    const cutOff = Array.from({ length: 20_000 }, () => `-----BEGIN RSA PRIVATE KEY-----\n${body}`).join('\n')
    const complete = Array.from({ length: 2_000 }, (_, index) => `-----BEGIN EC PRIVATE KEY-----\n${body}\n-----END EC PRIVATE KEY-----\nline ${index}`).join('\n')
    const started = performance.now()
    expect(redactSecretShapes(cutOff)).toBe('-----BEGIN RSA PRIVATE KEY-----\n[REDACTED]')
    expect(redactSecretShapes(complete)).toBe(Array.from({ length: 2_000 }, (_, index) => `-----BEGIN EC PRIVATE KEY-----\n[REDACTED]\n-----END EC PRIVATE KEY-----\nline ${index}`).join('\n'))
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  // Chat history hides the same shapes under its own wording. Every rule takes
  // the caller's text, the URL rules keep what stands in front of it, and a `$`
  // in it is not read as a replacement pattern.
  it('puts the caller\'s replacement text, taken literally, where every shape was', () => {
    const classic = `ghp_${'FakeClassicTokenFiller0123'}`
    const text = [
      `Bearer ${fakeRelayKey}`,
      `grok ${fakeGrokKey} gemini ${fakeGoogleKey} ${classic}`,
      'https://fake-user:fake-pass-value@git.example.invalid/acme',
      'ssh://oauth2:fake-pass-value@git.example.invalid/acme',
      `login ${fakeJwt} ${fakeAwsKeyId}`,
      '-----BEGIN RSA PRIVATE KEY-----\nfake-rsa-body\n-----END RSA PRIVATE KEY-----',
    ].join('\n')
    const expected = [
      'Bearer <$1 $& $$>',
      'grok <$1 $& $$> gemini <$1 $& $$> <$1 $& $$>',
      'https://<$1 $& $$>@git.example.invalid/acme',
      'ssh://<$1 $& $$>@git.example.invalid/acme',
      'login <$1 $& $$> <$1 $& $$>',
      '-----BEGIN RSA PRIVATE KEY-----\n<$1 $& $$>\n-----END RSA PRIVATE KEY-----',
    ].join('\n')
    expect(redactSecretShapes(text, '<$1 $& $$>')).toBe(expected)
    expect(redactSecretShapes(text)).toBe(expected.replaceAll('<$1 $& $$>', '[REDACTED]'))
  })

  // The `sk-` rule ended on `\b`, which stops short of a key ending in `-`:
  // the dash stayed readable after the replacement, and a body of fewer than
  // six letters and digits padded out with dashes was not hidden at all.
  it('redacts an sk- key through its trailing dashes', () => {
    expect(redactSecretShapes(`rejected ${fakeRelayKey}- here`)).toBe('rejected [REDACTED] here')
    expect(redactSecretShapes(`"${fakeRelayKey}--"`)).toBe('"[REDACTED]"')
    expect(redactSecretShapes('sk-fake---.')).toBe('[REDACTED].')
    expect(redactSecretPatterns(`relay key ${fakeRelayKey}-`)).toBe('relay key [REDACTED]')
  })

  it('does not treat short look-alikes as keys', () => {
    expect(redactSecretShapes('AIzaShort and xai-short and desk-toolbar')).toBe('AIzaShort and xai-short and desk-toolbar')
  })

  // A website login token Codex reads out of a browser profile or a CLI cache
  // goes to the phone (#1407 P2-4). Why this is safe to widen: it only adds
  // redaction, and nothing but a JSON header encodes to `eyJ` followed by two
  // more dotted segments.
  it('redacts a JWT wherever it appears', () => {
    expect(fakeJwt.startsWith('eyJ')).toBe(true)
    expect(redactSecretShapes(`cached login ${fakeJwt}, expires soon`)).toBe('cached login [REDACTED], expires soon')
    expect(redactSecretShapes(`{"session":"${fakeJwt}"}`)).toBe('{"session":"[REDACTED]"}')
    expect(redactSecretShapes(`https://app.example.invalid/callback#id=${fakeJwt}&state=1`))
      .toBe('https://app.example.invalid/callback#id=[REDACTED]&state=1')
    expect(redactSecretShapes(`Authorization: Bearer ${fakeJwt}`)).toBe('Authorization: Bearer [REDACTED]')
  })

  it('leaves base64 that is not a whole JWT readable', () => {
    const header = Buffer.from('{"alg":"HS256"}').toString('base64url')
    for (const text of [
      `${header}.only-two-segments`,
      `${header}..empty-payload`,
      'eyJshort.a.b',
      `prefix${header}.payload.signature`,
    ]) {
      expect(redactSecretShapes(text)).toBe(text)
    }
  })

  // Only the first `eyJ` of a base64url run may start a match. A `\b` in front
  // would let every `-eyJ` start one and read the rest of the run again; the
  // `_` keeps the URL userinfo rule's own scans short, so this times the JWT
  // rule alone.
  it('scans a long base64url run full of eyJ in linear time', () => {
    const run = `-${'eyJabcdefghijklmnop_-'.repeat(200_000)}`
    const started = performance.now()
    expect(redactSecretShapes(run)).toBe(run)
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it('redacts AWS, Alibaba Cloud and Tencent Cloud access key IDs', () => {
    expect(fakeAwsKeyId).toHaveLength(20)
    expect(fakeTencentKeyId).toHaveLength(36)
    expect(redactSecretShapes(`aws_access_key_id = ${fakeAwsKeyId}\naws_access_key_id=${fakeAwsTemporaryKeyId}`))
      .toBe('aws_access_key_id = [REDACTED]\naws_access_key_id=[REDACTED]')
    expect(redactSecretShapes(`{"AccessKeyId":"${fakeAliyunKeyId}","SecretId":"${fakeTencentKeyId}"}`))
      .toBe('{"AccessKeyId":"[REDACTED]","SecretId":"[REDACTED]"}')
  })

  it('leaves words and URLs that only start like a cloud key ID readable', () => {
    for (const text of [
      'AKIA alone, AKIAFAKESHORT, ASIA-Pacific region, LTAIshort',
      `${fakeAwsKeyId}X`,
      'X-Amz-Credential=AKIA%2F20261018%2Fus-east-1%2Fs3%2Faws4_request',
    ]) {
      expect(redactSecretShapes(text)).toBe(text)
    }
  })
})

describe('redactSecretFields', () => {
  // A quoted value ends at the quote that closes it, not at the first quote
  // in it: an escaped quote used to stop every field rule, and the rest of a
  // password that held a `"` stayed in the log and the feedback export.
  it('hides the whole quoted value when it carries an escaped quote', () => {
    expect(redactSecretFields('{"password":"abc\\"defghij"}')).toBe('{"password":"[REDACTED]"}')
    expect(redactSecretFields("{'password': 'abc\\'defghij'}")).toBe("{'password': '[REDACTED]'}")
    expect(redactSecretFields('password="abc\\"defghij" user=alice')).toBe('password=[REDACTED] user=alice')
    expect(redactSecretFields("token='abc\\'defghij' user=alice")).toBe('token=[REDACTED] user=alice')
    expect(redactSecretFields('{"password":"{\\"a\\":\\"defghij\\"}","user":"alice"}'))
      .toBe('{"password":"[REDACTED]","user":"alice"}')
  })

  it('hides the whole value when it holds both kinds of quote', () => {
    expect(redactSecretFields('{"password":"it\'s \\"defghij\\"","user":"alice"}')).toBe('{"password":"[REDACTED]","user":"alice"}')
    expect(redactSecretFields("{'password': 'it\\'s \"defghij\"', 'user': 'alice'}")).toBe("{'password': '[REDACTED]', 'user': 'alice'}")
  })

  it('ends a quoted value at an escaped backslash before its closing quote', () => {
    expect(redactSecretFields('{"password":"abc\\\\","user":"alice"}')).toBe('{"password":"[REDACTED]","user":"alice"}')
    expect(redactSecretFields("{'token': 'abc\\\\', 'user': 'alice'}")).toBe("{'token': '[REDACTED]', 'user': 'alice'}")
  })

  // Why this hides nothing the old rule hid: every rule still runs as it did,
  // and the rest of an escaped value is hidden only after all of them, up to a
  // quote that ends a value. A backslash that is not an escape finds no such
  // quote before the next field, so nothing more is hidden.
  it('still hides the next field when a backslash before a quote is not an escape', () => {
    expect(redactSecretFields('password="C:\\fake\\" token="plain-fake-next"')).toBe('password=[REDACTED] token=[REDACTED]')
    expect(redactSecretFields("password='C:\\fake\\' token='plain-fake-next'")).toBe('password=[REDACTED] token=[REDACTED]')
    expect(redactSecretFields('{"password":"a\\"token":"plain-fake-next"}')).toBe('{"password":"[REDACTED]"token":"[REDACTED]"}')
    expect(redactSecretFields('{"password": "C:\\fake\\"}')).toBe('{"password": "[REDACTED]"}')
    expect(redactSecretFields('password="C:\\fake\\" token=" plain-fake-next"')).toBe('password=[REDACTED] token=[REDACTED]')
  })

  // In each of these a later rule starts inside the rest of the escaped value
  // and runs past its closing quote. A field rule that read on past the
  // escaped quote itself swallowed that start and showed the tail; hiding
  // the rest last leaves those rules their whole match.
  it('leaves a later rule its whole match when it starts inside the rest of an escaped value', () => {
    expect(redactSecretPatterns('password="a\\" token=\'plain fake" tail\'')).toBe('password=[REDACTED] token=[REDACTED]')
    expect(redactSecretPatterns('password="a\\" token=plain-fake")tail')).toBe('password=[REDACTED] token=[REDACTED]')
    expect(redactSecretPatterns('password="a\\" ?key=plain-fake",tail')).toBe('password=[REDACTED] ?key=[REDACTED]')
    expect(redactSecretPatterns("{'token': 'x \"password\":\"\\\"plain-fake' tail\"}")).toBe("{'token': '[REDACTED]' tail\"}")
    expect(redactSecretPatterns('secret="x \'token\': \'\\\'plain-fake" tail\'')).toBe("secret=[REDACTED] tail'")
    expect(redactCrashText("{'password': 'a\\'C:\\Users\\plain-fake' tail}", '')).toBe("{'password': [REDACTED]C:\\Users\\%USER%")
  })

  // The rest of a value is read up to the next quote or the next mark, so a
  // run of fields whose values hold escaped quotes is read once.
  it('scans many fields with escaped quotes in linear time', () => {
    const started = performance.now()
    expect(redactSecretFields('"password":"\\" '.repeat(20_000))).toBe('"password":"[REDACTED]" '.repeat(20_000))
    expect(redactSecretFields("token='\\' ".repeat(20_000))).toBe('token=[REDACTED] '.repeat(20_000))
    expect(redactSecretFields('{"token":"\\"'.repeat(20_000))).toBe('{"token":"[REDACTED]"'.repeat(20_000))
    expect(redactSecretFields(`password="${'\\" '.repeat(40_000)}`)).toMatch(/^password=\[REDACTED\] /)
    expect(redactSecretFields(`password="${'\\'.repeat(80_000)}x"`)).toBe('password=[REDACTED]')
    expect(redactSecretFields(`password="${'\\'.repeat(80_001)}" tail" end`)).toBe('password=[REDACTED] end')
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it('redacts a two-step login flow token in JSON and key=value form', () => {
    const text = redactSecretFields('{"flow_token":"test-flow-abc"} flow_token=test-flow-abc flowToken: test-flow-abc')
    expect(text).not.toContain('test-flow-abc')
  })
  it('redacts the x-api-key and x-goog-api-key request headers', () => {
    expect(redactSecretFields('x-api-key: plain-fake-value')).toBe('x-api-key: [REDACTED]')
    expect(redactSecretFields('X-Goog-Api-Key: plain-fake-value')).toBe('X-Goog-Api-Key: [REDACTED]')
    expect(redactSecretFields('{"x-api-key":"plain-fake-value"}')).toBe('{"x-api-key":"[REDACTED]"}')
  })

  it('redacts credential flags on a command line in both the spaced and the = spelling', () => {
    expect(redactSecretFields('npx -y some-server --token plain-fake-a --api-key plain-fake-b --key=plain-fake-c'))
      .toBe('npx -y some-server --token [REDACTED] --api-key [REDACTED] --key=[REDACTED]')
    expect(redactSecretFields('server -key plain-fake-a --GitHub-Token "plain fake b" --client_secret=\'plain fake c\''))
      .toBe('server -key [REDACTED] --GitHub-Token [REDACTED] --client_secret=[REDACTED]')
    // `claude mcp list` prints each server as `<name>: <command> <args> - <state>`.
    expect(redactSecretFields('demo: npx some-server --auth plain-fake-a - ✗ Failed to connect'))
      .toBe('demo: npx some-server --auth [REDACTED] - ✗ Failed to connect')
  })

  it('leaves flags that only mention a credential word, and flags followed by another flag, readable', () => {
    for (const text of [
      'codex mcp add demo --url https://mcp.example.invalid --bearer-token-env-var DEMO_TOKEN',
      'electron --password-store=basic',
      'server --auth --verbose',
      "error: unexpected argument '--token' found",
      'npm install --keyboard-layout us',
    ]) {
      expect(redactSecretFields(text)).toBe(text)
    }
  })

  // A child that echoes its command line back quotes an argument the way a
  // shell or JSON does, with a quote inside it escaped. The flag rule read the
  // value to that quote and left the rest of the token in the log.
  it('hides the whole quoted value of a credential flag when it carries an escaped quote', () => {
    expect(redactSecretFields('npx srv --token "abc\\"defghij"')).toBe('npx srv --token [REDACTED]')
    expect(redactSecretFields('npx srv --token "abc\\"defghij" --verbose')).toBe('npx srv --token [REDACTED] --verbose')
    expect(redactSecretFields('npx srv --auth="a\\\\\\"bc\\"defghij"\nnext')).toBe('npx srv --auth=[REDACTED]\nnext')
    expect(redactSecretFields("npx srv --client_secret 'abc\\'defghij' --verbose")).toBe("npx srv --client_secret [REDACTED] --verbose")
    expect(redactSecretFields('npx srv -key "a\\"b\'c\\"defghij" --verbose')).toBe('npx srv -key [REDACTED] --verbose')
  })

  // `--token=` is a `token=` field as well, whose unquoted value stops at the
  // first space in the rest of the flag's value.
  it('hides the whole escaped value of a flag whose name is also a field name', () => {
    expect(redactSecretFields('npx srv --token="abc\\"def ghij" --verbose')).toBe('npx srv --token=[REDACTED] --verbose')
    expect(redactSecretFields("npx srv --password='abc\\'def ghij'")).toBe('npx srv --password=[REDACTED]')
    expect(redactSecretFields('npx srv --api-key="abc\\"def,ghij" --verbose')).toBe('npx srv --api-key=[REDACTED] --verbose')
  })

  // A backslash that is not an escape (a Windows path printed as is) leaves
  // the flag's mark with no quote closing the value: everything after it was
  // already read by the rules that followed, as before.
  it('still hides the next flag or field when a backslash before a flag value\'s quote is not an escape', () => {
    expect(redactSecretFields('--token "C:\\fake\\" --key "plain-fake-next"')).toBe('--token [REDACTED] --key [REDACTED]')
    expect(redactSecretFields('--token "C:\\fake\\" password="plain-fake-next"')).toBe('--token [REDACTED] password=[REDACTED]')
    expect(redactSecretFields("--token 'C:\\fake\\' --key 'plain-fake-next'")).toBe('--token [REDACTED] --key [REDACTED]')
    expect(redactSecretFields('--token "C:\\fake\\"x plain-fake-arg')).toBe('--token [REDACTED]x plain-fake-arg')
  })

  // The flag rule runs before the field rules, so a flag inside the rest of a
  // field's value leaves its mark in there. The field's mark still reads to
  // the field's own closing quote.
  it('hides the rest of a field value that holds a flag with an escaped quote', () => {
    expect(redactSecretFields('password="a\\" plain-fake-rest --token "b\\" c" tail')).toBe('password=[REDACTED] tail')
    expect(redactSecretFields("token='a\\' plain-fake-rest --key 'b\\' c' tail")).toBe('token=[REDACTED] tail')
  })

  it('scans many credential flag values with escaped quotes in linear time', () => {
    const started = performance.now()
    expect(redactSecretFields('--token "\\" '.repeat(20_000))).toBe('--token [REDACTED] '.repeat(20_000))
    expect(redactSecretFields("--key '\\' ".repeat(20_000))).toBe('--key [REDACTED] '.repeat(20_000))
    expect(redactSecretFields(`password="\\" ${'--token "\\" '.repeat(20_000)}`)).toBe(`password=[REDACTED] ${'--token [REDACTED] '.repeat(20_000)}`)
    expect(redactSecretFields('password="\\" --token "\\" '.repeat(20_000))).toBe('password=[REDACTED] --token [REDACTED] '.repeat(20_000))
    expect(redactSecretFields(`--token "${'\\'.repeat(80_000)}x"`)).toBe('--token [REDACTED]')
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it('redacts the credential of a non-Bearer Authorization header, not just its scheme', () => {
    expect(redactSecretFields('--header Authorization: Basic cGxhaW4tZmFrZTp2YWx1ZQ==')).toBe('--header Authorization: [REDACTED]')
    expect(redactSecretFields('authorization=Token plain-fake-value')).toBe('authorization=[REDACTED]')
    expect(redactSecretPatterns(`Authorization: Bearer ${fakeRelayKey}`)).not.toContain(fakeRelayKey)
  })

  it('redacts cookie and credential values in every spelling the crash reporter already hid', () => {
    expect(redactSecretFields('cookie=plain-fake-a credential: plain-fake-b'))
      .toBe('cookie=[REDACTED] credential: [REDACTED]')
    expect(redactSecretFields('{"refresh_cookie":"plain-fake-a","credentials":"plain-fake-b"}'))
      .toBe('{"refresh_cookie":"[REDACTED]","credentials":"[REDACTED]"}')
    expect(redactSecretFields("{'cookies': 'plain-fake-a', 'credential': 'plain-fake-b'}"))
      .toBe("{'cookies': '[REDACTED]', 'credential': '[REDACTED]'}")
  })

  it('redacts every pair of a Cookie header but leaves Set-Cookie flags and the sentence readable', () => {
    expect(redactSecretFields('Cookie: session=plain-fake-a; refresh=plain-fake-b'))
      .toBe('Cookie: [REDACTED]')
    expect(redactSecretFields('Set-Cookie: sid=plain-fake-a; Path=/; HttpOnly; Secure'))
      .toBe('Set-Cookie: [REDACTED]; HttpOnly; Secure')
    expect(redactSecretFields('cookie=plain-fake-a; then the request failed'))
      .toBe('cookie=[REDACTED]; then the request failed')
  })

  // A cookie name may stand inside the value in front of it. It still starts a
  // match there, and one that ends its run still takes the pairs after it.
  it('redacts a Cookie header whose name stands inside another value', () => {
    expect(redactSecretFields('trace=cookie=plain-fake-a; refresh=plain-fake-b')).toBe('trace=cookie=[REDACTED]')
    expect(redactSecretFields('x-cookie=cookie:plain-fake-a; refresh=plain-fake-b')).toBe('x-cookie=[REDACTED]')
    expect(redactSecretFields('cookie=cookie= session=plain-fake-a; refresh=plain-fake-b')).toBe('cookie=[REDACTED] [REDACTED]')
  })

  // In `cookie=cookie=…` every name after the first stands inside the value of
  // the one before it. Before, each one read the rest of the run again looking
  // for a `;`, which took seconds here.
  it('scans a long run of cookie names in linear time', () => {
    const started = performance.now()
    expect(redactSecretFields('cookie='.repeat(20_000))).toBe('cookie=[REDACTED]')
    expect(redactSecretFields(`${'Cookie:'.repeat(20_000)}; HttpOnly`)).toBe('Cookie:[REDACTED]; HttpOnly')
    expect(redactSecretFields(`${'cookies='.repeat(20_000)} sid=plain-fake-a; refresh=plain-fake-b`))
      .toBe('cookies=[REDACTED] [REDACTED]')
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it('leaves names that only contain a cookie or credential word readable', () => {
    for (const text of [
      'git config credential.helper=manager',
      'credentialStore missing, cookie jar empty',
    ]) {
      expect(redactSecretFields(text)).toBe(text)
    }
  })

  // `.env` and `export` lines Codex reads on request end up on the phone (YK-4).
  // Why this is safe to widen: it only adds redaction, and a name has to carry a
  // segment in front of `key`, so the bare `key=` the runtime log uses for an
  // installation queue entry is untouched.
  it('redacts .env style names that end in _KEY, and passwd=, in every spelling', () => {
    expect(redactSecretFields('AWS_SECRET_ACCESS_KEY="plain-fake-a" PRIVATE_KEY=plain-fake-b ssh-key: plain-fake-c passwd=plain-fake-d'))
      .toBe('AWS_SECRET_ACCESS_KEY=[REDACTED] PRIVATE_KEY=[REDACTED] ssh-key: [REDACTED] passwd=[REDACTED]')
    expect(redactSecretFields('{"signing_key":"plain-fake-a","passwd":"plain-fake-b"}')).toBe('{"signing_key":"[REDACTED]","passwd":"[REDACTED]"}')
    expect(redactSecretFields("{'license-key': 'plain-fake-a'}")).toBe("{'license-key': '[REDACTED]'}")
  })

  it('leaves a bare key=, camelCase names and words that merely contain key readable', () => {
    for (const text of [
      'install.queued key=claude',
      '{"queueKey":"codex","primaryKey":"id"}',
      'keyboard=us max_tokens=4096 password_hash_rounds=12 secretary: alice tokens: 12',
      'cat /etc/passwd',
    ]) {
      expect(redactSecretFields(text)).toBe(text)
    }
  })
})

describe('credentialArgumentValues', () => {
  it('pairs each credential flag with the value in the next argv element', () => {
    expect(credentialArgumentValues([
      'mcp', 'add', 'demo', '--env', 'DEMO_MODE=1', '--', 'npx', '-y', 'some-server',
      '--token', 'plain-fake-a', '--key=plain-fake-b', '-api_key', 'plain-fake-c', '--auth', '--verbose',
    ])).toEqual(['plain-fake-a', 'plain-fake-b', 'plain-fake-c'])
  })

  it('ignores a trailing credential flag and flags whose name only contains a credential word', () => {
    expect(credentialArgumentValues(['--bearer-token-env-var', 'DEMO_TOKEN', '--password-store=basic', '--token']))
      .toEqual([])
  })
})

describe('redactSecretQueryParameters', () => {
  it('redacts a bare key= query parameter as Gemini REST sends it', () => {
    expect(redactSecretQueryParameters('GET /v1beta/models?key=plain-fake-value&alt=sse'))
      .toBe('GET /v1beta/models?key=[REDACTED]&alt=sse')
    expect(redactSecretQueryParameters('?a=1&KEY=plain-fake-value')).toBe('?a=1&KEY=[REDACTED]')
  })

  it('leaves parameters that merely end in key alone', () => {
    expect(redactSecretQueryParameters('?cachekey=abc&monkey=1')).toBe('?cachekey=abc&monkey=1')
  })
})

describe('maskEmailAddresses', () => {
  it('keeps Chinese descriptions of mentions and preserves privacy for actual addresses', () => {
    for (const sentence of ['群聊里输入@助手。没有反应', '在群聊里@小明没有反应。请帮我看一下', '输入 @ 后没有候选。请帮忙看看']) {
      expect(maskEmailAddresses(sentence)).toBe(sentence)
      expect(isSecretFree(sentence)).toBe(true)
    }
    for (const address of ['顾客@公司.中国', '顾客@公司。中国', '顾客@公司。中国登录失败', 'customer @ example . invalid']) {
      expect(isSecretFree(address)).toBe(false)
    }
  })

  it('keeps only complete faults for the matching control, with no assigned or quoted values', () => {
    fc.assert(fc.property(fc.constantFrom(
      ['API Key: ', '无法新建'], ['API Key：', '无法新建'], ['验证码：', '提示已过期'], ['密钥：', '额度用完了'],
    ), fc.nat(), ([label, problem], n) => {
      expect(redactSecretPatterns(label + problem)).toBe(label + problem)
      expect(isSecretFree(label + problem)).toBe(true)
      for (const value of [problem + n, '"' + problem + '"', '示例内容', problem + '=fixtureValue']) {
        expect(redactSecretPatterns(label + value)).toBe(label + '[REDACTED]')
        expect(isSecretFree(label + value)).toBe(false)
      }
      const assignment = label.replace(/[：:] ?$/, '=') + problem
      expect(isSecretFree(assignment)).toBe(false)
    }))
    for (const text of ['密钥：登录失败', '密码：无法新建', '忘记密码：账号', '忘记密码：账号123 abc@qq.com', '忘记密码=账号 abc@qq.com']) {
      expect(redactSecretPatterns(text)).toContain('[REDACTED]')
    }
  })

  it('keeps multi-sentence control failures but never accepts an arbitrary continuation as safe', () => {
    fc.assert(fc.property(fc.constantFrom('重置密码', '验证码', 'API Key'), fc.nat(), (label, n) => {
      const problem = label + '：点击发送后没有反应。等了几分钟还是没收到。'
      expect(redactSecretPatterns(problem)).toBe(problem)
      expect(isSecretFree(problem)).toBe(true)
      for (const suffix of ['示例内容', '没反应' + n, 'private-' + n]) {
        const mixed = problem + suffix
        expect(redactSecretPatterns(mixed)).not.toContain(suffix)
        expect(isSecretFree(mixed)).toBe(false)
      }
    }))
  })

  it('keeps fault descriptions distinct from actual values with random inputs', () => {
    expect(redactSecretPatterns('密码：登录失败')).toBe('密码：[REDACTED]')
    expect(redactSecretPatterns('密钥：登录失败')).toBe('密钥：[REDACTED]')
    fc.assert(fc.property(fc.constantFrom('重置密码', '验证码', 'API Key'), fc.nat(), (label, n) => {
      const phrase = label + '：点击后没有反应'
      expect(redactSecretPatterns(phrase)).toBe(phrase)
      for (const value of ['示例内容', '点击后没有反应' + n, 'fake-' + n]) {
        expect(redactSecretPatterns(label + '：' + value)).toBe(label + '：[REDACTED]')
      }
    }))
  })

  it('keeps the first character and the domain of every address', () => {
    expect(maskEmailAddresses('登录 alice@qq.com 失败，换 Bob.Smith+tag@mail.example.co.uk 试试'))
      .toBe('登录 a***@qq.com 失败，换 B***@mail.example.co.uk 试试')
    expect(maskEmailAddresses('{"email":"x@example.com"}')).toBe('{"email":"x***@example.com"}')
    expect(maskEmailAddresses('联系 a@b.com.')).toBe('联系 a***@b.com.')
  })

  it('leaves npm pins, hosts without a dot and already masked text alone', () => {
    for (const text of [
      'npm install -g @openai/codex@0.130.0-alpha.12 @xai-official/grok@latest @anthropic-ai/claude-code@2.1.302',
      'user@localhost',
      'a***@qq.com',
      '[REDACTED]@git.example.invalid',
    ]) {
      expect(maskEmailAddresses(text)).toBe(text)
    }
  })

  it('distinguishes product and scoped prerelease pins from addresses with version-like domains', () => {
    for (const version of ['1.0.0-beta.rc', '1.0.0-rc.final']) {
      for (const pin of ['xingmang-ai-manager@' + version, 'npm install @openai/codex@' + version]) {
        expect.soft(maskEmailAddresses(pin)).toBe(pin)
        expect.soft(isSecretFree(pin)).toBe(true)
      }
      for (const address of ['customer@' + version, 'xingmang-ai-manager@' + version + '.example', 'codex@' + version]) {
        expect(maskEmailAddresses(address, '[REDACTED_EMAIL]')).toBe('[REDACTED_EMAIL]')
        expect(isSecretFree(address)).toBe(false)
      }
    }
  })

  it('scans a long run of address characters without an @ in one pass', () => {
    const blob = 'A'.repeat(200_000)
    const started = performance.now()
    expect(maskEmailAddresses(blob)).toBe(blob)
    // Without the lookbehind this takes most of a minute.
    expect(performance.now() - started).toBeLessThan(1_000)
  })
})

describe('shared privacy checks', () => {
  it('preserves usage counts in tokens but checks every other token value', () => {
    for (const tokens of [1200, '1200', { input: 5, output: 9 }, { cache: { hit: 4, miss: 0 } }]) {
      const body = JSON.stringify({ tokens })
      expect(redactSecretPatterns(body)).toBe(body)
      expect(isSecretFree(body)).toBe(true)
    }
    for (const fields of [{ tokens: 'entered-value' }, { tokens: { input: 2, note: 'entered-value' } },
      { tokens: { password: 1234 } }, { tokens: ['entered-value'] }, { accessTokens: '1234' }, { token: 1234 }]) {
      const body = JSON.stringify(fields)
      expect(isSecretFree(body)).toBe(false)
      expect(JSON.parse(redactSecretPatterns(body))).toEqual({ [Object.keys(fields)[0]]: '[REDACTED]' })
    }
  })

  it('accepts only completely masked single-line private blocks and escaped values', () => {
    const block = '-----BEGIN PRIVATE KEY----- [REDACTED] -----END PRIVATE KEY-----'
    const fragment = '{\\"password\\":\\"[REDACTED]'
    for (const clean of [block, fragment]) {
      expect(isSecretFree(clean)).toBe(true)
      expect(isSecretFree(clean.replace('[REDACTED]', 'unmaskedValue'))).toBe(false)
      expect(isSecretFree(clean.replace('[REDACTED]', '[REDACTED]suffix'))).toBe(false)
    }
  })

  it('recognizes escaped JSON whitespace only after a closed masked field', () => {
    for (const whitespace of ['\n', '\r\n', '\t']) {
      const log = (value: string) => '详情 ' + JSON.stringify('{"password":"' + value + '"' + whitespace + '}')
      expect(isSecretFree(log('[REDACTED]'))).toBe(true)
      expect(isSecretFree(log('[REDACTED]suffix'))).toBe(false)
      expect(isSecretFree(log('fixtureMarker'))).toBe(false)
      expect(isSecretFree(log('[REDACTED]' + whitespace))).toBe(false)
    }
  })

  it('distinguishes a localized diagnostic about a variable from an assigned value', () => {
    const explanation = '终端设置中另行设置了 EXAMPLE_API_KEY：从工具打开时不受影响，请检查设置'
    expect(redactSecretPatterns(explanation)).toBe(explanation)
    expect(isSecretFree(explanation)).toBe(true)
    expect(redactSecretPatterns('EXAMPLE_API_KEY：syntheticValue')).toBe('EXAMPLE_API_KEY：[REDACTED]')
    expect(redactSecretPatterns('EXAMPLE_API_KEY：测试用的多字占位内容')).toBe('EXAMPLE_API_KEY：[REDACTED]')
    expect(redactSecretPatterns('密码：示例内容')).toBe('密码：[REDACTED]')
  })

  it('only treats presence flags as public when they actually contain a boolean', () => {
    const sample = JSON.stringify({ hasApiKey: 'fixtureText', hasToken: false })
    expect(isSecretFree(sample)).toBe(false)
    expect(JSON.parse(redactSecretPatterns(sample))).toEqual({ hasApiKey: '[REDACTED]', hasToken: false })
  })

  it('redacts additional vendor and bot credentials without consuming adjoining text', () => {
    const body = 'FakeFiller'.repeat(4)
    for (const prefix of ['npm_', 'xoxb-', 'xoxp-', 'hf_', 'sk_live_', 'rk_test_', 'ya29.', '1//', 'cli_', 't-', 'u-']) {
      const key = prefix === 'cli_' ? prefix + 'cafebabe'.repeat(2) : prefix + body
      expect(redactSecretShapes('before ' + key + ' after'), prefix).toBe('before [REDACTED] after')
    }
    const bot = '123456789:' + body
    expect(redactSecretShapes('bot' + bot + '/sendMessage')).toBe('bot[REDACTED]/sendMessage')
    expect(redactSecretShapes('npm_install hf_hub xoxb-test cli_demo t-123 u-config 2026:12:28'))
      .toBe('npm_install hf_hub xoxb-test cli_demo t-123 u-config 2026:12:28')
  })

  it('redacts credentials from proxy and database URLs, leaving normal SSH names readable', () => {
    for (const scheme of ['ws', 'wss', 'socks', 'socks5h', 'ftp', 'mongodb+srv', 'redis', 'postgresql', 'amqp']) {
      expect(redactSecretShapes(scheme + '://fake-credential@host.invalid:123/path'))
        .toBe(scheme + '://[REDACTED]@host.invalid:123/path')
    }
    expect(redactSecretShapes('ssh://git@host.invalid')).toBe('ssh://git@host.invalid')
  })

  const names = [
    'privateKey', 'accessKeyId', 'secretAccessKey', 'clientSecret', 'apiKeyValue', 'signingKey', 'accessTokenValue',
    'refreshCookieValue', 'X-Security-Proof', 'pwd', 'passphrase', 'auth', 'bearer', 'authCode', 'verification_code',
    'sessionId', 'code_verifier', 'X-Amz-Signature', 'totp', 'otp', '邮箱授权码', '密码', '密钥', '令牌',
  ]

  it.each(names)('hides a sensitive field named %s in objects and text', (name) => {
    const source = JSON.stringify({ [name]: 'fake-value', visible: 'ok' })
    expect(redactSecretPatterns(source)).toBe(JSON.stringify({ [name]: '[REDACTED]', visible: 'ok' }))
    expect(redactSecretPatterns(name + '=fake-value status=ok')).toBe(name + '=[REDACTED] status=ok')
    expect(isSensitiveFieldName(name)).toBe(true)
  })

  it('distinguishes structured credentials from counts, configuration states and queue entries', () => {
    for (const key of ['key', 'keys', 'X-Api-Key', 'accessTokens', 'refresh_token', 'credentials', 'secretKeys', 'bearerToken', 'api.secret', 'api key']) {
      expect(isSensitiveFieldName(key), key).toBe(true)
    }
    for (const key of ['monkey', 'keyboard', 'cacheKey', 'queueKey', 'tokenCount', 'apiKeyConfigured', 'hasKey', 'hasApiKey', 'max_tokens', 'inputTokens', 'passwordHashRounds', 'session', 'authenticated', 'code']) {
      expect(isSensitiveFieldName(key), key).toBe(false)
    }
    const safe = 'install.queued key=codex hasApiKey=true inputTokens=4 max_tokens=12 apiKeyConfigured=true code=EACCES'
    expect(redactSecretPatterns(safe)).toBe(safe)
  })

  it('keeps JSON parseable for numeric or compound credentials and embedded URL parameters', () => {
    const source = JSON.stringify({ password: 123456, credentials: [{ value: 'fake-inner' }], url: 'wss://host/?token=fake-query&mode=live', ok: true })
    expect(JSON.parse(redactSecretPatterns(source))).toEqual({
      password: '[REDACTED]', credentials: '[REDACTED]', url: 'wss://host/?token=[REDACTED]&mode=live', ok: true,
    })
    expect(redactSecretPatterns('{"pwd": "fake text", "otp": 123456, "ok": 1}'))
      .toBe('{"pwd": "[REDACTED]", "otp": "[REDACTED]", "ok": 1}')
    expect(redactSecretPatterns('密码：fake-value，状态正常')).toBe('密码：[REDACTED]，状态正常')
  })

  it('hides assigned, colon-delimited and separate credential options and argument lists', () => {
    const argv = ['--passphrase', 'fake-pass', '--clientSecret=fake-secret', '--pwd:fake-pwd', '--accessToken', 'fake-token', '--auth-code', 'fake-code']
    expect(credentialArgumentValues(argv)).toEqual(['fake-pass', 'fake-secret', 'fake-pwd', 'fake-token', 'fake-code'])
    expect(redactSecretPatterns(argv.join(' '))).not.toContain('fake-')
    expect(redactSecretPatterns(JSON.stringify(argv))).not.toContain('fake-')
    expect(redactSecretPatterns('server --auth --verbose --password-store basic')).toBe('server --auth --verbose --password-store basic')
  })

  it('hides short auth values, signed links and fragments without dropping public query parameters', () => {
    expect(redactSecretPatterns('Authorization: Basic YTpi')).toBe('Authorization: [REDACTED]')
    expect(redactSecretPatterns('Proxy-Authorization: Bearer abc')).not.toContain('abc')
    for (const name of ['sig', 'sign', 'signature', 'q-signature', 'X-Amz-Signature', 'access_token', 'refreshToken', 'auth', 'code', 'ticket', 'key', 'code_verifier']) {
      const prefix = 'app://callback#' + name + '='
      expect(redactSecretPatterns(prefix + 'fake-value&sort=asc'), name).toBe(prefix + '[REDACTED]&sort=asc')
    }
    expect(redactSecretPatterns('status=ok code=EACCES ?cacheKey=demo&monkey=ok')).toBe('status=ok code=EACCES ?cacheKey=demo&monkey=ok')
  })

  it('hides email variants as well as encoded and internationalised addresses', () => {
    for (const address of [
      'alice%40example.invalid', 'alice%2540example.invalid', 'alice＠example．invalid', 'alice @ example . invalid',
      'alice [at] example [dot] invalid', 'alice(at)example(dot)invalid', 'alice&#64;example.invalid', 'alice\\u0040example.invalid',
      'alice\u200b@example.invalid', '艾丽丝@例子.中国', 'alice@xn--fsqu00a.xn--fiqs8s', 'alice+work@sub.example.invalid',
    ]) {
      const masked = maskEmailAddresses(address)
      expect(masked, address).not.toMatch(/alice|丽丝/)
      expect(maskEmailAddresses(address, '[REDACTED_EMAIL]')).toBe('[REDACTED_EMAIL]')
      expect(maskEmailAddresses(masked)).toBe(masked)
      expect(isSecretFree(address)).toBe(false)
      expect(isSecretFree(masked)).toBe(true)
    }
  })

  it('accepts clean text and JSON, rejects leaks in text, object names and nested JSON', () => {
    for (const text of [
      'token=[REDACTED] api_key=[已隐去] 401', 'Authorization: [REDACTED]', 'Authorization: Bearer [REDACTED]',
      'a***@example.invalid', '[REDACTED_EMAIL]', '{"password":[REDACTED]}', 'https://[REDACTED]@host.invalid/?key=[REDACTED]',
      JSON.stringify({ token: '[REDACTED]', key: '[已隐去]', tokenCount: 3, hasKey: true, message: '完成' }),
      JSON.stringify({ field: 'token', message: 'install.queued key=codex', value: '[TRUNCATED]' }),
    ]) expect(isSecretFree(text), text).toBe(true)
    for (const text of [
      fakeRelayKey, 'Bearer fake-bearer', 'pwd=fake-data', 'a@example.invalid', 'token=[REDACTED]suffix',
      JSON.stringify({ [fakeRelayKey]: 'ok' }), JSON.stringify({ authCode: 123456 }),
      JSON.stringify({ credentials: ['fake-private'] }), JSON.stringify({ message: JSON.stringify({ token: 'fake-secret' }) }),
    ]) expect(isSecretFree(text)).toBe(false)
  })

  it('keeps scrubbed crash fields and protocol metadata safe to export', () => {
    for (const text of [
      'xingmang-ai-manager@9.9.9', '10.0.22631', 'app:///dist/assets/main.js', '?token=[REDACTED]',
      'Authorization: Bearer [已隐去]', 'user: [REDACTED_EMAIL]', 'https://%5BREDACTED%5D@host.invalid/',
      JSON.stringify({ authorization: 'Bearer [REDACTED]', apiKey: '***', hasAccessToken: false, hasRefreshCookie: true }),
    ]) expect(isSecretFree(text), text).toBe(true)
  })

  it('masks non-string credentials without altering nearby presence flags', () => {
    const source = JSON.stringify({ credentials: false, hasAccessToken: true, hasRefreshCookie: false })
    expect(redactSecretPatterns(source)).toBe(JSON.stringify({ credentials: '[REDACTED]', hasAccessToken: true, hasRefreshCookie: false }))
    const flags = 'hasAccessToken=true hasRefreshCookie=false'
    expect(redactSecretPatterns(flags)).toBe(flags)
    expect(isSecretFree(flags)).toBe(true)
  })

  it('does not skip a second credential option when the first has no value', () => {
    expect(redactSecretPatterns('["--auth","--token","fake-value","--verbose"]'))
      .toBe('["--auth","--token","[REDACTED]","--verbose"]')
  })
})

describe('shared redaction table', () => {
  const sample = [
    `Bearer ${fakeRelayKey}`,
    `gemini ${fakeGoogleKey}`,
    `grok ${fakeGrokKey}`,
    'x-goog-api-key: plain-fake-header',
    'https://example.invalid/v1?key=plain-fake-query',
    'https://fake-user:plain-fake-userinfo@git.example.invalid/acme/demo.git',
  ].join('\n')
  const leaked = [fakeRelayKey, fakeGoogleKey, fakeGrokKey, 'plain-fake-header', 'plain-fake-query', 'plain-fake-userinfo']

  it.each([
    ['redactSecretPatterns', (value: string) => redactSecretPatterns(value)],
    ['redactCommandText', (value: string) => redactCommandText(value)],
    ['redactStartupSecrets', (value: string) => redactStartupSecrets(value)],
    ['redactDiagnosticText', (value: string) => redactDiagnosticText(value)],
    ['redactCrashText', (value: string) => redactCrashText(value, '/home/fake-user')],
  ])('%s hides every known key shape', (_name, redact) => {
    const result = redact(sample)
    for (const secret of leaked) expect(result).not.toContain(secret)
  })

  // A pasted MCP launch line reaches the runtime log, the feedback export and
  // the diagnostics export through these four; crash reports carry stack
  // traces, not command lines.
  it.each([
    ['redactSecretPatterns', (value: string) => redactSecretPatterns(value)],
    ['redactCommandText', (value: string) => redactCommandText(value)],
    ['redactStartupSecrets', (value: string) => redactStartupSecrets(value)],
    ['redactDiagnosticText', (value: string) => redactDiagnosticText(value)],
  ])('%s hides credentials named only by their command-line flag', (_name, redact) => {
    const result = redact('npx some-server --token plain-fake-flag --key=plain-fake-assigned\nAuthorization: Basic plain-fake-basic')
    for (const secret of ['plain-fake-flag', 'plain-fake-assigned', 'plain-fake-basic']) expect(result).not.toContain(secret)
  })

  it.each([
    ['redactSecretPatterns', (value: string) => redactSecretPatterns(value)],
    ['redactCommandText', (value: string) => redactCommandText(value)],
    ['redactStartupSecrets', (value: string) => redactStartupSecrets(value)],
    ['redactDiagnosticText', (value: string) => redactDiagnosticText(value)],
  ])('%s hides the rest of a flag value after an escaped quote', (_name, redact) => {
    const result = redact('npx some-server --token "plain\\"fake-double-tail" --key=\'plain\\\'fake-single-tail\'\nnext')
    for (const secret of ['fake-double-tail', 'fake-single-tail']) expect(result).not.toContain(secret)
  })

  // A `.env` or `~/.ssh` file Codex reads reaches the phone through
  // redactRemoteText, which sits on redactSecretPatterns; the logs and exports
  // get the same text when the answer is logged.
  it.each([
    ['redactSecretPatterns', (value: string) => redactSecretPatterns(value)],
    ['redactCommandText', (value: string) => redactCommandText(value)],
    ['redactStartupSecrets', (value: string) => redactStartupSecrets(value)],
    ['redactDiagnosticText', (value: string) => redactDiagnosticText(value)],
    ['redactCrashText', (value: string) => redactCrashText(value, '/home/fake-user')],
  ])('%s hides private key blocks and .env style key names', (_name, redact) => {
    const result = redact('-----BEGIN RSA PRIVATE KEY-----\nplain-fake-pem\n-----END RSA PRIVATE KEY-----\nAWS_SECRET_ACCESS_KEY=plain-fake-env')
    for (const secret of ['plain-fake-pem', 'plain-fake-env']) expect(result).not.toContain(secret)
  })

  it.each([
    ['redactSecretPatterns', (value: string) => redactSecretPatterns(value)],
    ['redactCommandText', (value: string) => redactCommandText(value)],
    ['redactStartupSecrets', (value: string) => redactStartupSecrets(value)],
    ['redactDiagnosticText', (value: string) => redactDiagnosticText(value)],
    ['redactCrashText', (value: string) => redactCrashText(value, '/home/fake-user')],
  ])('%s hides a bare JWT and cloud access key IDs', (_name, redact) => {
    const result = redact(`login ${fakeJwt}\naws_access_key_id = ${fakeAwsKeyId} ${fakeAliyunKeyId} ${fakeTencentKeyId}`)
    for (const secret of [fakeJwt.split('.')[1], fakeAwsKeyId, fakeAliyunKeyId, fakeTencentKeyId]) expect(result).not.toContain(secret)
  })

  // The crash reporter hid these two names long before the other four did.
  it.each([
    ['redactSecretPatterns', (value: string) => redactSecretPatterns(value)],
    ['redactCommandText', (value: string) => redactCommandText(value)],
    ['redactStartupSecrets', (value: string) => redactStartupSecrets(value)],
    ['redactDiagnosticText', (value: string) => redactDiagnosticText(value)],
    ['redactCrashText', (value: string) => redactCrashText(value, '/home/fake-user')],
  ])('%s hides cookie and credential values', (_name, redact) => {
    const result = redact('cookie=plain-fake-cookie {"credential":"plain-fake-credential"}')
    for (const secret of ['plain-fake-cookie', 'plain-fake-credential']) expect(result).not.toContain(secret)
  })

  // A password that holds a quote is printed with it escaped, by JSON and by
  // Python alike; the crash reporter keeps its own field rule and reads the
  // value the same way.
  it.each([
    ['redactSecretPatterns', (value: string) => redactSecretPatterns(value)],
    ['redactCommandText', (value: string) => redactCommandText(value)],
    ['redactStartupSecrets', (value: string) => redactStartupSecrets(value)],
    ['redactDiagnosticText', (value: string) => redactDiagnosticText(value)],
    ['redactCrashText', (value: string) => redactCrashText(value, '/home/fake-user')],
  ])('%s hides the rest of a field value after an escaped quote', (_name, redact) => {
    const result = redact('{"password":"plain\\"fake-json-tail"} {\'token\': \'plain\\\'fake-repr-tail\'} secret="plain\\"fake-env-tail"')
    for (const secret of ['fake-json-tail', 'fake-repr-tail', 'fake-env-tail']) expect(result).not.toContain(secret)
  })
})

// Random inputs (fast-check). The examples above are the shapes someone thought
// of; these let the library build the text around a secret, the secret itself
// and where it sits, then shrink any failure to the smallest text that still
// leaks. A failing run prints its seed and that text: it is a real gap in a
// redactor, not a flaky test, and `{ seed, path }` from the report replays it.
describe('redaction with random inputs', () => {
  const alphanumeric = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

  function textOf(characters: string, minLength: number, maxLength: number) {
    return fc.string({ unit: fc.constantFrom(...characters), minLength, maxLength })
  }

  it('rejects credential-bearing JSON and accepts the same document after redaction', () => {
    const name = fc.constantFrom('accessKey', 'authCode', 'pwd', 'passphrase', 'cookieValue', 'privateKey')
    fc.assert(fc.property(name, textOf(alphanumeric, 8, 24), fc.nat(), (key, value, count) => {
      const source = JSON.stringify({ [key]: value, tokenCount: count })
      expect(isSecretFree(source)).toBe(false)
      const shown = redactSecretPatterns(source)
      expect(JSON.parse(shown)).toEqual({ [key]: '[REDACTED]', tokenCount: count })
      expect(isSecretFree(shown)).toBe(true)
    }))
  })

  // Each entry is [what is written, the part that must not survive]. Bodies are
  // drawn from the vendor's own alphabet at the lengths its rule accepts,
  // including bodies that end in `-`.
  const shapedSecret = fc.oneof(
    textOf(`${alphanumeric}_-`, 6, 48).map((body) => `sk-${body}`),
    textOf(`${alphanumeric}_-`, 20, 48).map((body) => `xai-${body}`),
    fc.tuple(fc.constantFrom('p', 'o', 'u', 's', 'r'), textOf(alphanumeric, 20, 40)).map(([kind, body]) => `gh${kind}_${body}`),
    textOf(`${alphanumeric}_`, 20, 60).map((body) => `github_pat_${body}`),
    textOf(`${alphanumeric}_-`, 20, 40).map((body) => `glpat-${body}`),
    textOf(`${alphanumeric}_-`, 35, 45).map((body) => `AIza${body}`),
    fc.tuple(fc.constantFrom('AKIA', 'ASIA'), textOf('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 16, 16)).map((parts) => parts.join('')),
    textOf(alphanumeric, 12, 20).map((body) => `LTAI${body}`),
    textOf(alphanumeric, 32, 32).map((body) => `AKID${body}`),
    fc.tuple(textOf(`${alphanumeric}_-`, 10, 30), textOf(`${alphanumeric}_-`, 1, 40), textOf(`${alphanumeric}_-`, 1, 40))
      .map(([header, payload, signature]) => `eyJ${header}.${payload}.${signature}`),
  ).map((secret): [string, string] => [secret, secret])
  const bearerSecret = fc.tuple(fc.constantFrom('Bearer ', 'bearer  ', 'BEARER\t'), textOf(`${alphanumeric}._~+/=-`, 6, 60))
    .map(([scheme, token]): [string, string] => [`${scheme}${token}`, token])

  // Anything that cannot continue a key: letters, digits, `_` and `-` would
  // make the key longer rather than end it.
  const separator = fc.constantFrom(...' \n\t"\',;()<>|[]{}=:@/.!?#&*~+%'.split(''))
  const filler = fc.string({ unit: 'binary', maxLength: 40 })

  const redactors: [string, (value: string) => string][] = [
    ['redactSecretPatterns', (value) => redactSecretPatterns(value)],
    ['redactCommandText', (value) => redactCommandText(value)],
    ['redactStartupSecrets', (value) => redactStartupSecrets(value)],
    ['redactDiagnosticText', (value) => redactDiagnosticText(value)],
    ['redactCrashText', (value) => redactCrashText(value, '/home/fake-user')],
  ]

  it.each(redactors)('%s hides a vendor-shaped key whatever text surrounds it', (_name, redact) => {
    fc.assert(fc.property(filler, separator, fc.oneof(shapedSecret, bearerSecret), separator, filler, (before, open, [written, secret], close, after) => {
      fc.pre(!`${before}${open}`.includes(secret) && !`${close}${after}`.includes(secret))
      expect(redact(`${before}${open}${written}${close}${after}`)).not.toContain(secret)
    }), { numRuns: 300 })
  })

  // Secret field names as CLIs and .env files spell them, in any letter case.
  const secretFieldName = fc.tuple(
    fc.constantFrom('api_key', 'apikey', 'x-api-key', 'access_token', 'refresh_token', 'token', 'client_secret', 'password',
      'passwd', 'authorization', 'cookie', 'credentials', 'AWS_SECRET_ACCESS_KEY', 'private_key', 'ssh-key'),
    fc.boolean(),
  ).map(([name, upper]) => (upper ? name.toUpperCase() : name))
  const space = fc.constantFrom('', ' ', '  ', '\t')
  // Values are printed the way JSON and Python print them, with the backslash
  // and the quote escaped, and quotes and backslashes are drawn often so most
  // values carry an escape. Everything after the first escape is what a rule
  // that stopped at an escaped quote left readable.
  const fieldValue = fc.string({
    unit: fc.oneof(
      { weight: 1, arbitrary: fc.constantFrom('"', "'", '\\') },
      { weight: 4, arbitrary: fc.string({ unit: 'grapheme', minLength: 1, maxLength: 1 }) },
    ),
    minLength: 4,
    maxLength: 40,
  }).filter((value) => !/[\u0000-\u001f\u007f]/.test(value))

  it.each(redactors)('%s hides a quoted secret field in JSON and in single-quoted output', (_name, redact) => {
    fc.assert(fc.property(secretFieldName, space, space, fieldValue, fc.boolean(), (name, beforeColon, afterColon, value, single) => {
      const quote = single ? "'" : '"'
      const printed = value.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`)
      const key = `{${quote}${name}${quote}${beforeColon}:${afterColon}`
      const field = (inner: string) => `${key}${quote}${inner}${quote}}`
      // The crash reporter's rule leaves the quotes out of what it writes back.
      const hidden = [field('[REDACTED]'), `${key}[REDACTED]}`]
      const escape = printed.indexOf('\\')
      const tail = escape === -1 ? '' : printed.slice(escape + 2)
      fc.pre(!hidden.some((text) => text.includes(printed)))
      const redacted = redact(field(printed))
      expect(redacted).not.toContain(printed)
      if (tail.length >= 4 && !hidden.some((text) => text.includes(tail))) expect(redacted).not.toContain(tail)
    }), { numRuns: 300 })
  })

  // `[REDACTED]` itself can contain a short "secret" (`RED`, `ACT`), and a
  // bracket lets the replacement and its neighbour form one; real values have
  // neither problem, so those are left out rather than asserted around.
  const explicitSecret = fc.string({ unit: fc.constantFrom(...`${alphanumeric} _-.~+/=:@!$%&*?#,;'"\\()<>{}|^\``.split(''), '密', '钥', '\u00e9'), minLength: 3, maxLength: 40 })
    .filter((secret) => !'[REDACTED]'.includes(secret))

  it('redactCommandText never leaves a value the caller marked sensitive', () => {
    fc.assert(fc.property(
      fc.uniqueArray(explicitSecret, { minLength: 1, maxLength: 3 }),
      fc.array(fc.tuple(fc.string({ unit: 'binary', maxLength: 30 }), fc.nat()), { minLength: 1, maxLength: 6 }),
      (secrets, pieces) => {
        const text = pieces.map(([text, pick]) => `${text}${secrets[pick % secrets.length]}`).join('')
        const redacted = redactCommandText(text, secrets)
        for (const secret of secrets) expect(redacted).not.toContain(secret)
      },
    ), { numRuns: 300 })
  })

  // A flag with a segment `sk` (`--sk-api-key`) holds `sk-` plus six characters,
  // so the key rule hides the flag's name before the flag rule can pair it with
  // its value; no CLI we launch spells a flag that way.
  const credentialFlag = fc.tuple(
    fc.constantFrom('-', '--'),
    fc.array(textOf('abcdefghijklmnopqrstuvwxyz0123456789', 1, 6).filter((segment) => segment !== 'sk').map((segment) => `${segment}-`), { maxLength: 2 }),
    fc.constantFrom('api-key', 'api_key', 'apikey', 'key', 'token', 'secret', 'password', 'passwd', 'auth'),
    fc.boolean(),
  ).map(([dashes, segments, word, upper]) => {
    const flag = `${dashes}${segments.join('')}${word}`
    return upper ? flag.toUpperCase() : flag
  })
  const flagValue = explicitSecret.filter((value) => !/^-|[\s"']/.test(value))

  it('hides the value of every credential flag in a logged command line, in both spellings', () => {
    fc.assert(fc.property(credentialFlag, flagValue, fc.boolean(), fc.array(textOf(`${alphanumeric}-./`, 1, 12), { maxLength: 3 }), (flag, value, assigned, rest) => {
      const argv = ['npx', 'some-mcp-server', ...(assigned ? [`${flag}=${value}`] : [flag, value]), ...rest]
      fc.pre(!argv.join(' ').replace(value, '[REDACTED]').includes(value))
      // The runner's own path: the argv values are named up front.
      expect(redactCommandText(argv.join(' '), credentialArgumentValues(argv))).not.toContain(value)
      // A child that echoes its command line back is caught by the text rule.
      expect(redactSecretPatterns(argv.join(' '))).not.toContain(value)
    }), { numRuns: 300 })
  })

  // An echoed command line quotes the value and escapes the backslash and the
  // quote inside it, as the field values above are printed.
  it('hides an escaped quoted value of every credential flag in an echoed command line', () => {
    fc.assert(fc.property(credentialFlag, fieldValue, fc.boolean(), fc.boolean(), fc.array(textOf(`${alphanumeric}-./`, 1, 12), { maxLength: 3 }), (flag, value, single, assigned, rest) => {
      const quote = single ? "'" : '"'
      const printed = value.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`)
      const line = (inner: string) => ['npx', 'some-mcp-server', ...(assigned ? [`${flag}=${inner}`] : [flag, inner]), ...rest].join(' ')
      const hidden = line('[REDACTED]')
      const escape = printed.indexOf('\\')
      const tail = escape === -1 ? '' : printed.slice(escape + 2)
      fc.pre(!hidden.includes(printed))
      const redacted = redactSecretPatterns(line(`${quote}${printed}${quote}`))
      expect(redacted).not.toContain(printed)
      if (tail.length >= 4 && !hidden.includes(tail)) expect(redacted).not.toContain(tail)
    }), { numRuns: 300 })
  })
})
