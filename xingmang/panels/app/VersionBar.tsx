export interface VersionBarProps {
  /** 还没读到时不给，先空着。 */
  current?: string
  onOpen(): void
}

/** 窗口最下面那一条，右下角只写版本号，点开是设置里的“版本更新”。主面板到它上面为止，哪一页的内容都不会跟它叠在一起。 */
export function VersionBar({ current, onOpen }: VersionBarProps) {
  return <footer className="xm-versionbar">{current !== undefined && <button type="button" title="版本更新" onClick={onOpen}>版本 {current}</button>}</footer>
}
