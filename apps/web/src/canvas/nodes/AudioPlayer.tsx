import { useEffect, useState, type RefObject } from 'react'
import { ActionIcon, Text } from '@mantine/core'
import { IconPlayerPause, IconPlayerPlay, IconVolume, IconVolumeOff } from '@tabler/icons-react'
import { $ } from '../i18n'

/** 按媒体时钟显示分钟和秒，未知总时长不伪造为零。 */
function clock(seconds: number) {
  return [Math.floor(seconds / 60), Math.floor(seconds % 60)].map(part => String(part).padStart(2, '0')).join(':')
}

type PlayerProps = { player: RefObject<HTMLAudioElement>; url: string; missing: string }

/** 按音源独立挂载；播放状态只存在节点内，不触发画布保存。 */
export default function AudioPlayer({ player, url, missing }: PlayerProps) {
  const [playing, setPlaying] = useState(false)
  const [duration, setDuration] = useState(0)
  const [time, setTime] = useState(0)
  const [volume, setVolume] = useState(1)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const media = player.current
    return () => { if (media && !media.paused) media.pause() }
  }, [player])

  /** 媒体错误后用户可主动重新加载当前地址。 */
  async function toggle() {
    const media = player.current
    if (!media) return
    if (!media.paused) return media.pause()
    setFailed(false)
    try {
      if (media.error) media.load()
      await media.play()
    } catch (reason) {
      if (!(reason instanceof DOMException && reason.name === 'AbortError')) setFailed(true)
    }
  }

  function syncDuration(media: HTMLAudioElement) {
    setDuration(Number.isFinite(media.duration) && media.duration > 0 ? media.duration : 0)
  }

  const PlayIcon = playing ? IconPlayerPause : IconPlayerPlay
  const VolumeIcon = volume ? IconVolume : IconVolumeOff
  const action = playing ? $('暂停') : $('播放')
  return <div className="canvas-audio-player nodrag nopan nowheel"
    onPointerDown={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()}
    onDoubleClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}>
    {url && <audio className="canvas-audio-media" ref={player} src={url} preload="metadata"
      onLoadedMetadata={event => syncDuration(event.currentTarget)} onDurationChange={event => syncDuration(event.currentTarget)}
      onTimeUpdate={event => setTime(event.currentTarget.currentTime)}
      onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
      onError={() => { setPlaying(false); setFailed(true) }} />}
    <div className="canvas-audio-controls">
      <ActionIcon className="canvas-audio-toggle" variant="light" disabled={!url} onClick={toggle} aria-label={action} title={action}>
        <PlayIcon className="canvas-audio-play-icon" size={16} />
      </ActionIcon>
      <span className="canvas-audio-time">{clock(time)} / {duration ? clock(duration) : '--:--'}</span>
      <VolumeIcon className="canvas-audio-volume-icon" size={16} />
      <input className="canvas-audio-volume" type="range" aria-label={$('音量')} min={0} max={1} step={0.01} value={volume} disabled={!url}
        onChange={event => {
          const media = player.current
          if (!media) return
          media.volume = event.currentTarget.valueAsNumber
          setVolume(media.volume)
        }} />
    </div>
    <input className="canvas-audio-seek" type="range" aria-label={$('播放进度')} aria-valuetext={clock(time)}
      min={0} max={duration} step="any" value={Math.min(time, duration)} disabled={!duration || failed}
      onChange={event => {
        const media = player.current
        if (!media) return
        media.currentTime = event.currentTarget.valueAsNumber
        setTime(media.currentTime)
      }} />
    {(!url || failed) && <Text className="canvas-audio-status" size="xs" role={failed ? 'alert' : 'status'}>
      {failed ? $('音频无法播放，请检查文件或地址') : missing}
    </Text>}
  </div>
}
