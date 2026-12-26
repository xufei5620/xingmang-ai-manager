import { useState } from 'react'
import { deepseekTarget, firstRunFixtures, newAccount, type FirstRunFixture } from '../../fixtures/first-run'
import { composerFolders, composerProviders, composerSelections, composerSkills } from '../../fixtures/home'
import { AssistantRow, UserBubble } from '../../pages/conversation/Bubbles'
import { ConversationComposer } from '../../pages/conversation/ConversationComposer'
import { ConversationFrame } from '../../pages/conversation/ConversationFrame'
import { resolveBirdMood } from '../../pages/first-run/bird-motion'
import { FirstRunBirds } from '../../pages/first-run/FirstRunBirds'
import { FolderPrompt } from '../../pages/first-run/FolderPrompt'
import { InstallBar, SwitchedProviderBar } from '../../pages/first-run/InstallBar'
import { InstallMark } from '../../pages/first-run/InstallMark'
import { countBirds } from '../../pages/first-run/install-copy'
import { PendingConversation } from '../../pages/first-run/PendingConversation'
import type { InstallActions, InstallView } from '../../pages/first-run/types'
import { settleSelection } from '../../pages/home/composer-state'
import { UpgradeNotice } from '../../pages/upgrade/UpgradeNotice'
import { IconButton } from '../../ui/controls'
import { definePreviewPage, type HomeExtras, type HomeLook, type PreviewContext, type ShellLook } from '../preview-page'
import { monday } from '../sample-scenes'

// 示例数据按下去也会变，方便点着看；真的安装和发送都在主程序里。
function buildInstallActions(setInstall: (view: InstallView) => void): InstallActions {
  return {
    onInstall: () => setInstall({ status: 'installing', stage: 'download', percent: 36 }),
    onRestart: () => setInstall({ status: 'ready' }),
    onCheckNetwork: () => undefined,
    onShowSteps: () => undefined,
  }
}

function useFirstRunHome(fixture: FirstRunFixture, { platform, agentsRef, goTo }: Parameters<NonNullable<HomeLook['useHome']>>[0]): HomeExtras {
  const [install, setInstall] = useState(fixture.install)
  const [sampleLabel, setSampleLabel] = useState(fixture.sampleLabel)
  const [noticeSeen, setNoticeSeen] = useState(false)
  // 一打开就是“已就绪”的画面用来比对，小鸟要留在原地，不能跳完就走。
  const mood = install && (install !== fixture.install || install.status !== 'ready') ? resolveBirdMood(install) : 'calm'
  return {
    account: fixture.account ?? newAccount,
    newCustomer: !fixture.upgrade,
    composerPerch: install
      ? <FirstRunBirds layout="home" count={countBirds(install)} mood={mood} />
      : fixture.switchedFrom && <FirstRunBirds layout="home" count={4} mood="calm" />,
    composerFooter: install
      ? <InstallBar target={deepseekTarget} view={install} platform={platform} actions={buildInstallActions(setInstall)} />
      : fixture.switchedFrom && <SwitchedProviderBar from={fixture.switchedFrom} toName="Codex" />,
    sample: sampleLabel === undefined ? undefined : { label: sampleLabel, onRemove: () => setSampleLabel(undefined) },
    agentsMark: install && <InstallMark name={deepseekTarget.name} view={install} />,
    agentsNotice: fixture.upgrade && !noticeSeen && (
      <UpgradeNotice
        anchor={agentsRef}
        toolCount={fixture.upgrade.toolCount}
        hasApiKey
        onView={() => {
          setNoticeSeen(true)
          goTo('agents')
        }}
        onDismiss={() => setNoticeSeen(true)}
      />
    ),
  }
}

function FirstRunConversation({ fixture, context }: { fixture: FirstRunFixture; context: PreviewContext }) {
  const { platform, openFeatures, back, notYet, goTo } = context
  const [install, setInstall] = useState(fixture.install)
  const [message, setMessage] = useState(fixture.message)
  const [balance, setBalance] = useState(fixture.balance)
  const [editing, setEditing] = useState(fixture.editing ?? false)
  const [text, setText] = useState('')
  const provider = composerProviders.find(({ id }) => id === deepseekTarget.id)
  const [selection, setSelection] = useState({ ...composerSelections[deepseekTarget.id], usedPercent: null })
  if (!provider) return null
  return (
    <ConversationFrame
      header={{ title: '每周经营周报', back }}
      actions={<IconButton icon="square-pen" iconSize={18} label="新建对话" onClick={() => goTo('home')} />}
      footer={(
        <ConversationComposer
          text={text}
          placeholder="补充要求"
          provider={provider}
          selection={selection}
          running={false}
          attachments={[]}
          folders={composerFolders}
          folderId={null}
          skills={composerSkills}
          chosenSkillIds={[]}
          desktopControl="off"
          openFeatures={openFeatures}
          voice={{ status: 'needs-download', sizeLabel: '241 MB' }}
          onTextChange={setText}
          onSelectionChange={(change) => setSelection((current) => ({ ...settleSelection(provider, { ...current, ...change }), usedPercent: null }))}
          onSend={notYet}
          onStop={notYet}
          onUpload={notYet}
          onRemoveAttachment={notYet}
          onFolderChange={notYet}
          onBrowseFolder={notYet}
          onSkillToggle={notYet}
          onDesktopControl={notYet}
          onInspiration={notYet}
          onVoiceDownload={notYet}
          onVoiceCancelDownload={notYet}
          onVoiceStart={notYet}
          onVoiceFinish={notYet}
          onMicrophoneSettings={notYet}
          onCompact={notYet}
        />
      )}
    >
      {message && install ? (
        <PendingConversation
          platform={platform}
          target={deepseekTarget}
          install={install}
          installActions={buildInstallActions(setInstall)}
          message={message}
          editing={editing}
          sending={false}
          balance={balance}
          onRecharge={() => setBalance({ amount: '100.00', state: 'recharged' })}
          onSend={() => setMessage({ ...message, failure: undefined })}
          onRecheck={notYet}
          onEdit={() => setEditing(true)}
          onCancelEdit={() => setEditing(false)}
          onSaveEdit={(next) => {
            setMessage({ ...message, text: next })
            setEditing(false)
          }}
          onWithdraw={() => goTo('home')}
        />
      ) : (
        <>
          <UserBubble text={fixture.text ?? ''} />
          <AssistantRow logo={deepseekTarget.logo}><FolderPrompt title="选择经营数据所在的文件夹" onChooseFolder={notYet} sample={{ label: '使用示例数据', onUse: notYet }} /></AssistantRow>
        </>
      )}
    </ConversationFrame>
  )
}

const conversations = definePreviewPage<FirstRunFixture>({
  id: 'first-run',
  place: 'main',
  highlightId: 'history',
  data: firstRunFixtures.第一次打开08_安装前已发送,
  scenarios: Object.fromEntries(Object.entries(firstRunFixtures)
    .filter(([, { page }]) => page !== 'home')
    .map(([name, fixture]) => [name, { theme: fixture.theme, account: fixture.account ?? newAccount, newCustomer: true, data: fixture }])),
  draw: (fixture, context) => <FirstRunConversation fixture={fixture} context={context} />,
})

/** 首页本身的画面，由 PreviewApp 画首页，这里只交多出来的几样。 */
const homes: Readonly<Record<string, ShellLook & HomeLook>> = Object.fromEntries(Object.entries(firstRunFixtures)
  .filter(([, { page }]) => page === 'home')
  .map(([name, fixture]) => [name, {
    theme: fixture.theme,
    scene: fixture.theme === 'dark' ? { ...monday, time: 'night' } : monday,
    text: fixture.text,
    providerId: fixture.providerId,
    useHome: (context) => useFirstRunHome(fixture, context),
  }]))

export default { ...conversations, scenarios: { ...conversations.scenarios, ...homes } }
