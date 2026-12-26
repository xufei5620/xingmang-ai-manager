import { useEffect, useState } from 'react'
import { buildPresetAvatarUrl } from '../../fixtures/preset-avatar'
import { drawSamplePhoto } from '../../fixtures/sample-photo'
import { succeed, useKept, wait } from '../../fixtures/settings-sample'
import { useSteps, type Step } from '../../fixtures/settings-steps'
import { AccountPage } from '../../pages/account/AccountPage'
import type { AvatarCrop } from '../../pages/account/avatar-crop'
import { AvatarDialog, type CurrentAvatar } from '../../pages/account/AvatarDialog'
import { DeleteAccountDialog } from '../../pages/account/DeleteAccountDialog'
import { PasswordDialog } from '../../pages/account/PasswordDialog'
import { SignOutDialog } from '../../pages/account/SignOutDialog'
import type { AccountDevice, AccountDevices } from '../../pages/account/types'
import { definePreviewPage, type PreviewContext } from '../preview-page'
import { monday } from '../sample-scenes'

const mondayNight = { ...monday, time: 'night' } as const

const laptop: AccountDevice = { id: 'laptop', name: 'MacBook Air', detail: '最近使用：12 月 21 日' }
const office: AccountDevice = { id: 'office', name: '办公室电脑', detail: '最近使用：12 月 18 日' }
const resetMail = '您正在重置密码，请点击：https://example.com/user/reset?email=alex@example.com&token=0123456789abcdef0123456789abcdef'

interface ProfileScene {
  legacy?: boolean
  noPassword?: boolean
  devices?: 'none' | 'many' | 'failed' | 'loading'
  photo?: AvatarCrop
  steps?: ReadonlyArray<Step>
}

/** 界面稿里没有、但客户会遇到的样子。地址后面加 `&variant=名字` 打开，给用例和人点着看。 */
const variants: Readonly<Record<string, ProfileScene>> = {
  'no-password': { noPassword: true },
  'many-devices': { devices: 'many' },
  'devices-failed': { devices: 'failed' },
  'devices-loading': { devices: 'loading' },
}

function avatarUrlOf(avatar: CurrentAvatar): string | undefined {
  return avatar.kind === 'initial' ? undefined : avatar.kind === 'image' ? avatar.imageUrl : buildPresetAvatarUrl(avatar.id)
}

function ProfilePreview({ data, context }: { data: ProfileScene; context: PreviewContext }) {
  const [name, setName] = useKept('name', 'Alex')
  const [nameDraft, setNameDraft] = useKept<string | undefined>('name-draft', undefined)
  const [avatar, setAvatar] = useKept<CurrentAvatar>('avatar', { kind: 'initial' })
  useSteps(data.steps)
  const [dialog, setDialog] = useState<'avatar' | 'password' | 'delete' | 'sign-out'>()
  const [photo, setPhoto] = useState<{ file: File; crop?: AvatarCrop }>()
  const [remember, setRemember] = useState(true)
  const [others, setOthers] = useState<ReadonlyArray<AccountDevice>>(data.devices === 'many' ? [laptop, office] : data.devices === 'none' ? [] : [laptop])
  const [devicesStatus, setDevicesStatus] = useState(data.devices)
  const kind = data.legacy ? 'legacy' : 'xingmang'
  const hasPassword = !data.noPassword
  const devices: AccountDevices | undefined = devicesStatus === 'failed' || devicesStatus === 'loading' ? { status: devicesStatus } : { status: 'ready', systemLabel: 'Windows', others }

  useEffect(() => {
    if (!data.photo) return undefined
    let current = true
    void drawSamplePhoto().then((file) => {
      if (!current) return
      setPhoto({ file, crop: data.photo })
      setDialog('avatar')
    })
    return () => {
      current = false
    }
  }, [data])

  return (
    <>
      <AccountPage
        profile={{ kind, name, username: 'alex', email: 'alex@example.com', avatarUrl: avatarUrlOf(avatar), hasPassword }}
        devices={devices}
        rememberPassword={remember}
        onRename={async (next) => {
          await wait(120)
          setName(next)
          context.notify({ text: '昵称已修改' })
          return { ok: true }
        }}
        nameDraft={nameDraft}
        onNameDraftChange={setNameDraft}
        onChangeAvatar={() => {
          setPhoto(undefined)
          setDialog('avatar')
        }}
        onDropAvatar={(file) => {
          setPhoto({ file })
          setDialog('avatar')
        }}
        onCopyUsername={() => context.notify({ text: '已复制' })}
        onChangePassword={() => setDialog('password')}
        onRememberPasswordChange={setRemember}
        onReloadDevices={() => setDevicesStatus(undefined)}
        onSignOutDevice={async (id) => {
          await wait(120)
          setOthers((current) => current.filter((device) => device.id !== id))
          return { ok: true }
        }}
        onSignOutOthers={async () => {
          await wait(120)
          setOthers([])
          return { ok: true }
        }}
        onSignOut={() => setDialog('sign-out')}
        onDeleteAccount={() => setDialog('delete')}
      />
      {dialog === 'avatar' && <AvatarDialog name={name} current={avatar} initialPhoto={photo} onSave={async (choice) => {
        await wait(120)
        setAvatar(choice.kind === 'photo' ? { kind: 'image', imageUrl: URL.createObjectURL(choice.file) } : choice)
        return { ok: true }
      }} onClose={() => setDialog(undefined)} />}
      {dialog === 'password' && (
        <PasswordDialog
          profile={{ kind, email: 'alex@example.com', hasPassword }}
          otherDeviceNames={devices?.status === 'ready' ? others.map((device) => device.name) : undefined}
          onChangePassword={async (current) => {
            await wait(120)
            return current === '12345678' ? { ok: true } : { ok: false, field: 'current', message: '当前密码错误' }
          }}
          onSendResetMail={succeed}
          onResetPassword={async (link) => {
            await wait(120)
            return link.includes('expired') ? { ok: false, field: 'link', message: '链接已失效，请重新发送邮件' } : { ok: true }
          }}
          onOpenMailbox={() => context.notify({ text: '已在浏览器中打开邮箱' })}
          onOpenWebsite={() => context.notify({ text: '已在浏览器中打开' })}
          onReadClipboard={async () => resetMail}
          onClose={() => setDialog(undefined)}
        />
      )}
      {dialog === 'delete' && <DeleteAccountDialog balance="128.50" keyCount={2} onDelete={async () => ({ ok: false, message: '当前密码错误' })} onClose={() => setDialog(undefined)} />}
      {dialog === 'sign-out' && <SignOutDialog name={name} avatarUrl={avatarUrlOf(avatar)} runningTaskCount={1} onSignOut={succeed} onClose={() => setDialog(undefined)} />}
    </>
  )
}

export default definePreviewPage<ProfileScene>({
  id: 'profile',
  place: 'settings',
  data: {},
  scenarios: {
    账号1_账号资料: { scene: monday },
    账号2_修改昵称: { scene: monday, data: { steps: [{ click: '修改昵称' }] } },
    账号3_更换头像: { scene: monday, data: { steps: [{ click: '更换头像' }] } },
    账号3_上传照片: { scene: monday, data: { photo: { zoom: 1.3, x: .1, y: 0 } } },
    账号4_修改密码: { scene: monday, data: { steps: [{ click: '修改密码' }, { fill: '当前密码', value: '12345678' }, { fill: '新密码', value: 'taoyi2026' }] } },
    账号4_忘记原密码: { scene: monday, data: { steps: [{ click: '修改密码' }, { click: '忘记密码？' }] } },
    账号4_历史账号修改密码: { scene: monday, data: { legacy: true, steps: [{ click: '修改密码' }] } },
    账号7_注销账号: { scene: monday, data: { steps: [{ click: '注销账号' }] } },
    账号_深色: { theme: 'dark', scene: mondayNight },
  },
  draw: (data, context) => <ProfilePreview data={variants[new URLSearchParams(window.location.search).get('variant') ?? ''] ?? data} context={context} />,
})
