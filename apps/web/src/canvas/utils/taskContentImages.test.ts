import { expect, it } from 'vitest'
import { taskContentAudios, taskContentImages } from './taskContentImages'

it('保留历史请求的图片顺序，不把音频、文本、异常地址当作参考图', () => {
  expect(taskContentImages([
    { type: 'image_url', image_url: { url: 'https://example.org/a.jpg' } },
    { type: 'text', text: '镜头内容' },
    { type: 'audio_url', audio_url: { url: 'https://example.org/a.mp3' } },
    { type: 'image_url', image_url: { url: 'javascript:void(0)' } },
    { type: 'image_url', image_url: '/b.png' },
  ])).toEqual(['https://example.org/a.jpg', '/b.png'])
  expect(taskContentImages(null)).toEqual([])
})

it('多模态音频优先于 audios，按音频独立编号并保留重复引用，不推断角色', () => {
  expect(taskContentAudios([
    { type: 'text', text: '阿明使用音频1' },
    { type: 'audio_url', audio_url: { url: ' https://example.org/a.mp3?sign=a%2Bb ' } },
    { type: 'image_url', image_url: '/b.png' },
    { type: 'audio_url', audio_url: 'https://example.org/a.mp3?sign=a%2Bb' },
  ], ['/other.wav'])).toEqual([
    { index: 1, url: 'https://example.org/a.mp3?sign=a%2Bb' },
    { index: 2, url: 'https://example.org/a.mp3?sign=a%2Bb' },
  ])
})

it('扁平 audios 支持字符串、对象和站内路径，不读其他字段', () => {
  expect(taskContentAudios(undefined, ['/a.wav', { url: 'http://example.org/b' }])).toEqual([
    { index: 1, url: '/a.wav' }, { index: 2, url: 'http://example.org/b' },
  ])
  expect(taskContentAudios(null, { url: '/outside.mp3' })).toEqual([])
})

it('不安全或损坏的音频不进入播放器，不挪动后续编号或替换来源', () => {
  const invalid = ['//example.org', '/\\example.org', '/\n/example.org', 'javascript:alert(1)', 'data:audio/a',
    'blob:test', 'https://user:pass@example.org', 'https://', 'https:///bad', { url: 42 }, null]
  expect(taskContentAudios([], invalid)).toEqual([])
  const content = [{ type: 'audio_url', audio_url: '//example.org' }]
  expect(taskContentAudios(content, ['/other.wav'])).toEqual([])
  expect(taskContentAudios([...content, { type: 'audio_url', audio_url: '/ok' }])).toEqual([{ index: 2, url: '/ok' }])
})
