import { BrandIcon, type ChoiceSection } from '../../ui'
import { chatModelDisplayName, uniqueChatModelEntries } from './model-names'
import { chatModelVendor, chatModelVendors, type ChatCatalogEntry } from './state'

// inImageGroup：出图、出视频的菜单传进来，同名的几个型号先留图片分组里有的（preferredChatModelEntry）；聊天菜单不传。
export interface ChatModelMenuOptions { value: string; onChange: (model: string) => void; inImageGroup?: (group: string) => boolean; testIdPrefix?: string }

function noImageGroup() { return false }

/**
 * 选模型的菜单（创作页输入框、分镜视频的两个选模型、镜头出图共用）：按厂商分节，一行是厂商的标加模型名，不写分组
 * （yoyo 2026-12-10）。选了哪个照旧按 pickChatGroup 挑分组计费，只是不再写出来。换了名字的（Nano Banana）鼠标停上去
 * 看得到型号原名，跟用量明细里记的对得上。
 */
export function chatModelMenuSections(catalog: readonly ChatCatalogEntry[], { value, onChange, inImageGroup = noImageGroup, testIdPrefix }: ChatModelMenuOptions): ChoiceSection[] {
  return chatModelVendors
    .map((vendor) => ({ vendor, entries: uniqueChatModelEntries(catalog.filter((entry) => chatModelVendor(entry.model) === vendor), inImageGroup) }))
    .filter((section) => section.entries.length > 0)
    .map(({ vendor, entries }) => ({
      label: vendor,
      value,
      onChange,
      options: entries.map((entry) => {
        const label = chatModelDisplayName(entry.model)
        return { value: entry.model, label, icon: <BrandIcon model={entry.model} size={16} unknown="blank" />, title: label === entry.model ? undefined : entry.model }
      }),
      testId: testIdPrefix ? `${testIdPrefix}-${chatModelVendors.indexOf(vendor)}` : undefined,
    }))
}
