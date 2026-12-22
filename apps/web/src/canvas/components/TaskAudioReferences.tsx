import React from 'react'
import { $t } from '../i18n'
import type { TaskAudioReference } from '../utils/taskContentImages'
import './TaskAudioReferences.css'

/** 两处任务历史共用同一编号和原生试听控件，不预加载历史音频。 */
export function TaskAudioReferences({ references, className }: { references: TaskAudioReference[]; className: string }) {
  if (!references.length) return null
  return (
    <div className={className}>
      {references.map(({ index, url }) => {
        const label = $t('参考音频 {{index}}', { index })
        return (
          <div className="lens-task-audio-refs__row" key={index + ':' + url}>
            <span className="lens-task-audio-refs__label">{label}</span>
            <audio className="lens-task-audio-refs__player" controls preload="none" src={url} aria-label={label} />
          </div>
        )
      })}
    </div>
  )
}
