import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { fixture, read, removeMediaFolders, save } from './media-root-move.test-support'

afterEach(removeMediaFolders)

type Fixture = ReturnType<typeof fixture>

/** The disk goes away, the customer goes on in another folder, the disk comes back. */
async function goOnWithout(f: Fixture, root: string, next: string) {
  fs.renameSync(root, root + '-unplugged')
  await f.manager.mediaRoots.replaceLost(7, next)
  await f.login()
}

async function plugIn(f: Fixture, root: string) {
  fs.renameSync(root + '-unplugged', root)
  await f.login()
}

/** The two ways a record is written: with the version before beside it as `.name.bak`, or as `name.bak`. */
function records() {
  const id = randomUUID()
  const order = 'requests/v1/' + randomUUID() + '/' + id.slice(0, 2) + '/'
  return [
    [order + id + '.json', order + '.' + id + '.json.bak'],
    ['projects/v1/turns-video.json', 'projects/v1/turns-video.json.bak'],
    ['projects/v1/' + randomUUID() + '/project.json', undefined],
  ].map(([main, backup]) => [main!, backup ?? main + '.bak'] as const)
}

describe('a record and the version before it, when two folders come together', () => {
  it('leaves the older version behind when the record in use stays, and brings both when there is only one', async () => {
    const f = fixture()
    await f.deliver()
    const [both, onlyOld] = [records(), records().filter(([main]) => !main.endsWith('turns-video.json'))]
    const at = (root: string, file: string) => path.join(f.account(root), file)
    for (const [main, backup] of [...both, ...onlyOld]) {
      save(at(f.a, main), { revision: 3 })
      save(at(f.a, backup), { revision: 2 })
    }
    await goOnWithout(f, f.a, f.b)
    // Entered again from what the computer still knew, so there is no version before this one.
    for (const [main] of both) save(at(f.b, main), { revision: 1 })
    await plugIn(f, f.a)
    await f.move(f.a)
    for (const [main, backup] of both) {
      expect(read(at(f.a, main))).toEqual({ revision: 1 })
      expect(fs.existsSync(at(f.a, backup))).toBe(false)
    }
    for (const [main, backup] of onlyOld) {
      expect(read(at(f.a, main))).toEqual({ revision: 3 })
      expect(read(at(f.a, backup))).toEqual({ revision: 2 })
    }
  })

  it('does the same when an older folder is carried into a newer one', async () => {
    const previous = fixture()
    await previous.deliver()
    const at = (root: string, file: string) => path.join(previous.account(root), file)
    const [both, onlyOld] = [records(), records().filter(([main]) => !main.endsWith('turns-video.json'))]
    for (const [main] of both) save(at(previous.a, main), { revision: 1 })
    await previous.move(previous.b)
    fs.rmSync(previous.userData, { recursive: true })
    const f = fixture(previous.base)
    await f.login()
    await f.manager.mediaRoots.adopt(7, f.a)
    for (const [main, backup] of [...both, ...onlyOld]) {
      save(at(f.a, main), { revision: 3 })
      save(at(f.a, backup), { revision: 2 })
    }
    await f.manager.mediaRoots.adopt(7, f.b)
    for (const [main, backup] of both) {
      expect(read(at(f.b, main))).toEqual({ revision: 1 })
      expect(fs.existsSync(at(f.b, backup))).toBe(false)
    }
    for (const [main, backup] of onlyOld) {
      expect(read(at(f.b, main))).toEqual({ revision: 3 })
      expect(read(at(f.b, backup))).toEqual({ revision: 2 })
    }
  })
})
