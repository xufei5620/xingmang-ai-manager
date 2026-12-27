import { useEffect } from 'react'
import { MenuRow } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { SkillTile } from '../../ui/SkillTile'
import type { ComposerSkill } from './types'

export interface SkillMenuState {
  /** ready 以外都不列技能，只写 message。 */
  status: 'loading' | 'failed' | 'unavailable' | 'ready'
  /** 正在读、没读到、一个都没装，或者这个 AI 用不了。 */
  message?: string
  /** 换成用得了技能的那一家，或者去把这一家装好。 */
  action?: { label: string; onSelect(): void }
  /** 打开这一层时叫一次：技能可能刚在别处装上、删掉。 */
  onOpen(): void
  onReload(): void
  onOpenPage?(): void
}

interface SkillsMenuProps {
  skills: ReadonlyArray<ComposerSkill>
  chosenSkillIds: ReadonlyArray<string>
  /** 不给就只列 `skills`。 */
  menu?: SkillMenuState
  onSkillToggle(id: string): void
}

/** “使用技能”里面的内容。名字和说明是写技能的人写的，只当文字显示。 */
export function SkillsMenu({ skills, chosenSkillIds, menu, onSkillToggle }: SkillsMenuProps) {
  useEffect(() => {
    menu?.onOpen()
  }, [])
  const listed = menu === undefined || menu.status === 'ready' ? skills : []
  return (
    <>
      {menu?.message !== undefined && <div className="composer-skills-note" role="status">{menu.message}</div>}
      {listed.length > 0 && (
        <div className="composer-skills">
          {listed.map(({ id, name, summary, icon, color, background }) => (
            <button key={id} type="button" role="menuitemcheckbox" aria-checked={chosenSkillIds.includes(id)} className="xm-menu-row" title={summary} onClick={() => onSkillToggle(id)}>
              <SkillTile icon={icon} color={color} background={background} size={26} />
              <span className="xm-spacer"><b>{name}</b>{summary && <small>{summary}</small>}</span>
              {chosenSkillIds.includes(id) && <Icon name="check" size={16} className="xm-menu-check" />}
            </button>
          ))}
        </div>
      )}
      {menu?.action && <MenuRow icon="arrow-right-left" label={menu.action.label} onSelect={menu.action.onSelect} />}
      {menu?.status === 'failed' && <MenuRow icon="refresh-cw" label="重新读取" onSelect={menu.onReload} />}
      {menu?.message !== undefined && menu.status !== 'loading' && menu.onOpenPage && <MenuRow icon="puzzle" label="去技能插件" onSelect={menu.onOpenPage} />}
    </>
  )
}
