import React from 'react'

/** 技能按钮图标入参 */
type IconSkillBookProps = {
  /** 图标渲染尺寸，宽高一致（默认 16px） */
  size?: number
  /** 外层注入的语义类名（如 tc-ai-chat__skill-toggle-icon） */
  className?: string
}

/**
 * 技能按钮图标：内联 SVG（16×16，currentColor 跟随文字颜色）
 * 说明：不使用图标库运行时，避免新增依赖；颜色由 className 控制的文字颜色继承
 */
export const IconSkillBook: React.FC<IconSkillBookProps> = ({ size = 16, className }) => (
  <svg
    className={className}
    xmlns="http://www.w3.org/2000/svg"
    viewBox="0 0 16 16"
    width={size}
    height={size}
    aria-hidden="true"
    focusable="false"
  >
    <path
      d="M8.4 1.33c.15 0 .27.12.27.27v.67c0 .14-.12.26-.27.26H3.55c-.2 0-.35.16-.35.36v7.4q.51-.29 1.13-.3h8.47V7.6c0-.15.12-.27.27-.27h.66c.15 0 .27.12.27.27V14c0 .34-.26.63-.6.66H4.21a2.3 2.3 0 0 1-2.19-2H2V2.9c0-.8.61-1.47 1.4-1.55h5M4.33 11.2a1.13 1.13 0 0 0 0 2.27h8.47V11.2zm7.4-9.91a.3.3 0 0 1 .54 0 4.7 4.7 0 0 0 2.44 2.44.3.3 0 0 1 0 .54 4.7 4.7 0 0 0-2.44 2.44.3.3 0 0 1-.54 0 4.7 4.7 0 0 0-2.44-2.44.3.3 0 0 1 0-.54 4.7 4.7 0 0 0 2.44-2.44"
      fill="currentColor"
    />
  </svg>
)
