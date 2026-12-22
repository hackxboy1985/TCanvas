import { useEffect, useState } from 'react'
import { Button, Group, Loader, Modal, Stack, Text, TextInput } from '@mantine/core'
import { useDebouncedValue } from '@mantine/hooks'
import { listVoices, type VoicePage } from '../../projects/freeformRun'
import { $ } from '../i18n'

export type Voice = VoicePage['rows'][number]

/** 仅在弹窗打开时请求音色，翻页和搜索时撤销旧请求。 */
export default function VoicePicker({ onClose, onSelect }: { onClose: () => void; onSelect: (voice: Voice) => void }) {
  const [query, setQuery] = useState('')
  const [keyword] = useDebouncedValue(query, 300)
  const [page, setPage] = useState(1)
  const [result, setResult] = useState<VoicePage>()
  const [pageSize, setPageSize] = useState(0)
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    setError('')
    setResult(undefined)
    if (query === keyword) {
      listVoices(page, keyword, controller.signal).then(data => {
        if (controller.signal.aborted) return
        if (page === 1) setPageSize(data.rows.length)
        setResult(data)
      }).catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason))
      })
    }
    return () => controller.abort()
  }, [keyword, page, query])

  return <Modal className="voice-picker nodrag nopan nowheel" opened onClose={onClose} title={$('音色库')} size="lg" centered>
    <Stack className="voice-picker-content" gap="sm" onKeyDown={event => event.stopPropagation()}>
      <TextInput className="voice-picker-query" aria-label={$('搜索音色')} placeholder={$('搜索音色')} value={query}
        onChange={event => { setQuery(event.currentTarget.value); setPage(1) }} />
      {error ? <Text className="voice-picker-error" c="red" role="alert">{error}</Text> : !result ?
        <Loader className="voice-picker-loading" size="sm" /> : <>
          <Stack className="voice-picker-list" mah="52vh" gap="xs" style={{ overflowY: 'auto' }}>
            {!result.rows.length && <Text className="voice-picker-empty">{$('未找到音色')}</Text>}
            {result.rows.map(voice => <Group className="voice-picker-row" key={voice.audioId} wrap="nowrap" gap="xs">
              <Text className="voice-picker-name" flex={1} truncate title={voice.name}>{voice.name}</Text>
              <audio className="voice-picker-preview" controls preload="none" aria-label={voice.name} src={voice.url}
                onPlay={event => {
                  const current = event.currentTarget
                  current.closest('.voice-picker-list')?.querySelectorAll('audio').forEach(item => {
                    if (item !== current) item.pause()
                  })
                }} />
              <Button className="voice-picker-select" size="xs" onClick={() => onSelect(voice)}>{$('使用')}</Button>
            </Group>)}
          </Stack>
          <Group className="voice-picker-pages" justify="space-between">
            <Button className="voice-picker-prev" variant="subtle" disabled={page === 1} onClick={() => setPage(page - 1)}>{$('上一页')}</Button>
            <Text className="voice-picker-number" size="sm">{page} / {pageSize ? Math.ceil(result.total / pageSize) : 1}</Text>
            <Button className="voice-picker-next" variant="subtle" disabled={!result.rows.length || page * pageSize >= result.total} onClick={() => setPage(page + 1)}>{$('下一页')}</Button>
          </Group>
        </>}
    </Stack>
  </Modal>
}
