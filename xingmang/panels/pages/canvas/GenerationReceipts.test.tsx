import { useState, type MouseEvent, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CanvasOutput, CanvasTurn } from '../../../core/canvas-contract'
import { sampleImageProviders, sampleSelections } from '../../fixtures/canvas'
import { toKitItems } from '../../host/pages/canvas/canvas-mapping'
import { Button, SettlingButton } from '../../ui/controls'
import { GenerationHistory } from './board/GenerationHistory'
import { ProductKitPage } from './ProductKitPage'

// 只把生成记录切到已打开的第一页，弹窗内容就地画。查询按钮仍然用页面自己的回调。
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return { ...actual, useState: vi.fn(actual.useState) }
})
vi.mock('../../ui/Dialog', () => ({ Dialog: ({ children }: { children: ReactNode }) => children }))
vi.mock('../../ui/controls', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../ui/controls')>()
  return { ...actual, Button: vi.fn(actual.Button), SettlingButton: vi.fn(actual.SettlingButton) }
})

const nothing = vi.fn()
const onCheck = vi.fn(async () => {})
const latest: CanvasOutput = { outputId: 'new', status: 'done', assetId: 'new.webp' }
const pending: CanvasOutput = { outputId: 'pending', status: 'unconfirmed' }
const unsaved: CanvasOutput = { outputId: 'unsaved', status: 'unsaved' }

function turn(place: CanvasTurn['place'], outputs: readonly CanvasOutput[]): CanvasTurn {
  return {
    place, turnId: 'turn-' + outputs[0].outputId, createdAt: '2026-12-29T08:00:00Z', prompt: '',
    modelId: 'm', modelName: '模型', referenceAssetIds: ['cup'], outputs,
  }
}

function drawKit(...outputs: CanvasOutput[]): string {
  const turns = outputs.map((output) => turn('kit', [{ ...output, kitItem: 'main' }]))
  return renderToStaticMarkup(
    <ProductKitPage productUrl="cup.webp" items={toKitItems(turns, 'cup', (id) => id)}
      options={{ image: sampleImageProviders, video: [], selections: sampleSelections, onSelectionChange: nothing, onRecharge: nothing, onChooseFolder: nothing }}
      onPickPicture={nothing} onGenerate={nothing} onCancel={nothing} onEdit={nothing} onDownload={nothing} onAddToBoard={nothing} onDownloadAll={nothing} onCheck={onCheck} />,
  )
}

function drawHistory(place: 'board' | 'edit', ...outputs: CanvasOutput[]): string {
  vi.mocked(useState).mockReturnValueOnce([12, nothing])
  return renderToStaticMarkup(
    <GenerationHistory turns={[turn(place, outputs)]} picture={(id) => id} onCheck={onCheck} onDownload={nothing} onAddToBoard={nothing} />,
  )
}

function click(label: string) {
  const button = vi.mocked(Button).mock.calls.find(([props]) => props.children === label)
  if (button?.[0].onClick) return button[0].onClick({} as MouseEvent<HTMLButtonElement>)
  const submit = vi.mocked(SettlingButton).mock.calls.find(([props]) => props.children === label)
  if (!submit) throw new Error('Missing button ' + label)
  submit[0].onSubmit()
}

beforeEach(() => vi.clearAllMocks())

describe('checked pictures after leaving the original result', () => {
  it.each([
    ['charged', '图找不回来，请联系客服。', '已扣费'],
    ['refunded', '没找到图。', '已退款，实际扣费为零'],
    ['not-charged', '没找到图。', '未扣费'],
  ] as const)('shows the %s receipt after reopening the kit, board and edit history', (charge, customerMessage, label) => {
    const checked: CanvasOutput = { outputId: 'old', status: 'failed', charge, customerMessage, chargeChecked: true }
    const kit = drawKit(checked, latest)
    expect(kit).toContain('src="new.webp"')
    for (const html of [kit, drawHistory('board', checked), drawHistory('edit', checked)]) {
      expect(html).toContain(customerMessage)
      expect(html).toContain(label)
      expect(html).not.toMatch(/可能已扣费|查询结果|重新保存/)
    }
  })

  it('shows a separate receipt for each old attempt while still offering a check for the pending one', () => {
    const html = drawKit(
      { outputId: 'charged', status: 'failed', charge: 'charged' }, pending,
      { outputId: 'refunded', status: 'failed', charge: 'refunded' }, latest,
    )
    expect(html).toMatch(/主图第 1 次.*已扣费.*联系客服.*主图第 2 次.*查询结果.*主图第 3 次.*已退款/)
    expect(html.match(/>查询结果</g)).toHaveLength(1)
    click('查询结果')
    expect(onCheck.mock.calls).toEqual([['pending', true]])
  })

  it.each(['board', 'edit'] as const)('keeps check and save separate in %s history', (place) => {
    const html = drawHistory(place, pending, unsaved, { outputId: 'old', status: 'failed', charge: 'charged' })
    click('查询结果')
    click('重新保存')
    expect(onCheck.mock.calls).toEqual([['turn-pending', 'pending', true], ['turn-pending', 'unsaved', undefined]])
    expect(html).toMatch(/已扣费.*联系客服/)
  })

  it.each([true, false])('disambiguates checking and saving a kit picture (older = %s)', (older) => {
    drawKit(...(older ? [pending, unsaved, latest] : [unsaved, pending]))
    click('查询结果')
    click('重新保存')
    expect(onCheck.mock.calls).toEqual([['pending', true], ['unsaved', undefined]])
  })
})
