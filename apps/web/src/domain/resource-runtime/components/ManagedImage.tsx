import React from 'react'
import type { ResourceKind, ResourceOwnerSurface, ResourcePriority, ResourceVariantKey } from '../model/resourceTypes'
import { useImageResource } from '../hooks/useImageResource'
import { useViewportVisibility } from '../hooks/useViewportVisibility'

const TRANSPARENT_PIXEL_DATA_URL =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='

function resolveViewportMargin(priority: ResourcePriority): string {
  if (priority === 'critical') return '640px'
  if (priority === 'visible') return '360px'
  if (priority === 'prefetch') return '240px'
  return '120px'
}

type ManagedImageProps = {
  className: string
  src: string
  alt: string
  kind?: ResourceKind
  variantKey?: ResourceVariantKey
  priority?: ResourcePriority
  ownerNodeId?: string | null
  ownerSurface?: ResourceOwnerSurface
  ownerRequestKey?: string
  loading?: 'eager' | 'lazy'
  decoding?: 'sync' | 'async' | 'auto'
  fetchPriority?: 'high' | 'low' | 'auto'
  referrerPolicy?: React.ImgHTMLAttributes<HTMLImageElement>['referrerPolicy']
  draggable?: boolean
  style?: React.CSSProperties
  onLoad?: React.ReactEventHandler<HTMLImageElement>
  onError?: React.ReactEventHandler<HTMLImageElement>
}

export function ManagedImage(props: ManagedImageProps) {
  const {
    className,
    src,
    alt,
    kind = 'image',
    variantKey,
    priority = 'visible',
    ownerNodeId = null,
    ownerSurface,
    ownerRequestKey,
    loading = 'lazy',
    decoding = 'async',
    fetchPriority = 'low',
    referrerPolicy = 'no-referrer',
    draggable = false,
    style,
    onLoad,
    onError,
  } = props

  const visibilityGate = useViewportVisibility<HTMLImageElement>({
    enabled: Boolean(src) && priority !== 'critical',
    rootMargin: resolveViewportMargin(priority),
    freezeOnceVisible: true,
  })
  const bindImageRef = React.useCallback((node: HTMLImageElement | null) => {
    const refTarget = visibilityGate.ref as React.MutableRefObject<HTMLImageElement | null>
    refTarget.current = node
    if (!node) return
    node.setAttribute('fetchpriority', fetchPriority)
  }, [fetchPriority, visibilityGate.ref])
  const resourceEnabled = Boolean(src) && (priority === 'critical' || visibilityGate.isVisible)

  const resource = useImageResource({
    url: src,
    kind,
    variantKey,
    priority,
    enabled: resourceEnabled,
    ownerNodeId,
    ownerSurface,
    ownerRequestKey,
  })
  const renderUrl = resource.renderUrl || ''
  // worker fetch/解码失败（跨域 CORS、CSP 等）时 resource.state 为 failed；此时不能一直显示 1x1 透明 gif，
  // 回退成用原 URL 的普通 <img> 请求：普通图片请求不走 CORS，浏览器能按原图正常显示。
  const fallbackUrl = resource.state === 'failed' ? src : ''

  // 失败时保留诊断线索：worker fetch/解码失败的原因（如 CORS）不能静默丢失。
  React.useEffect(() => {
    if (resource.state === 'failed') {
      console.warn('[managed-image] 资源加载失败，已回退原图 <img>', { src, phase: resource.failurePhase, error: resource.lastError })
    }
  }, [resource.state, resource.failurePhase, resource.lastError, src])

  return (
    <img
      ref={bindImageRef}
      className={className}
      src={renderUrl || fallbackUrl || TRANSPARENT_PIXEL_DATA_URL}
      alt={alt}
      draggable={draggable}
      loading={loading}
      decoding={decoding}
      referrerPolicy={referrerPolicy}
      style={style}
      onLoad={onLoad}
      onError={onError}
    />
  )
}
