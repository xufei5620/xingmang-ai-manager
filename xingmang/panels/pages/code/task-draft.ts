/** 任务清单里写了还没添加的那一行。返回上一页、切到别的应用再回来都还在，添加成了才清。 */
export interface TaskDraft {
  read(): string
  write(text: string): void
  subscribe(listener: () => void): () => void
}

export function createTaskDraft(): TaskDraft {
  const listeners = new Set<() => void>()
  let text = ''
  return {
    read: () => text,
    write(next) {
      if (next === text) return
      text = next
      for (const listener of listeners) listener()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

const kept = new WeakMap<object, TaskDraft>()

export function hasTaskDraft(accountScope: object): boolean {
  return Boolean(kept.get(accountScope)?.read().trim())
}

/** 按这一次登录的人分开，换了人看不到上一个人写的。 */
export function taskDraftOf(accountScope: object): TaskDraft {
  const known = kept.get(accountScope)
  if (known) return known
  const draft = createTaskDraft()
  kept.set(accountScope, draft)
  return draft
}
