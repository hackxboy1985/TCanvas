/**
 * 新建 / 编辑 SKILL 表单。
 *
 * <p>布局对齐原型 create 图：左侧名称/说明/分类/标签/价格/可见性/预览，右侧正文大 textarea，
 * 底部审核提示 + 取消/保存。保存校验与后端一致；审核不通过时由父组件传回中文原因，
 * 表单不清空、不关闭。</p>
 */
import React from 'react';
import { IconCheck, IconShieldCheck, IconX } from '@tabler/icons-react';
import { $, $t } from '../../../canvas/i18n';
import { SkillDescriptionMarkdown } from './SkillDescriptionMarkdown';
import {
  SKILL_CATEGORY_OPTIONS,
  SKILL_CONTENT_MAX_LENGTH,
  SKILL_DESCRIPTION_MAX_LENGTH,
  SKILL_NAME_MAX_LENGTH,
  SKILL_NAME_MIN_LENGTH,
  SKILL_PRICE_MAX,
  SKILL_TAG_MAX_COUNT,
  SKILL_TAG_MAX_LENGTH,
  SKILL_TAG_TOTAL_MAX_LENGTH,
  SKILL_VISIBILITY,
  type SkillEditorValues,
  type SkillMarketDetail,
  type SkillVisibility,
} from './skillMarketTypes';

/** 组件参数 */
type SkillEditorProps = {
  /** create=新建；edit=编辑 */
  mode: 'create' | 'edit';
  /** 编辑时的详情（含正文） */
  initial?: SkillMarketDetail | null;
  /** 保存中 */
  saving: boolean;
  /** 保存失败原因（审核拒绝/网络错误），展示在表单顶部 */
  error: string;
  /** 取消 */
  onCancel: () => void;
  /** 提交 */
  onSubmit: (values: SkillEditorValues) => void;
};

/**
 * 渲染新建/编辑表单。
 *
 * @param props 组件参数
 * @returns 表单
 */
export function SkillEditor({
  mode,
  initial,
  saving,
  error,
  onCancel,
  onSubmit,
}: SkillEditorProps): JSX.Element {
  const [name, setName] = React.useState<string>(initial?.name || '');
  const [description, setDescription] = React.useState<string>(initial?.description || '');
  const [content, setContent] = React.useState<string>(initial?.content || '');
  const [categoryCode, setCategoryCode] = React.useState<string>(initial?.categoryCode || 'OTHER');
  const [tags, setTags] = React.useState<string[]>(initial?.tags ? [...initial.tags] : []);
  const [tagInput, setTagInput] = React.useState<string>('');
  const [visible, setVisible] = React.useState<SkillVisibility>(
    initial?.visible === SKILL_VISIBILITY.PUBLIC ? SKILL_VISIBILITY.PUBLIC : SKILL_VISIBILITY.PRIVATE,
  );
  const [priceInput, setPriceInput] = React.useState<string>(String(initial?.creditPrice ?? 0));
  const [coverUrl, setCoverUrl] = React.useState<string>(initial?.coverUrl || '');
  const [localError, setLocalError] = React.useState<string>('');

  const isEdit = mode === 'edit';
  const descriptionCountClassName = description.length > 460
    ? 'tc-skill-market__counter tc-skill-market__counter--near'
    : 'tc-skill-market__counter';

  /**
   * 追加标签：回车/逗号触发，校验个数、单标签长度与总长度。
   *
   * @param raw 输入框原始值
   */
  const appendTag = (raw: string): void => {
    const tag = raw.trim().replace(/,$/, '').trim();
    if (!tag) return;
    if (tags.length >= SKILL_TAG_MAX_COUNT) {
      setLocalError($t('标签最多 {{max}} 个', { max: SKILL_TAG_MAX_COUNT }));
      return;
    }
    if (tag.length > SKILL_TAG_MAX_LENGTH) {
      setLocalError($t('单个标签不能超过 {{max}} 个字符：{{tag}}', { max: SKILL_TAG_MAX_LENGTH, tag }));
      return;
    }
    if (tags.indexOf(tag) !== -1) {
      setTagInput('');
      return;
    }
    const nextTags = [...tags, tag];
    if (nextTags.join(',').length > SKILL_TAG_TOTAL_MAX_LENGTH) {
      setLocalError($t('标签总长度不能超过 {{max}} 个字符', { max: SKILL_TAG_TOTAL_MAX_LENGTH }));
      return;
    }
    setTags(nextTags);
    setTagInput('');
    setLocalError('');
  };

  /**
   * 删除标签。
   *
   * @param tag 标签
   */
  const removeTag = (tag: string): void => {
    setTags((prev) => prev.filter((item) => item !== tag));
  };

  /**
   * 提交前校验，规则与后端保持一致。
   *
   * @param effectiveTags 本次实际要提交的标签（含输入框里尚未回车的标签）
   * @returns 错误文案；空串表示通过
   */
  const validate = (effectiveTags: string[]): string => {
    const normalizedName = name.trim();
    if (normalizedName.length < SKILL_NAME_MIN_LENGTH || normalizedName.length > SKILL_NAME_MAX_LENGTH) {
      return $t('名称长度需为 {{min}}..{{max}} 个字符', { min: SKILL_NAME_MIN_LENGTH, max: SKILL_NAME_MAX_LENGTH });
    }
    if (description.length > SKILL_DESCRIPTION_MAX_LENGTH) {
      return $t('说明不能超过 {{max}} 个字符', { max: SKILL_DESCRIPTION_MAX_LENGTH });
    }
    const normalizedContent = content.trim();
    if (!normalizedContent) return $('技能内容不能为空');
    if (content.length > SKILL_CONTENT_MAX_LENGTH) {
      return $t('技能内容不能超过 {{max}} 个字符', { max: SKILL_CONTENT_MAX_LENGTH });
    }
    if (effectiveTags.length > SKILL_TAG_MAX_COUNT) {
      return $t('标签最多 {{max}} 个', { max: SKILL_TAG_MAX_COUNT });
    }
    for (const effectiveTag of effectiveTags) {
      if (effectiveTag.length > SKILL_TAG_MAX_LENGTH) {
        return $t('单个标签不能超过 {{max}} 个字符：{{tag}}', { max: SKILL_TAG_MAX_LENGTH, tag: effectiveTag });
      }
    }
    if (effectiveTags.join(',').length > SKILL_TAG_TOTAL_MAX_LENGTH) {
      return $t('标签总长度不能超过 {{max}} 个字符', { max: SKILL_TAG_TOTAL_MAX_LENGTH });
    }
    if (!priceInput.trim()) {
      return $('请输入价格（0 = 免费）');
    }
    const price = Number(priceInput);
    if (!Number.isInteger(price) || price < 0 || price > SKILL_PRICE_MAX) {
      return $t('技能价格需为 0 到 {{max}} 之间的整数', { max: SKILL_PRICE_MAX });
    }
    if (price > 0 && visible !== SKILL_VISIBILITY.PUBLIC) {
      return $('收费技能必须对用户可见（visible=1）');
    }
    const normalizedCover = coverUrl.trim();
    if (normalizedCover) {
      if (normalizedCover.length > 512) return $('封面图地址不能超过 512 个字符');
      if (!/^https?:\/\//i.test(normalizedCover)) return $('封面图地址必须是 http(s) URL');
    }
    return '';
  };

  /**
   * 表单提交。
   *
   * @param event 表单事件
   */
  const handleSubmit = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (saving) return;
    // 输入框里尚未回车/失焦的标签也一并提交，避免用户以为已添加却丢失
    const pendingTag = tagInput.trim().replace(/,$/, '').trim();
    const effectiveTags = pendingTag && tags.indexOf(pendingTag) === -1
      ? [...tags, pendingTag]
      : tags;
    const validationError = validate(effectiveTags);
    if (validationError) {
      setLocalError(validationError);
      return;
    }
    setLocalError('');
    setTags(effectiveTags);
    setTagInput('');
    onSubmit({
      name: name.trim(),
      description: description.trim(),
      content,
      visible,
      creditPrice: Number(priceInput),
      categoryCode,
      tags: effectiveTags,
      coverUrl: coverUrl.trim(),
    });
  };

  return (
    <form className="tc-skill-market__editor" onSubmit={handleSubmit} noValidate>
      {error ? (
        <div className="tc-skill-market__alert tc-skill-market__alert--error" role="alert">
          <span className="tc-skill-market__alert-title">{$('保存失败')}</span>
          <span className="tc-skill-market__alert-text">{error}</span>
          <span className="tc-skill-market__alert-hint">{$('请根据原因修改后重试；审核不通过不会清空你的输入。')}</span>
        </div>
      ) : null}
      {localError ? (
        <div className="tc-skill-market__alert tc-skill-market__alert--error" role="alert">
          <span className="tc-skill-market__alert-text">{localError}</span>
        </div>
      ) : null}

      <div className="tc-skill-market__editor-body">
        <div className="tc-skill-market__editor-left">
          <div className="tc-skill-market__field">
            <div className="tc-skill-market__field-head">
              <label className="tc-skill-market__label" htmlFor="tc-skill-market-name">
                {$('名称')}<em className="tc-skill-market__required">*</em>
              </label>
              <span className="tc-skill-market__counter">{name.length + '/' + SKILL_NAME_MAX_LENGTH}</span>
            </div>
            <input
              id="tc-skill-market-name"
              className="tc-skill-market__input"
              type="text"
              value={name}
              maxLength={SKILL_NAME_MAX_LENGTH}
              placeholder={$('例如：我的短剧文案助手')}
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </div>

          <div className="tc-skill-market__field">
            <div className="tc-skill-market__field-head">
              <label className="tc-skill-market__label" htmlFor="tc-skill-market-description">
                {$('说明')}
              </label>
              <span className={descriptionCountClassName}>{description.length + '/' + SKILL_DESCRIPTION_MAX_LENGTH}</span>
            </div>
            <textarea
              id="tc-skill-market-description"
              className="tc-skill-market__textarea tc-skill-market__textarea--description"
              value={description}
              maxLength={SKILL_DESCRIPTION_MAX_LENGTH}
              placeholder={$('给别人看的说明：这个技能解决什么问题、适合什么场景。支持 Markdown 和 HTML。')}
              onChange={(event) => setDescription(event.currentTarget.value)}
            />
            <div className="tc-skill-market__field-hint">
              {$('最多 500 个字符，支持 Markdown 和 HTML；说明会展示在卡片与详情里。')}
            </div>
            <div className="tc-skill-market__field-code">
              {$('超链写法：')}<code className="tc-skill-market__inline-code">{$('[显示文字](https://链接地址)')}</code>
            </div>
            <div className="tc-skill-market__field-code">
              {$('图片写法：')}<code className="tc-skill-market__inline-code">{$('![图片描述](https://图片地址)')}</code>
              {$('（说明可带图；卡片封面本期不展示）')}
            </div>
          </div>

          <div className="tc-skill-market__form-row">
            <div className="tc-skill-market__field tc-skill-market__field--category">
              <div className="tc-skill-market__field-head">
                <label className="tc-skill-market__label" htmlFor="tc-skill-market-category">{$('分类')}</label>
              </div>
              <div className="tc-skill-market__select-wrap">
                <select
                  id="tc-skill-market-category"
                  className="tc-skill-market__select"
                  value={categoryCode}
                  onChange={(event) => setCategoryCode(event.currentTarget.value)}
                >
                  {SKILL_CATEGORY_OPTIONS.map((option) => (
                    <option className="tc-skill-market__option" value={option.code} key={option.code}>
                      {$(option.label)}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="tc-skill-market__field tc-skill-market__field--tags">
              <div className="tc-skill-market__field-head">
                <label className="tc-skill-market__label" htmlFor="tc-skill-market-tag-input">{$('标签')}</label>
                <span className="tc-skill-market__counter">{$t('最多 {{count}} 个', { count: SKILL_TAG_MAX_COUNT })}</span>
              </div>
              <div className="tc-skill-market__tag-input">
                {tags.map((tag) => (
                  <span className="tc-skill-market__tag-pill" key={tag}>
                    {tag}
                    <button
                      type="button"
                      className="tc-skill-market__tag-pill-remove"
                      aria-label={$t('移除标签 {{tag}}', { tag })}
                      onClick={() => removeTag(tag)}
                    >
                      <IconX className="tc-skill-market__tag-pill-icon" size={9} />
                    </button>
                  </span>
                ))}
                <input
                  id="tc-skill-market-tag-input"
                  className="tc-skill-market__tag-input-field"
                  type="text"
                  value={tagInput}
                  maxLength={SKILL_TAG_MAX_LENGTH}
                  disabled={tags.length >= SKILL_TAG_MAX_COUNT}
                  placeholder={tags.length >= SKILL_TAG_MAX_COUNT
                    ? $t('最多 {{count}} 个', { count: SKILL_TAG_MAX_COUNT })
                    : $('输入后回车')}
                  onChange={(event) => setTagInput(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ',') {
                      event.preventDefault();
                      appendTag(tagInput);
                    }
                  }}
                  onBlur={() => appendTag(tagInput)}
                />
              </div>
            </div>

            <div className="tc-skill-market__field tc-skill-market__field--price">
              <div className="tc-skill-market__field-head">
                <label className="tc-skill-market__label" htmlFor="tc-skill-market-price">{$('价格')}</label>
              </div>
              <div className="tc-skill-market__price-wrap">
                <input
                  id="tc-skill-market-price"
                  className="tc-skill-market__input tc-skill-market__input--price"
                  type="number"
                  min={0}
                  max={SKILL_PRICE_MAX}
                  step={1}
                  value={priceInput}
                  onChange={(event) => setPriceInput(event.currentTarget.value)}
                />
                <span className="tc-skill-market__price-suffix">{$('积分')}</span>
              </div>
            </div>
          </div>
          <div className="tc-skill-market__field-hint tc-skill-market__field-hint--price">
            {$('0 = 免费；用户技能价格范围 0–10 积分，使用付费技能会明确提示扣费。')}
          </div>

          <div className="tc-skill-market__field">
            <div className="tc-skill-market__field-head">
              <span className="tc-skill-market__label">{$('可见性')}</span>
            </div>
            <div className="tc-skill-market__visibility-row">
              <div className="tc-skill-market__segmented" role="group" aria-label={$('可见性')}>
                <button
                  type="button"
                  className={visible === SKILL_VISIBILITY.PUBLIC
                    ? 'tc-skill-market__segmented-btn tc-skill-market__segmented-btn--active'
                    : 'tc-skill-market__segmented-btn'}
                  aria-pressed={visible === SKILL_VISIBILITY.PUBLIC}
                  onClick={() => setVisible(SKILL_VISIBILITY.PUBLIC)}
                >
                  {$('公开')}
                </button>
                <button
                  type="button"
                  className={visible === SKILL_VISIBILITY.PRIVATE
                    ? 'tc-skill-market__segmented-btn tc-skill-market__segmented-btn--active'
                    : 'tc-skill-market__segmented-btn'}
                  aria-pressed={visible === SKILL_VISIBILITY.PRIVATE}
                  onClick={() => setVisible(SKILL_VISIBILITY.PRIVATE)}
                >
                  {$('私有')}
                </button>
              </div>
              <span className="tc-skill-market__field-hint">
                {visible === SKILL_VISIBILITY.PUBLIC
                  ? $('公开后出现在所有用户的「公开」Tab；自己的「自有」始终可见。')
                  : $('私有仅自己可见；收费技能必须设为公开。')}
              </span>
            </div>
          </div>

          <div className="tc-skill-market__field">
            <div className="tc-skill-market__field-head">
              <label className="tc-skill-market__label" htmlFor="tc-skill-market-cover">{$('封面 URL')}</label>
              <span className="tc-skill-market__counter">{$('字段保留，暂不展示')}</span>
            </div>
            <input
              id="tc-skill-market-cover"
              className="tc-skill-market__input"
              type="url"
              value={coverUrl}
              placeholder="https://…"
              onChange={(event) => setCoverUrl(event.currentTarget.value)}
            />
            <div className="tc-skill-market__field-hint">
              {$('本期不在卡片和详情展示封面，也不提供上传；可先填写，后续版本启用。')}
            </div>
          </div>

          {isEdit && initial?.skillKey ? (
            <div className="tc-skill-market__field">
              <div className="tc-skill-market__field-head">
                <span className="tc-skill-market__label">{$('技能标识')}</span>
              </div>
              <code className="tc-skill-market__inline-code tc-skill-market__inline-code--block">{initial.skillKey}</code>
            </div>
          ) : null}

          <div className="tc-skill-market__field">
            <div className="tc-skill-market__field-head">
              <span className="tc-skill-market__label">{$('说明预览')}</span>
              <span className="tc-skill-market__counter">{$('Markdown 实时渲染')}</span>
            </div>
            <div className="tc-skill-market__desc-preview">
              {description.trim() ? (
                <SkillDescriptionMarkdown className="tc-skill-market__markdown--preview" content={description} />
              ) : (
                <span className="tc-skill-market__preview-empty">{$('输入说明后在这里预览渲染效果')}</span>
              )}
            </div>
          </div>
        </div>

        <div className="tc-skill-market__editor-right">
          <div className="tc-skill-market__field-head">
            <label className="tc-skill-market__label" htmlFor="tc-skill-market-content">
              {$('内容（给 Agent 用）')}<em className="tc-skill-market__required">*</em>
            </label>
            <span className="tc-skill-market__counter">{content.length + '/' + SKILL_CONTENT_MAX_LENGTH}</span>
          </div>
          <textarea
            id="tc-skill-market-content"
            className="tc-skill-market__textarea tc-skill-market__textarea--content"
            value={content}
            maxLength={SKILL_CONTENT_MAX_LENGTH}
            placeholder={$('写下技能的角色、目标、步骤、输出格式与边界。Agent 会在对话中按这段内容执行。')}
            onChange={(event) => setContent(event.currentTarget.value)}
          />
          <div className="tc-skill-market__field-hint">
            {$('内容只用于驱动 Agent，不会展示给其他用户；支持 Markdown 标题、列表与代码块。')}
          </div>
        </div>
      </div>

      <div className="tc-skill-market__editor-footer">
        <div className="tc-skill-market__audit-hint">
          <IconShieldCheck className="tc-skill-market__audit-icon" size={13} />
          {$('保存后会进行内容安全审核；审核不通过会保留你的输入并展示原因')}
        </div>
        <div className="tc-skill-market__editor-actions">
          <button type="button" className="tc-skill-market__btn" onClick={onCancel} disabled={saving}>
            {$('取消')}
          </button>
          <button type="submit" className="tc-skill-market__btn tc-skill-market__btn--primary tc-skill-market__btn--save" disabled={saving}>
            <IconCheck className="tc-skill-market__btn-icon" size={14} />
            {saving ? $('保存中…') : $('保存 SKILL')}
          </button>
        </div>
      </div>
    </form>
  );
}