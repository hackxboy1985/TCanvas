import { useRFStore } from '../store'
import { $ } from '../i18n'

/** 免剧画布的节点只切换自己的主结果，不修改项目分镜、来源队列或历史文件。 */
export function adoptFreeCanvasResult({ nodeId, resultType, resultUrl }: {
  nodeId: string; resultType: 'video' | 'image'; resultUrl: string
}) {
  const state = useRFStore.getState()
  const data = state.nodes.find(node => node.id === nodeId)?.data
  if (!data || data.kind !== resultType || !/^https?:\/\//i.test(resultUrl)) throw new Error($('任务结果与当前节点不匹配'))
  const video = resultType === 'video'
  const old = video ? data.videoUrl : data.imageUrl
  const list = video ? data.videoResults : data.imageResults
  const items: Array<Record<string, unknown>> = Array.isArray(list) ? [...list] : []
  if (old && !items.some(item => item.url === old)) items.push({ url: old })
  let index = items.findIndex(item => item.url === resultUrl)
  if (index < 0) index = items.push({ url: resultUrl }) - 1
  state.updateNodeData(nodeId, video ? {
    videoResults: items, videoUrl: resultUrl, videoPrimaryIndex: index, videoThumbnailUrl: null, clipRange: null,
  } : { imageResults: items, imageUrl: resultUrl, imagePrimaryIndex: index })
}
