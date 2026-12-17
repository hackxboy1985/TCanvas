/**
 * 自由节点画布模式判定（/canvas/?free=1）。
 *
 * <p>由 Lens 左侧导航「画布」打开：不带 dramaId/episode，不加载 Lens 剧业务数据，
 * 但画布仍通过同源 Admin-Token cookie 调用 Lens 免剧接口（转剧本、拆分镜、模型目录等）。</p>
 *
 * <p>集中一处供路由、模型目录、节点预设等判定，避免各处口径漂移。</p>
 */

/** 是否处于自由节点画布模式 */
export function isFreeformCanvasMode(): boolean {
  if (typeof window === 'undefined') return false
  const path = window.location.pathname || ''
  if (path !== '/canvas' && path !== '/canvas/' && !path.startsWith('/canvas/')) return false
  return new URLSearchParams(window.location.search).get('free') === '1'
}
