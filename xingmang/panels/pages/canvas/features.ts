import type { BoardNodeKind } from './board/board-model'
import type { CanvasFeatures, CanvasSection, EditTool } from './types'

/** 左栏里的一页能不能进。没做好的整个不列出来，不画成灰的。 */
export function sectionAvailable(section: CanvasSection, features: CanvasFeatures): boolean {
  switch (section) {
    case 'image': return features.image
    case 'kit': return features.kit
    case 'video': return features.video
    case 'upscale': return features.upscale
    case 'prompts': return features.prompts
    case 'templates': return features.templates
    // 修改图片里的裁剪在本机做，什么都没接也能用。
    default: return true
  }
}

export function nodeKindAvailable(kind: BoardNodeKind, features: CanvasFeatures): boolean {
  if (kind === 'video') return features.video && Boolean(features.videoFiles)
  if (kind === 'audio') return Boolean(features.audio)
  return true
}

export function editToolAvailable(tool: EditTool, features: CanvasFeatures): boolean {
  if (tool === 'crop') return true
  return tool === 'cutout' ? features.cutout : features.image
}
