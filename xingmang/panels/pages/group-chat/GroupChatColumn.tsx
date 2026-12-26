import { useRef, useState } from 'react'
import type { GroupChatMemberView, GroupChatView } from '../../../core/group-chat-contract'
import { ColumnEntry, ColumnFolder, ColumnSection } from '../../app/AppLayout'
import { classNames } from '../../ui/class-names'
import { IconButton, MenuRow } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { mostUrgent, StatusMark } from '../../ui/marks'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ProviderLogo } from '../../ui/ProviderLogo'
import { arrangeGroups, isAdopted, logoOf, markOfGroup, markOfMember, summarizeGroup } from './group-chat-state'
import type { GroupChatProject } from './types'

interface GroupChatColumnProps {
  groups: ReadonlyArray<GroupChatView>
  projects: ReadonlyArray<GroupChatProject>
  currentGroupId: string | null
  /** 正在全屏看哪一家。 */
  zoomedId: string | null
  onOpenGroup(groupId: string): void
  onOpenMember(groupId: string, providerId: string): void
  unreadable?: number
  onUndo(groupId: string): void
  onRequestDelete(groupId: string): void
}

function GroupAvatar({ members }: { members: ReadonlyArray<GroupChatMemberView> }) {
  return (
    <span className="group-chat-avatar">
      {members.map(({ providerId }) => {
        const logo = logoOf(providerId)
        return <i key={providerId}>{logo && <ProviderLogo name={logo} size={members.length > 4 ? 9 : 12} onLight />}</i>
      })}
    </span>
  )
}

function MemberState({ group, member }: { group: GroupChatView; member: GroupChatMemberView }) {
  const mark = markOfMember(member)
  if (mark) return <StatusMark status={mark} />
  if (member.state === 'stopped') return <span className="group-chat-member-state">已停止</span>
  if (group.adoption?.providerId === member.providerId) return <span className={classNames('group-chat-member-state', isAdopted(group, member) && 'adopted')}>{isAdopted(group, member) ? '已采用' : '有新版本'}</span>
  return member.versions.length > 1 ? <span className="group-chat-member-state">{member.versions.length} 版</span> : null
}

function GroupRow({ group, selected, zoomedId, onOpen, onOpenMember, onUndo, onRequestDelete }: { group: GroupChatView; selected: boolean; zoomedId: string | null; onOpen(): void; onOpenMember(providerId: string): void; onUndo(): void; onRequestDelete(): void }) {
  const [open, setOpen] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const more = useRef<HTMLButtonElement>(null)
  const mark = markOfGroup(group)
  return (
    <div>
      <div className="group-chat-row">
        <button type="button" className="group-chat-toggle" aria-expanded={open} aria-label={`${open ? '收起' : '展开'} ${group.title}`} title={open ? '收起' : '展开'} onClick={() => setOpen(!open)}><Icon name="chevron-right" size={14} className="xm-fold-arrow" /></button>
        <ColumnEntry
          className="group-chat-entry"
          media={<GroupAvatar members={group.members} />}
          label={group.title}
          title={`${group.title}：${summarizeGroup(group)}`}
          selected={selected && !(open && zoomedId !== null)}
          trailing={mark && <StatusMark status={mark} />}
          onOpen={onOpen}
        />
        <IconButton ref={more} icon="ellipsis" iconSize={16} label={`更多，${group.title}`} title="更多" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen(true)} />
      </div>
      <div className="xm-fold" data-open={open} inert={!open}>
        <div>
          <div className="group-chat-members">
            {group.members.map((member) => {
              const logo = logoOf(member.providerId)
              return (
                <button key={member.providerId} type="button" className="group-chat-member" aria-current={selected && zoomedId === member.providerId ? 'true' : undefined} title={`查看 ${member.displayName}`} onClick={() => onOpenMember(member.providerId)}>
                  <span className="group-chat-member-logo">{logo && <ProviderLogo name={logo} size={12} onLight />}</span>
                  <span className="xm-column-label">{member.displayName}</span>
                  <MemberState group={group} member={member} />
                </button>
              )
            })}
          </div>
        </div>
      </div>
      {menuOpen && (
        <Popover compact anchor={more} width={180} label={group.title} onClose={() => setMenuOpen(false)}>
          <PopoverCard>
            {group.adoption && <MenuRow icon="undo-2" label="撤销上次写入" onSelect={() => { setMenuOpen(false); onUndo() }} />}
            <MenuRow icon="trash-2" label="删除" onSelect={() => { setMenuOpen(false); onRequestDelete() }} />
          </PopoverCard>
        </Popover>
      )}
    </div>
  )
}

export function GroupChatColumn({ groups, projects, currentGroupId, zoomedId, onOpenGroup, onOpenMember, unreadable = 0, onUndo, onRequestDelete }: GroupChatColumnProps) {
  const { folders, others } = arrangeGroups(groups, projects)
  const currentFolder = folders.find((folder) => folder.groups.some(({ groupId }) => groupId === currentGroupId))?.key ?? folders[0]?.key
  /** 客户自己收起、展开过的；没动过的只展开现在看的那一个。 */
  const [toggled, setToggled] = useState<Readonly<Record<string, boolean>>>({})
  const [sections, setSections] = useState({ projects: true, others: true })
  const isOpen = (key: string) => toggled[key] ?? key === currentFolder
  const marksIn = (inside: ReadonlyArray<GroupChatView>) => mostUrgent(inside.map(markOfGroup))
  const drawRow = (group: GroupChatView) => (
    <GroupRow
      key={group.groupId}
      group={group}
      selected={group.groupId === currentGroupId}
      zoomedId={group.groupId === currentGroupId ? zoomedId : null}
      onOpen={() => onOpenGroup(group.groupId)}
      onOpenMember={(providerId) => onOpenMember(group.groupId, providerId)}
      onUndo={() => onUndo(group.groupId)}
      onRequestDelete={() => onRequestDelete(group.groupId)}
    />
  )
  return (
    <>
      {folders.length > 0 && (
        <ColumnSection
          title="我的项目"
          open={sections.projects}
          status={marksIn(folders.flatMap((folder) => folder.groups))}
          onToggle={() => setSections({ ...sections, projects: !sections.projects })}
          onCollapseAll={folders.some(({ key }) => isOpen(key)) ? () => setToggled(Object.fromEntries(folders.map(({ key }) => [key, false]))) : undefined}
        >
          {folders.map(({ key, name, icon, background, groups: inside }) => (
            <ColumnFolder
              key={key}
              name={name}
              icon={icon}
              background={background}
              open={isOpen(key)}
              selected={!isOpen(key) && inside.some(({ groupId }) => groupId === currentGroupId)}
              status={marksIn(inside)}
              onToggle={() => setToggled({ ...toggled, [key]: !isOpen(key) })}
            >
              <div className="group-chat-list">{inside.map(drawRow)}</div>
            </ColumnFolder>
          ))}
        </ColumnSection>
      )}
      {others.length > 0 && (
        <ColumnSection title="其他群聊" open={sections.others} status={marksIn(others)} onToggle={() => setSections({ ...sections, others: !sections.others })}>
          <div className="group-chat-list">{others.map(drawRow)}</div>
        </ColumnSection>
      )}
      {unreadable > 0 && <p className="group-chat-unreadable" role="status">{unreadable} 个群聊暂时无法读取，内容仍在电脑上。</p>}
    </>
  )
}
