/**
 * 技能说明 Markdown + HTML 安全渲染。
 *
 * <p>说明允许用户填写 Markdown 与 HTML，因此必须经过 rehype-raw 解析后再用
 * rehype-sanitize 白名单过滤，移除 script/style/iframe、事件属性与
 * javascript:/data: 等危险协议；最后再用 urlTransform 兜底只放行 http(s)。</p>
 */
import React from 'react';
import ReactMarkdown from 'react-markdown';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema, type Options as SanitizeSchema } from 'rehype-sanitize';

/** 允许的 HTML 标签白名单（不含 script/style/iframe/object/form 等） */
const SKILL_MARKDOWN_TAGS = [
  'p', 'br', 'strong', 'em', 'del', 'code', 'pre', 'blockquote',
  'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr',
  'a', 'img', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'span', 'div', 'sup', 'sub',
];

/** 白名单属性：链接/图片只保留安全属性，去掉 onerror 等事件属性 */
const SKILL_MARKDOWN_SCHEMA: SanitizeSchema = {
  ...defaultSchema,
  tagNames: SKILL_MARKDOWN_TAGS,
  attributes: {
    ...defaultSchema.attributes,
    a: [['href'], ['title'], ['target'], ['rel']],
    img: [['src'], ['alt'], ['title'], ['width'], ['height'], ['loading'], ['referrerPolicy']],
    span: [['className']],
    code: [['className']],
    th: [['align']],
    td: [['align']],
  },
  protocols: {
    ...defaultSchema.protocols,
    href: ['http', 'https'],
    src: ['http', 'https'],
  },
};

/**
 * 只放行 http(s) 链接，阻止 javascript:/data: 等协议。
 *
 * @param url 原始地址
 * @returns 安全地址；不安全时返回空串（react-markdown 会丢弃该地址）
 */
function transformSafeUrl(url: string): string {
  return /^https?:\/\//i.test(url) ? url : '';
}

/** 组件参数 */
type SkillDescriptionMarkdownProps = {
  /** Markdown + HTML 文本 */
  content: string;
  /** 额外样式类（用于详情/预览等不同字号） */
  className?: string;
};

/**
 * 渲染安全的技能说明。
 *
 * @param props 组件参数
 * @returns Markdown 渲染结果
 */
export function SkillDescriptionMarkdown({ content, className }: SkillDescriptionMarkdownProps): JSX.Element {
  const rootClassName = ['tc-skill-market__markdown', className].filter(Boolean).join(' ');
  return (
    <div className={rootClassName}>
      <ReactMarkdown
        rehypePlugins={[rehypeRaw, [rehypeSanitize, SKILL_MARKDOWN_SCHEMA]]}
        urlTransform={transformSafeUrl}
        components={{
          a: ({ node: _node, ...props }) => (
            props.href ? (
              <a
                {...props}
                className="tc-skill-market__markdown-link"
                target="_blank"
                rel="noopener noreferrer"
              />
            ) : (
              // 非 http(s) 链接已被 sanitize/urlTransform 去掉 href，退化为普通文字，避免空链接可点击
              <span className="tc-skill-market__markdown-link">{props.children}</span>
            )
          ),
          img: ({ node: _node, ...props }) => (
            <img
              {...props}
              className="tc-skill-market__markdown-image"
              loading="lazy"
              referrerPolicy="no-referrer"
              alt={props.alt || ''}
            />
          ),
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
