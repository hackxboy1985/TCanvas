import React from 'react'
import { $ } from '../../../i18n'

export const SHOT_HEADER_HEIGHT = 44

type ShotOrderHeaderProps = {
  order: number | '-'
  selected?: boolean
  isDark?: boolean
  zoom: number
  aboveOverlay?: boolean
  duration?: React.ReactNode
  children?: React.ReactNode
}

/** 自由画布只显示真实的一基分镜号，不用节点顺序或名称推算。 */
export function freeVideoShotOrder(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/** 快照已有同号标题时只展示公共编号，保留其他自定义名称。 */
export function shotPreviewLabel(label: string, order: number): string {
  const compact = label.replace(/\s/g, '')
  return compact === `${$('分镜')}${order}` || compact === `${$('分镜#')}${order}` ? '' : label
}

/** 剧画布和自由画布共用分镜标题；限制缩放补偿，避免挤占视频区。 */
export function ShotOrderHeader({ order, selected, isDark, zoom, aboveOverlay, duration, children }: ShotOrderHeaderProps) {
  const titleScale = zoom > 0 && zoom < 1 ? Math.min(1 / zoom, 1.6) : 1
  return (
    <div
      className="lens-shot-header-scale-box"
      style={{
        height: SHOT_HEADER_HEIGHT * titleScale,
        flex: '0 0 auto',
        position: 'relative',
        // 高于生成遮罩（层级 40），避免编号在排队或生成时被毛玻璃模糊。
        zIndex: aboveOverlay ? 41 : undefined,
        overflow: 'hidden',
      }}
    >
      <div
        className="lens-shot-header"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          height: SHOT_HEADER_HEIGHT,
          padding: '0 12px',
          borderBottom: '1px solid rgba(127,127,127,0.18)',
          // 标题基准字号 22px：与时长胶囊、选中胶囊同一视觉尺度，反缩放后也不至于撑满标题栏
          fontSize: 22,
          fontWeight: 600,
          lineHeight: 1.25,
          ...(titleScale > 1
            ? { transform: `scale(${titleScale})`, transformOrigin: 'top left', width: `${100 / titleScale}%` }
            : null),
        }}
      >
        <span className="lens-shot-order" style={{ display: 'inline-flex', alignItems: 'baseline' }}>
          {/* 「分镜X」标题本身套胶囊样式（与时长胶囊同构），选中时高亮为品类蓝；不再额外渲染「选中」标签 */}
          <span
            className="lens-shot-order-chip"
            style={selected ? {
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontWeight: 600,
              fontSize: 22,
              color: isDark ? '#EAF2FF' : '#1D4ED8',
              background: isDark ? 'linear-gradient(135deg,#1B3A6B,#24508C)' : 'rgba(37,99,235,0.12)',
              border: isDark ? '1px solid rgba(96,165,250,0.62)' : '1px solid rgba(37,99,235,0.32)',
              padding: '1px 10px',
              borderRadius: 999,
              lineHeight: 1.25,
            } : undefined}
          >
            {$('分镜')}{order}
          </span>
          {duration}
        </span>
        {children}
      </div>
    </div>
  )
}
