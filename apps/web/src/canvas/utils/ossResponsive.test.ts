import { describe, expect, it } from 'vitest'
import { toOssResponsiveUrl } from './ossResponsive'

describe('画布响应式图片地址', () => {
  it.each(['X-Tos-Signature', 'x-tos-signature', 'X-Amz-Signature', 'X-Goog-Signature', 'Signature', 'sig'])(
    '保留已签名渠道图原始地址及编码：%s',
    (key) => {
      const url = `https://media.example.com/a%2Fb.png?expires=123&${key}=a%2Bb%3D#p`
      expect(toOssResponsiveUrl(url, 320)).toBe(url)
    },
  )

  it('签名位于首个参数时也不追加缩放', () => {
    const url = 'https://media.example.com/image.png?X-Tos-Signature=abc&X-Tos-Expires=123'
    expect(toOssResponsiveUrl(url, 320)).toBe(url)
  })

  it('普通 OSS 仍按档位缩放，已有处理参数不重复追加', () => {
    const url = 'https://bucket.oss-cn-hangzhou.aliyuncs.com/image.png'
    const thumb = `${url}?x-oss-process=image/resize,w_400`
    expect(toOssResponsiveUrl(url, 320)).toBe(thumb)
    expect(toOssResponsiveUrl(thumb, 800)).toBe(thumb)
    expect(toOssResponsiveUrl(`${url}?v=1`, 180)).toBe(`${url}?v=1&x-oss-process=image/resize,w_200`)
  })
})
