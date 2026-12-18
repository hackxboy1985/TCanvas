import { ActionIcon } from '@mantine/core'
import { IconChevronLeft } from '@tabler/icons-react'
import { $ } from '../canvas/i18n'
import { navigateHostToCanvasHome } from '../utils/iframeHost'

/**
 * 嵌入 Lens 画布页时，画布顶栏左上角的「返回列表」图标按钮。
 *
 * <p>点击后只切换宿主窗口的 hash 到 Lens 画布首页，不把 Lens 页面嵌套进画布 iframe。
 * 仅嵌入态渲染；直接打开画布时不显示。</p>
 *
 * @param className 各画布用于定位区分的样式类
 */
export default function CanvasReturnListButton({ className }: { className: string }): JSX.Element {
  return (
    <ActionIcon
      className={className}
      size="md"
      variant="subtle"
      color="gray"
      aria-label={$('返回列表')}
      title={$('返回列表')}
      onClick={navigateHostToCanvasHome}
    >
      <IconChevronLeft size={20} />
    </ActionIcon>
  )
}
