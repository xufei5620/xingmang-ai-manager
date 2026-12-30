import type { UpdatesDomainService } from '../core/updates-contract'
import { requirePlainObject, requireSingleLineId } from '../validators'
import { defineUiDomain } from './define'

// 更新的是软件本身，没登录也要能更新（登录不上往往就是因为版本太旧）。
export const updatesDomain = defineUiDomain<UpdatesDomainService>()({
  id: 'updates',
  events: 'device',
  methods: {
    getState: { log: 'quiet-success', login: 'optional', input: 'none' },
    check: { log: 'normal', login: 'optional', input: 'none' },
    download: { log: 'normal', login: 'optional', input: 'none' },
    openDownloadPage: { log: 'normal', login: 'optional', input: 'none' },
    removeCliHooks: { log: 'normal', login: 'optional', input: 'none' },
    install: {
      log: 'normal',
      login: 'optional',
      input: (value) => ({ version: requireSingleLineId(requirePlainObject(value, ['version'], '更新').version, '版本号') }),
    },
  },
})
