/** 中文后面接英文名字时空一格：“正在检测 Git”，接中文不空。 */
export function joinName(prefix: string, name: string): string {
  return /^[a-z0-9]/i.test(name) ? `${prefix} ${name}` : `${prefix}${name}`
}
