/**
 * 节点标题的国际化辅助（渲染层）。
 *
 * <p>背景：Lens 画布投影/程序创建节点时，会把 $() 的翻译结果直接烘焙进
 * node.data.label（如「剧本原文」「分镜1」「分镜组」）。这类值一旦写进节点数据，
 * 运行时切换语言后不会变化，只能刷新页面重新投影。</p>
 *
 * <p>解决方式（不翻译业务数据）：凡是「UI 文案」而非「业务名称」的 label，创建时同时存
 * labelI18nKey（中文原文 key）与 labelI18nParams（插值参数），label 保留中文原文兜底；
 * 渲染时优先用 resolveNodeLabel 取当前语言的文案。业务名称（角色名/场景名/台词等）
 * 不设 key，原样展示。</p>
 */
import { $, $t, getCurrentLanguage } from './index';

/** 节点数据中与标题国际化相关的最小字段集 */
export interface NodeLabelI18nFields {
  /** 展示用标签（业务名称或中文原文兜底） */
  label?: unknown;
  /** UI 文案的中文原文 key（含 {{占位符}}）；业务名称不设置 */
  labelI18nKey?: unknown;
  /** labelI18nKey 的插值参数 */
  labelI18nParams?: unknown;
}

/** 把未知值收窄为普通对象（数组/null 均视为空对象） */
function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

/** 读取非空字符串（入参为未知类型） */
function readNonEmptyString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 读取插值参数：只接受 string/number，其他类型忽略（避免把对象塞进正则替换） */
function readI18nParams(value: unknown): Record<string, string | number> | undefined {
  const params: Record<string, string | number> = {};
  for (const [key, raw] of Object.entries(asRecord(value))) {
    if (typeof raw === 'string' || typeof raw === 'number') params[key] = raw;
  }
  return Object.keys(params).length > 0 ? params : undefined;
}

/** 与 $t 相同的占位符插值：用于判断英文词表是否命中（命中时结果不等于中文原文） */
function interpolate(text: string, params?: Record<string, string | number>): string {
  if (!params) return text;
  let result = text;
  for (const [key, value] of Object.entries(params)) {
    // 用字符串拼接而不是模板字符串：避免生成代码时与构建脚本的插值语法冲突
    result = result.replace(new RegExp('\\{\\{' + key + '\\}\\}', 'g'), String(value));
  }
  return result;
}

/**
 * 解析节点标题文案。
 *
 * <ul>
 *   <li>没有 labelI18nKey：返回 label / fallbackLabel（业务名称保持原文，不翻译）；</li>
 *   <li>中文环境：返回插值后的中文 key（key 一律是中文原文逐字）；</li>
 *   <li>英文环境：优先英文词表；未命中时回退 label，再回退中文 key。</li>
 * </ul>
 *
 * @param data 节点 data（含 label / labelI18nKey / labelI18nParams）
 * @param fallbackLabel 兜底文案（通常为渲染期算出的默认标题）
 * @returns 当前语言下的标题
 */
export function resolveNodeLabel(data: unknown, fallbackLabel = ''): string {
  const record = asRecord(data);
  const dataLabel = readNonEmptyString(record.label);
  const baseLabel = dataLabel || readNonEmptyString(fallbackLabel);
  const key = readNonEmptyString(record.labelI18nKey);
  if (!key) return baseLabel;
  const params = readI18nParams(record.labelI18nParams);
  // 中文原文（key 逐字插值）：用于识别「label 是否仍是原始投影文案」
  const zhText = interpolate(key, params);
  // 用户手动改过名（label 已不等于中文原文）时，尊重用户输入，不再按 key 翻译
  if (dataLabel && dataLabel !== zhText) return dataLabel;
  const translated = $t(key, params);
  // 中文环境：key 即中文原文，插值后直接使用；不能回退 label，因为旧快照里的 label 可能是英文
  if (getCurrentLanguage() === 'zh') return translated || baseLabel;
  // 英文环境：$t 未命中词表时原样返回中文 key（占位符已插值），此时回退 label
  if (translated === zhText) return baseLabel || zhText;
  return translated;
}

/**
 * 解析节点类型标签（lensTypeLabel：角色/子造型/场景/子场景/道具/剧本/台本）。
 *
 * <p>约定：data.lensTypeLabel 存中文原文（语言无关），渲染时再翻译。
 * 这样「剧本/台本」等语义判断不依赖当前语言，切换语言也不会让逻辑失效。</p>
 *
 * @param data 节点 data
 * @param fallbackLabel lensTypeLabel 缺失时的兜底文案
 * @returns 当前语言下的类型标签
 */
export function resolveNodeTypeLabel(data: unknown, fallbackLabel = ''): string {
  const raw = readNonEmptyString(asRecord(data).lensTypeLabel);
  if (!raw) return fallbackLabel;
  return $(raw);
}
