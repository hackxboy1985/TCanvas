/**
 * lens 画布内置 AI 能力（前端「能力」菜单）。
 *
 * <p>能力清单由 lens 后端 `GET /api/canvas/agent/skills` 提供（12 个 tapcanvas skills 拷贝，
 * 见 zsapps-admin/src/main/resources/canvas-agent/skills/）；前端展示 name/description 与
 * quickMenu/favorite/mine 三个弹层分组标记，对话请求只传 key，服务端按白名单读取正文注入 systemPrompt。</p>
 */
export type LensAgentSkill = {
  /** 能力 key（tapcanvas-* skill 目录名） */
  key: string
  /** 中文展示名 */
  name: string
  /** 能力说明 */
  description: string
  /** 是否在 Agent 对话技能弹窗「通用」Tab 展示（后端 quick_menu=1） */
  quickMenu: boolean
  /** 当前用户是否已收藏 */
  favorite: boolean
  /** 是否本人创建（「我的」Tab） */
  mine: boolean
}
