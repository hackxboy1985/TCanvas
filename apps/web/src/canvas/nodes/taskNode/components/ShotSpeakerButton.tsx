import React from 'react'
import { $ } from '../../../i18n'
import './ShotSpeakerButton.css'

/** 项目分镜和自由画布共用同一声波开关，按镜头选择说话角色，不影响图片预览和拖动。 */
export function ShotSpeakerButton({ active, disabled, onToggle }: {
  active: boolean; disabled?: boolean; onToggle: () => void
}) {
  const label = active ? $('取消说话者') : $('设为说话者')
  return <button type="button" className="tc-shot-speaker nodrag nopan" aria-label={label} title={label}
    aria-pressed={active} disabled={disabled} draggable={false}
    onPointerDown={event => event.stopPropagation()}
    onDragStart={event => { event.preventDefault(); event.stopPropagation() }}
    onClick={event => { event.preventDefault(); event.stopPropagation(); onToggle() }}>
    <svg className="tc-shot-speaker-icon" aria-hidden="true" width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
      <circle cx="3.2" cy="8" r="1.15" fill="currentColor" stroke="none" />
      <path d="M6.6 4.9a4.6 4.6 0 0 1 0 6.2" />
      <path d="M9.4 2.9a8 8 0 0 1 0 10.2" />
    </svg>
  </button>
}
