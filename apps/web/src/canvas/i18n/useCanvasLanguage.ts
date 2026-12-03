/**
 * 画布语言的 React 订阅 Hook。
 *
 * <p>单独成文件的原因：i18n/index.ts 会被 api/store 等非 React 模块在很早的时机导入，
 * 若在该文件里 import React，会改变打包分块依赖（曾导致 app-api chunk 与画布 chunk
 * 循环引用、运行时报 "Cannot read properties of undefined (reading 'useState')"）。
 * 这里只把需要 React 的订阅逻辑隔离出来，运行时模块保持零 React 依赖。</p>
 */
import { useSyncExternalStore } from 'react'
import { getCurrentLanguage, subscribeLanguage, type CanvasLanguage } from './index'

/** SSR 阶段的稳定快照：没有 localStorage/浏览器语言时固定按中文处理 */
function getServerLanguageSnapshot(): CanvasLanguage {
  return 'zh'
}

/**
 * 订阅当前画布语言（响应式）。
 *
 * <p>用 useSyncExternalStore 订阅模块级语言状态：setLanguage 后所有调用方立即重渲染，
 * 从而让节点内 $() / $t() 的渲染期文案无需刷新页面即可切换。
 * getSnapshot 返回字符串常量，快照天然稳定，不会触发无限渲染。</p>
 *
 * @returns 当前语言 zh / en
 */
export function useCanvasLanguage(): CanvasLanguage {
  return useSyncExternalStore(subscribeLanguage, getCurrentLanguage, getServerLanguageSnapshot)
}
