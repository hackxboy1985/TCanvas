import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { SkillLoader } from "./loader.js";

test("renderSkillsSection exposes metadata, file paths, and trigger rules", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-skill-loader-"));
  const skillsDir = path.join(tempDir, "skills", "tapcanvas-prompt-specialists");
  fs.mkdirSync(skillsDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillsDir, "SKILL.md"),
    [
      "---",
      "name: tapcanvas-prompt-specialists",
      "description: 定义图片与视频 specialist 的职责边界。",
      "---",
      "",
      "# TapCanvas Prompt Specialists",
      "",
      "仅在视觉提示词任务中使用。",
    ].join("\n"),
    "utf-8",
  );

  const loader = new SkillLoader(path.join(tempDir, "skills"));
  const rendered = loader.renderSkillsSection();

  assert.match(rendered, /## Skills/);
  assert.match(rendered, /### Available skills/);
  assert.match(rendered, /tapcanvas-prompt-specialists: 定义图片与视频 specialist 的职责边界。/);
  assert.match(rendered, /file: .*tapcanvas-prompt-specialists\/SKILL\.md/);
  assert.match(rendered, /Trigger rules: If the user names a skill/);
  assert.match(rendered, /After deciding to use a skill, open its `SKILL\.md`/);
});

test("renderSkillsSection includes run-specific required skills hint when provided", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-skill-loader-required-"));
  const skillsDir = path.join(tempDir, "skills", "agents-team");
  fs.mkdirSync(skillsDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillsDir, "SKILL.md"),
    [
      "---",
      "name: agents-team",
      "description: 开启多代理协作。",
      "---",
      "",
      "# agents-team",
      "",
      "启用 spawn_agent。",
    ].join("\n"),
    "utf-8",
  );

  const loader = new SkillLoader(path.join(tempDir, "skills"));
  const rendered = loader.renderSkillsSection({ requiredSkills: ["agents-team"] });

  assert.match(rendered, /Run-specific constraint: This run explicitly prioritizes these skills first: agents-team\./);
});

test("AGENTS_SKILLS_ALLOW 未配置时加载全部技能", () => {
  const { skillsRoot } = createSkillsDir("allow-default", ["tapcanvas-continuity", "pdf"]);
  const previous = process.env.AGENTS_SKILLS_ALLOW;
  delete process.env.AGENTS_SKILLS_ALLOW;
  try {
    const loader = new SkillLoader(skillsRoot);
    assert.deepEqual(loader.listSkills().sort(), ["pdf", "tapcanvas-continuity"]);
  } finally {
    restoreAllowEnv(previous);
  }
});

test("AGENTS_SKILLS_ALLOW 配置后只加载命中的技能目录", () => {
  const { skillsRoot } = createSkillsDir("allow-filter", ["tapcanvas-continuity", "tapcanvas-replicate", "pdf", "mcp-builder"]);
  const previous = process.env.AGENTS_SKILLS_ALLOW;
  process.env.AGENTS_SKILLS_ALLOW = "tapcanvas-*";
  try {
    const loader = new SkillLoader(skillsRoot);
    assert.deepEqual(loader.listSkills().sort(), ["tapcanvas-continuity", "tapcanvas-replicate"]);
  } finally {
    restoreAllowEnv(previous);
  }
});

/**
 * 在临时目录创建多个技能目录（用于白名单单测）。
 *
 * @param prefix 临时目录前缀
 * @param names 技能目录名列表
 * @returns 技能根目录与临时目录路径
 */
function createSkillsDir(prefix: string, names: string[]): { skillsRoot: string; tempDir: string } {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `agents-skill-loader-${prefix}-`));
  const skillsRoot = path.join(tempDir, "skills");
  for (const name of names) {
    const dir = path.join(skillsRoot, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "SKILL.md"),
      ["---", `name: ${name}`, `description: ${name} 技能`, "---", "", `# ${name}`].join("\n"),
      "utf-8",
    );
  }
  return { skillsRoot, tempDir };
}

/**
 * 还原 AGENTS_SKILLS_ALLOW 环境变量。
 *
 * @param previous 测试前的原始值（undefined 表示原本未设置）
 */
function restoreAllowEnv(previous: string | undefined): void {
  if (previous === undefined) {
    delete process.env.AGENTS_SKILLS_ALLOW;
  } else {
    process.env.AGENTS_SKILLS_ALLOW = previous;
  }
}
