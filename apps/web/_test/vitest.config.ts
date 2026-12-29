import { defineConfig } from 'vitest/config'
import { resolve } from 'node:path'

export default defineConfig({
  resolve: {
    alias: {
      '@tapcanvas/canvas-plan-protocol': resolve(__dirname, '../../hono-api/src/modules/apiKey/canvasPlanProtocol.ts'),
      '@tapcanvas/flow-anchor-bindings': resolve(__dirname, '../../hono-api/src/modules/flow/flow.anchor-bindings.ts'),
      // 与 vite.config.ts 对齐：画布节点依赖分镜选择协议，缺别名会导致组件级测试无法导入
      '@tapcanvas/storyboard-selection-protocol': resolve(__dirname, '../../hono-api/src/modules/storyboard/storyboardSelectionProtocol.ts'),
      '@tapcanvas/image-prompt-spec': resolve(__dirname, '../../../packages/schemas/image-prompt-spec/index.js'),
      '@tapcanvas/image-view-controls': resolve(__dirname, '../../../packages/schemas/image-view-controls/index.mjs'),
    },
  },
  test: {
    include: ['_test/unit/**/*.test.ts', '_test/unit/**/*.test.tsx', 'src/projects/freeformRun.test.tsx', 'src/projects/freeformAudio.test.tsx',
      'src/canvas/utils/ossResponsive.test.ts',
      'src/runner/freeformVideoRunner.test.ts', 'src/runner/freeformImageRunner.test.ts', 'src/runner/freeformImageRouting.test.ts', 'src/config/useModelOptions.refs.test.ts'],
    environment: 'jsdom',
    setupFiles: [resolve(__dirname, './vitest.setup.ts')],
    globals: true,
    clearMocks: true,
  },
})
