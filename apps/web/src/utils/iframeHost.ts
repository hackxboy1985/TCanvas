/**
 * 判断当前文档是否运行在宿主 iframe 中，并提供嵌入态的宿主导航。
 *
 * <p>Lens 的画布首页用 iframe 嵌入自由画布/剧画布：嵌入态左上角显示「返回列表」按钮回到
 * Lens 画布首页；画布内部的「返回短剧」「返回分镜板」按钮应隐藏，避免在 iframe 内再套一层 Lens 页面。</p>
 *
 * @returns true 表示当前页面位于宿主 iframe 中
 */
export function isInHostIframe(): boolean {
  if (typeof window === 'undefined') return false
  try {
    return window.parent !== window
  } catch {
    // 跨域父窗口时无法读取 parent 的属性，但仍是嵌入态
    return true
  }
}

/**
 * 嵌入态「返回列表」：在宿主窗口内切回 Lens 画布首页（Lens 使用 hash 路由）。
 *
 * <p>嵌入时只能改宿主窗口的 hash 触发路由，不能直接把 URL 改成 /project/canvas 路径，
 * 否则会绕过 hash 路由。跨域宿主无法操作时不做错误兜底。</p>
 */
export function navigateHostToCanvasHome(): void {
  if (typeof window === 'undefined') return
  const host = window.parent !== window ? window.parent : window
  try {
    host.location.hash = '#/project/canvas'
  } catch {
    // 跨域宿主无法操作其路由；不把 Lens 页面错误加载进画布 iframe
  }
}
