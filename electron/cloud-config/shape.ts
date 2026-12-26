import { isRecord } from '../input-guards'

// 两份配置里的对象都是封闭的：多一个不认识的键，整条就不要。多出来的键正是「给客户端塞一个网址或一段脚本」
// 的入口（05 第 3.3 节），所以这里不做「忽略不认识的」。

/** 自有键齐全、没有多余的键才算数；__proto__ 这类键也当成多余的键。 */
export function hasExactKeys<Required extends string, Optional extends string = never>(
  value: unknown,
  required: readonly Required[],
  optional: readonly Optional[] = [],
): value is Record<Required, unknown> & Partial<Record<Optional, unknown>> {
  if (!isRecord(value) || Array.isArray(value)) return false
  const known = new Set<string>([...required, ...optional])
  const keys = Object.keys(value)
  return keys.every((key) => known.has(key)) && required.every((key) => Object.hasOwn(value, key))
}

export function isBoundedText(value: unknown, minimum: number, maximum: number): value is string {
  // 按字数算，跟 JSON Schema 的 maxLength 同一个口径：一个表情算一个字，不算两个。
  return typeof value === 'string' && value.length <= maximum * 2 && countCharacters(value) >= minimum && countCharacters(value) <= maximum
}

export function countCharacters(value: string): number {
  return [...value].length
}

export function matches(value: unknown, pattern: RegExp, maximum = 256): value is string {
  return typeof value === 'string' && value.length <= maximum && pattern.test(value)
}

export function isOneOf<Value extends string | number>(value: unknown, allowed: readonly Value[]): value is Value {
  return (allowed as readonly unknown[]).includes(value)
}

export function isIntegerBetween(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= minimum && value <= maximum
}

export function isArrayOf<Item>(
  value: unknown,
  minimum: number,
  maximum: number,
  check: (item: unknown) => item is Item,
): value is Item[] {
  return Array.isArray(value) && value.length >= minimum && value.length <= maximum && value.every(check)
}

export function isUnique(values: readonly unknown[]): boolean {
  return new Set(values).size === values.length
}

/** 可选的键：没写算对，写了就得合格。写成 null 不算没写。 */
export function isAbsentOr(value: unknown, check: (value: unknown) => boolean): boolean {
  return value === undefined || check(value)
}
