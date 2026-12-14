import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveGate } from "./gates.js";
import { autoApproveHandler, runWithConfirmationHandler } from "./confirmation.js";
import { WorkloomLLMEngine } from "./llm-adapter.js";
import { buildRenderScript, loadPromptLengthSpec } from "./render-scripts.js";
import { freezeMarketingCreativeRequirements } from "./marketing-dossier-input.js";
import { VideoStudio, attachDefaultCharacterAnchor, packageAuditOptions, sanitizeGateContent, type ApprovalCallback, type EventSink, type StudioConfig } from "./studio.js";

const repoRoot = resolve(import.meta.dirname, "../../..");
const studioMocks = vi.hoisted(() => ({
  construct: vi.fn(),
  create: vi.fn(),
  themeGenerate: vi.fn(),
  currentSystem: null as null | {
    creativeThemeGenerator: { generate: (...args: unknown[]) => unknown };
  },
  installed: [] as string[],
  disposed: [] as string[],
  failInstall: "",
  failDispose: ""
}));

// 仅替换 vendor 的生产执行和全局补丁，测试实际 VideoStudio 与确认分发器的接线。
vi.mock("node:module", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:module")>();
  return {
    ...original,
    createRequire: (url: string | URL) => {
      const require = original.createRequire(url);
      return new Proxy(require, {
        apply(target, thisArg, args: [string]) {
          if (args[0].endsWith("/vendor/supermickey/hyperreality-system/index.js")) {
            return { HyperrealitySystem: class {
              creativeThemeGenerator = {
                generate: (...args: unknown[]) => studioMocks.themeGenerate(...args)
              };
              constructor() {
                studioMocks.construct();
                studioMocks.currentSystem = this;
              }
              create(...input: unknown[]) { return studioMocks.create(...input); }
            } };
          }
          return Reflect.apply(target, thisArg, args);
        }
      });
    }
  };
});

vi.mock("./vendor-compat.js", () => {
  const install = (name: string) => () => {
    if (studioMocks.failInstall === name) throw new Error(`install failed: ${name}`);
    studioMocks.installed.push(name);
    return () => {
      studioMocks.disposed.push(name);
      if (studioMocks.failDispose === name) throw new Error(`dispose failed: ${name}`);
    };
  };
  return {
    applyDurationPolicyToManager: vi.fn(),
    narrativeSpeechPolicy: (value: unknown) => ({
      allSpeechForbidden: /(?:无.{0,2}台词|无对白)/u.test(String(value ?? ""))
        && !/(?:允许|保留)[^。；\n]*(?:旁白|画外音|画外)/u.test(String(value ?? "")),
    }),
    runWithDurationProjectionPolicy: (_policy: { noDialogue?: boolean }, callback: () => unknown) => callback(),
    installVendorConfigIsolatorBridge: install("isolator"),
    installVendorPhaseDiagnosticsBridge: install("phase"),
    installVendorFieldQualityBridge: install("field"),
    installVendorMicroMotionBridge: install("micro"),
    installVendorContractBridge: install("contract"),
    installVendorPromptRebuildBridge: install("prompt"),
    installVendorNarrativePromptReviewBridge: install("prompt-review"),
    installVendorPreproductionReviewBridge: install("preproduction-review"),
    installVendorQualityGateBridge: install("quality-gate"),
    installVendorDiscoveryFixBridge: install("discovery"),
    installVendorDiscoveryNarrativeBridge: install("discovery-narrative"),
    installVendorPhaseInternalsDiagnostics: install("inner"),
    installVendorAudioDisciplineBridge: install("audio"),
    installVendorDurationPolicyBridge: install("duration"),
    installVendorDurationProjectionBridge: install("projection"),
    installSharedBridge: (_key: string, factory: () => () => void) => factory()
  };
});

vi.mock("./duration-rules.js", () => ({
  loadDurationRules: () => ({ modelMin: 4, modelMax: 30, sources: [], nonLive: [], blockers: [], aligned: true })
}));

beforeEach(() => {
  studioMocks.construct.mockReset();
  studioMocks.create.mockReset();
  studioMocks.themeGenerate.mockReset();
  studioMocks.currentSystem = null;
  studioMocks.installed.length = 0;
  studioMocks.disposed.length = 0;
  studioMocks.failInstall = "";
  studioMocks.failDispose = "";
});

describe("gates 映射", () => {
  it("默认模特请求追加可执行 ID、肖像引用和授权锚点", () => {
    const anchored = attachDefaultCharacterAnchor(
      "雨夜归家的年轻人，使用内置默认模特，不出现商品价格",
      {},
    );
    expect(anchored.intent).toContain("id=chen-zhuo");
    expect(anchored.intent).toContain("portraitRef=bundles/ai-video/library/characters/model-01-chen-zhuo");
    expect(anchored.metadata).toMatchObject({
      defaultCharacterId: "chen-zhuo",
      characters: [expect.objectContaining({ id: "chen-zhuo", role: "protagonist" })],
    });
    const anchoredCharacter = (anchored.metadata.characters as Array<{ portraitRef: string }>)[0]!;
    expect(existsSync(resolve(repoRoot, anchoredCharacter.portraitRef))).toBe(true);
    expect(attachDefaultCharacterAnchor("纯空镜，不出现人物", {}).intent).toBe("纯空镜，不出现人物");
  });

  it("普通人物泛称不会偷换成默认模特，只有显式要求默认模特才绑定", () => {
    const intent = "雨夜归家的年轻人发现旧台灯依然温暖，主题是陪伴";
    expect(attachDefaultCharacterAnchor(intent, {})).toEqual({ intent, metadata: {} });
  });

  it.each(["以仓库中1号模特作为主角", "直接使用 1 号模特的定妆照", "用一号模特当主角", "使用１号模特"])("原话 %s 选中注册的 1 号和当前定妆照", (intent) => {
    const anchored = attachDefaultCharacterAnchor(intent, {});
    expect(anchored.intent.startsWith(`${intent}\n`)).toBe(true);
    expect(anchored.metadata).toMatchObject({ defaultCharacterId: "chen-zhuo",
      characters: [{ id: "chen-zhuo", portraitRef: expect.stringContaining("/portraits/v3/") }] });
  });

  it("拒绝把有冲突的编号或已有角色默认为 1 号", () => {
    for (const [intent, metadata] of [
      ["使用1号模特和2号模特", {}],
      ["使用1号模特和 lin-yu-an", {}],
      ["使用1号模特", { defaultCharacterId: "lin-yu-an" }],
      ["使用1号模特", { characters: [{ id: "lin-yu-an" }] }],
    ] as const) expect(() => attachDefaultCharacterAnchor(intent, metadata)).toThrow("BUILTIN_CHARACTER_SELECTION_CONFLICT");
    for (const intent of ["不要使用1号模特", "只用2号模特", "本次不要第 1 号模特"]) {
      expect(attachDefaultCharacterAnchor(intent, {})).toEqual({ intent, metadata: {} });
    }
    const existing = { characters: [{ id: "custom-character" }] };
    expect(attachDefaultCharacterAnchor("使用内置默认模特", existing)).toEqual({ intent: "使用内置默认模特", metadata: existing });
  });

  it("vendor 确认门 type 映射到业务门", () => {
    expect(resolveGate("creative-theme")).toBe("G2_THEME");
    expect(resolveGate("prd")).toBe("G4_PRD");
    expect(resolveGate("portraits")).toBe("G5_PORTRAIT");
    expect(resolveGate("prompt")).toBe("G6_PROMPT");
    expect(resolveGate("dossier")).toBe("G1_DOSSIER");
    expect(resolveGate("nonexistent")).toBe("UNKNOWN");
  });

  it("创意主题门不把角色资产路径和授权元数据当创意正文", () => {
    const content = [
      "雨夜归家的都市故事。无台词、无旁白、仅环境声。",
      "║ id=chen-zhuo;name=陈卓;portraitRef=bun  ║",
      "║ -01-chen-zhuo/portraits/v3/平江路讲述   ║",
      "║ 人-front.png;authorization=real-author  ║",
      "同一输入在下文被重复展示：",
      "║ id=chen-zhuo;name=陈卓;portraitRef=bun  ║",
      "║ -01-chen-zhuo/portraits/v3/平江路讲述   ║",
      "║ 人-front.png;authorization=real-author  ║",
      "请确认以上创意主题是否符合您的预期：",
      '• 回复 "确认" 或 "OK" → 进入视频生成链路',
    ].join("\n");
    const sanitized = sanitizeGateContent("G2_THEME", content);
    expect(sanitized).toContain("雨夜归家的都市故事");
    expect(sanitized).not.toContain("陈卓");
    expect(sanitized).not.toContain("授权角色");
    expect(sanitized).not.toContain("系统内部绑定");
    expect(sanitized).not.toContain("平江路讲述人");
    expect(sanitized).not.toContain("portraitRef=");
    expect(sanitized).not.toContain("authorization=");
    expect(sanitized).not.toContain("ized");
    expect(sanitized).not.toContain("请确认以上创意主题");
    expect(sanitized).not.toContain('回复 "确认"');
  });

  it("G2 创意主题正文移除实际内置选角附加的全角定妆照锚点", () => {
    const intent = "使用 1 号模特制作封闭赛道短片。";
    const anchored = attachDefaultCharacterAnchor(intent, {}).intent;
    expect(anchored).toContain("；portraitRef=");
    expect(sanitizeGateContent("G2_THEME", anchored)).toBe(intent);
    expect(sanitizeGateContent("G6_PROMPT", anchored)).toBe(anchored);
  });

  it("作品级时长检查继承实际平台档，不把抖音片误判成默认电影档", () => {
    expect(packageAuditOptions({ platform: "douyin" }, 15)).toEqual({ targetDuration: 15, platform: "douyin" });
    expect(packageAuditOptions({ platformSelection: { id: "抖音" } }, 30)).toEqual({ targetDuration: 30, platform: "douyin" });
    expect(packageAuditOptions({ brief: { platform: "小红书" } }, null)).toEqual({ platform: "xiaohongshu" });
     expect(packageAuditOptions({}, 0)).toEqual({});
  });
});

describe("确认门桥", () => {
  it("作用域内可读取批准，退出后固定分发器拒绝无作用域调用", async () => {
    const handler = autoApproveHandler();
    const request = { type: "prd", content: "# PRD", runId: "r1" };
    const verdict = await runWithConfirmationHandler(handler, () => globalThis.__HR_CONFIRMATION_HANDLER__!(request));
    expect(verdict.approved).toBe(true);
    expect(await globalThis.__HR_CONFIRMATION_HANDLER__!(request)).toMatchObject({
      approved: false, fatal: "confirmation-scope-missing"
    });
  });
});

function studio(onApproval: ApprovalCallback, onEvent?: EventSink): VideoStudio {
  return new VideoStudio({
    llm: new WorkloomLLMEngine({ baseUrl: "https://example.invalid", apiKey: "test-only", model: "deepseek-flash" }),
    workDir: "/unused/confirmation-scope-test",
    onApproval,
    onEvent,
    log: () => undefined
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("VideoStudio 确认作用域与装配清理", () => {
  it("passes the prompt preflight callback into the native create options before media execution", async () => {
    const preflight = vi.fn(async (_input: {
      prompts: readonly Record<string, unknown>[];
      contentMd: string;
      runId: string | null;
    }) => ({ approved: true, reason: "prompt preflight passed" }));
    let captured: Record<string, unknown> | undefined;
    studioMocks.create.mockImplementation(async (_intent: string, _metadata: unknown, options: Record<string, unknown>) => {
      captured = options;
      const verdict = await (options.promptPreflight as typeof preflight)({
        prompts: [{ shotId: "S1", prompt: "完整提示词", fields: {} }],
        contentMd: "# G6\n```markdown\n完整提示词\n```",
        runId: "native-run",
      });
      return { success: verdict.approved, confirmations: {}, stages: {} };
    });
    const instance = new VideoStudio({
      llm: new WorkloomLLMEngine({ baseUrl: "https://example.invalid", apiKey: "test-only", model: "deepseek-flash" }),
      workDir: "/unused/prompt-preflight-test",
      onApproval: async () => ({ approved: true }),
      onPromptPreflight: preflight,
      log: () => undefined,
    });
    await instance.runPreproduction({ projectId: "P-preflight", intent: "完整空镜短片" });
    expect(captured?.promptPreflight).toBe(preflight);
    expect(preflight).toHaveBeenCalledWith(expect.objectContaining({ runId: "native-run" }));
  });

  it("两条真实 studio 运行交错确认，项目与事件不串线", async () => {
    const ready = [deferred(), deferred()];
    const release = [deferred(), deferred()];
    const approvals = [vi.fn(async () => ({ approved: true, reason: "A" })), vi.fn(async () => ({ approved: false, reason: "B" }))];
    const events = [vi.fn(), vi.fn()];
    studioMocks.create.mockImplementation(async (intent: string) => {
      const i = intent === "A" ? 0 : 1;
      ready[i]!.resolve();
      await release[i]!.promise;
      const verdict = await globalThis.__HR_CONFIRMATION_HANDLER__!({ type: "prd", content: intent, runId: `run-${intent}` });
      return { success: verdict.approved, verdict, stages: {} };
    });
    const running = [
      studio(approvals[0]!, events[0]).runPreproduction({ projectId: "project-A", intent: "A" }),
      studio(approvals[1]!, events[1]).runPreproduction({ projectId: "project-B", intent: "B" })
    ];
    await Promise.all(ready.map((r) => r.promise));
    release[1]!.resolve();
    expect(await running[1]).toMatchObject({ success: false, verdict: { reason: "B" } });
    release[0]!.resolve();
    expect(await running[0]).toMatchObject({ success: true, verdict: { reason: "A" } });
    for (const [i, label] of ["A", "B"].entries()) {
      expect(approvals[i]).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        gate: "G4_PRD", contentMd: label, runId: `run-${label}`
      }));
      for (const [event] of events[i]!.mock.calls) expect(event.projectId).toBe(`project-${label}`);
      expect(events[i]).toHaveBeenCalledWith(expect.objectContaining({ kind: "pipeline.gate.resolved" }));
    }
  });

  it.each(["install", "constructor", "started", "create", "approval"])("%s 失败也逆序清理所有已装桥并关闭确认作用域", async (failureAt) => {
    const failure = new Error(`failed at ${failureAt}`);
    const onApproval = vi.fn(async () => {
      if (failureAt === "approval") throw failure;
      return { approved: true };
    });
    const events = vi.fn(async (event: Parameters<EventSink>[0]) => {
      if (failureAt === "started" && event.kind === "pipeline.started") throw failure;
    });
    if (failureAt === "install") studioMocks.failInstall = "field";
    if (failureAt === "constructor") studioMocks.construct.mockImplementation(() => { throw failure; });
    studioMocks.create.mockImplementation(async () => {
      if (failureAt === "create") throw failure;
      await globalThis.__HR_CONFIRMATION_HANDLER__!({ type: "prd", content: "content", runId: "r" });
      return { success: true };
    });
    await expect(studio(onApproval, events).runPreproduction({ projectId: "p", intent: "intent" }))
      .rejects.toThrow(failureAt === "install" ? "install failed: field" : failure.message);
    expect(studioMocks.disposed).toEqual([...studioMocks.installed].reverse());
    expect(events).toHaveBeenCalledWith(expect.objectContaining({ kind: "pipeline.failed" }));
    expect(await globalThis.__HR_CONFIRMATION_HANDLER__!({ type: "prd", content: "outside", runId: "r" }))
      .toMatchObject({ approved: false, fatal: "confirmation-scope-missing" });
    if (["install", "constructor", "started"].includes(failureAt)) expect(studioMocks.create).not.toHaveBeenCalled();
  });

  it("一个桥清理失败仍尝试其余清理，并保留运行与清理两个错误", async () => {
    const failure = new Error("create failed");
    studioMocks.create.mockRejectedValue(failure);
    studioMocks.failDispose = "audio";
    const result = studio(async () => ({ approved: true })).runPreproduction({ projectId: "p", intent: "intent" });
    await expect(result).rejects.toMatchObject({
      name: "AggregateError", message: "video-studio-bridge-cleanup-failed",
      errors: [failure, expect.objectContaining({ message: "dispose failed: audio" })]
    });
    expect(studioMocks.disposed).toEqual([...studioMocks.installed].reverse());
  });

  it("成功路径也逆序清理，返回原始业务结果", async () => {
    const result = { success: true, stages: { fixture: { intact: true } } };
    studioMocks.create.mockResolvedValue(result);
    expect(await studio(async () => ({ approved: true })).runPreproduction({ projectId: "p", intent: "intent" })).toBe(result);
    expect(studioMocks.disposed).toEqual([...studioMocks.installed].reverse());
  });
});

describe("项目创意强度统一生成主题口径", () => {
  const generatedThemes = () => ({
    meta: { total_tasks: 2 },
    tasks: [
      { type: "展台纪实", theme: "灯光亮起", creative_style: 0.6 },
      { type: "人群纪实", theme: "人群散场", creative_style: 0.3 },
    ],
  });
  const themeInput = "展台灯光依次亮起，最后人群散场。";

  function useGenerateResult(): void {
    studioMocks.create.mockImplementation(async () => {
      const theme = await studioMocks.currentSystem!.creativeThemeGenerator.generate(themeInput);
      return { success: true, stages: { creativeTheme: { data: theme } } };
    });
  }

  function themeData(result: Awaited<ReturnType<VideoStudio["runPreproduction"]>>): unknown {
    return (result.stages?.creativeTheme as { data?: unknown } | undefined)?.data;
  }

  it.each([0, 0.2, 0.95, 1])("显式项目创意强度 %s 在主题确认前写入每个生成任务", async (creativeIntensity) => {
    const generated = generatedThemes();
    const original = structuredClone(generated);
    studioMocks.themeGenerate.mockResolvedValue(generated);
    useGenerateResult();
    const result = await studio(async () => ({ approved: true })).runPreproduction({
      projectId: "P-theme-intensity",
      intent: themeInput,
      metadata: { creativeIntensity },
    });
    const theme = themeData(result) as { tasks: Array<{ creative_style: unknown }> };
    expect(theme.tasks.map(task => task.creative_style)).toEqual([creativeIntensity, creativeIntensity]);
    expect(theme).not.toBe(generated);
    expect(theme.tasks).not.toBe(generated.tasks);
    expect(theme.tasks[0]).not.toBe(generated.tasks[0]);
    expect(theme.tasks[1]).not.toBe(generated.tasks[1]);
    expect(generated).toEqual(original);
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-1", -1],
    ["1.5", 1.5],
    ["string", "0.5"],
  ])("无效显式创意强度 %s 保留模型生成值", async (_label, creativeIntensity) => {
    const generated = generatedThemes();
    const original = structuredClone(generated);
    studioMocks.themeGenerate.mockResolvedValue(generated);
    useGenerateResult();
    const result = await studio(async () => ({ approved: true })).runPreproduction({
      projectId: "P-theme-intensity-invalid",
      intent: themeInput,
      metadata: { creativeIntensity },
    });
    expect(themeData(result)).toEqual(original);
    expect((themeData(result) as typeof generated).tasks.map(task => task.creative_style)).toEqual([0.6, 0.3]);
    expect(generated).toEqual(original);
  });

  it("归一化不修改原结果，第二次归一化结果不变", async () => {
    const generated = generatedThemes();
    const original = structuredClone(generated);
    studioMocks.themeGenerate.mockResolvedValue(generated);
    let first: unknown;
    studioMocks.create.mockImplementation(async () => {
      first = await studioMocks.currentSystem!.creativeThemeGenerator.generate(themeInput);
      studioMocks.themeGenerate.mockResolvedValue(first);
      const second = await studioMocks.currentSystem!.creativeThemeGenerator.generate(themeInput);
      return { success: true, stages: { creativeTheme: { data: first, repeated: second } } };
    });
    const result = await studio(async () => ({ approved: true })).runPreproduction({
      projectId: "P-theme-intensity-idempotent",
      intent: themeInput,
      metadata: { creativeIntensity: 0.2 },
    });
    const stage = result.stages?.creativeTheme as { data?: unknown; repeated?: unknown };
    expect(stage.repeated).toEqual(first);
    expect((stage.repeated as typeof generated).tasks.map(task => task.creative_style)).toEqual([0.2, 0.2]);
    expect(generated).toEqual(original);
  });
});

describe("LLM 适配器", () => {
  it("从环境变量构建：缺变量返回 null", () => {
    expect(WorkloomLLMEngine.fromEnv({})).toBeNull();
    const engine = WorkloomLLMEngine.fromEnv({
      LLM_BASE_URL: "https://example.invalid/v1",
      LLM_API_KEY: "k",
      LLM_MODEL: "deepseek-flash"
    });
    expect(engine).not.toBeNull();
    expect(engine?.model).toBe("deepseek-flash");
  });

  it("DeepSeek deployment accepts the canonical model and rejects the legacy alias", () => {
    const engine = WorkloomLLMEngine.fromEnv({
      DEEPSEEK_BASE_URL: "https://api.deepseek.com/anthropic",
      LLM_BASE_URL: "https://api.deepseek.com",
      DEEPSEEK_API_KEY: "test-only",
      DEEPSEEK_MODEL: "deepseek-flash",
    });
    expect(engine).not.toBeNull();
    expect(engine?.model).toBe("deepseek-flash");
    expect(engine?.getStats()).toMatchObject({ model: "deepseek-flash" });
    expect(() => WorkloomLLMEngine.fromEnv({
      LLM_BASE_URL: "https://api.deepseek.com",
      LLM_API_KEY: "test-only",
      LLM_MODEL: "deepseek-v4-flash",
    })).toThrow("MODEL_ID_NOT_ALLOWED");
  });

  it("JSON extraction is strict and does not repair model prose", () => {
    const extract = (WorkloomLLMEngine as unknown as { extractJson(t: string): unknown })
      .extractJson;
    expect(extract('{"a":1}')).toEqual({ a: 1 });
    expect(() => extract('```json\n{"a":1}\n```')).toThrow();
    expect(() => extract('前言{"b":2}')).toThrow();
  });

  /** 真机 2026-09-22：requirement-discovery 直接调 llmEngine._extractJsonObject → 我们缺该方法 → SceneArchitect 全失败兜底 */
  it("vendor 期望的引擎助手：_extractJsonObject / getStats / close 齐备", async () => {
    const engine = WorkloomLLMEngine.fromEnv({
      LLM_BASE_URL: "https://example.invalid/v1",
      LLM_API_KEY: "k",
      LLM_MODEL: "deepseek-flash"
    })!;
    const extract = (engine as unknown as { _extractJsonObject(text: unknown): unknown })._extractJsonObject;
    // 与 vendor 同语义：返回 JSON 文本（调用方自行 JSON.parse）；非字符串输入返回 null
    const fenced = extract('```json\n{"scenes":[1,2]}\n```');
    expect(typeof fenced).toBe("string");
    expect(JSON.parse(String(fenced))).toEqual({ scenes: [1, 2] });
    expect(typeof extract("前言 {\"a\":1} 后语")).toBe("string");
    expect(extract({ already: "object" })).toBeNull();
    expect(extract("没有 JSON 的文本")).toBeNull();
    expect(extract("")).toBeNull();
    const stats = (engine as unknown as { getStats(): { totalCalls: number; model: string } }).getStats();
    expect(stats.model).toBe("deepseek-flash");
    expect(stats.totalCalls).toBe(0);
    await expect((engine as unknown as { close(): Promise<void> }).close()).resolves.toBeUndefined();
  });
});

describe("渲染脚本", () => {
  it("从 vendor 读取长度口径（唯一真源）", () => {
    const spec = loadPromptLengthSpec();
    expect(spec.hardMax).toBeGreaterThanOrEqual(3000);
    expect(spec.idealMin).toBeGreaterThan(0);
  });

  it("生成 MD 脚本：序号+独立行排版 + 口径校验", () => {
    const script = buildRenderScript(
      "p1",
      {
        shotId: "S01",
        sceneType: "establishing",
        durationSec: 8,
        promptText: "x".repeat(100),
        fields: { 语言约束: "中文", 台词: "[00:00] 主角 说:\"你好\"" },
        bindings: { heroImageId: "BRAND-HERO-001" }
      },
      1
    );
    expect(script.version).toBe(1);
    expect(script.markdown).toContain("01.【语言约束】");
    expect(script.markdown).toContain("BRAND-HERO-001");
    expect(script.charCount).toBe(100);
    expect(script.withinSpec).toBe(true);
  });
});

describe("vendor 核心可加载", () => {
  it("HyperrealitySystem 在真实 node 进程内可加载", () => {
    // vitest 的 ESM 转换会误处理 vendor 的 CJS，改用子进程验证真实运行环境
    const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
    const path = require("node:path") as typeof import("node:path");
    const { fileURLToPath } = require("node:url") as typeof import("node:url");
    const here = path.dirname(fileURLToPath(import.meta.url));
    const entry = path.resolve(
      here,
      "../../../vendor/supermickey/hyperreality-system/index.js"
    );
    const out = execFileSync(
      process.execPath,
      ["-e", `const m=require(${JSON.stringify(entry)});console.log(typeof m.HyperrealitySystem)`],
      { encoding: "utf8", timeout: 30_000 }
    );
    // vendor 加载时会打印日志噪声，断言最后一行输出
    expect(out.trim().split("\n").pop()).toBe("function");
  }, 35_000);
});

 describe("营销只消费宿主绑定回填", () => {
  const rawJson = JSON.stringify({ A1: { identity: { name: "本次商品" } }, A2: { reviews: [] }, A3: { competitors: [] } });
  const sha256 = createHash("sha256").update(rawJson).digest("hex");
  function marketing(verifiedRaw?: NonNullable<StudioConfig["dataMining"]>["verifiedRaw"]) {
    return new VideoStudio({ llm: new WorkloomLLMEngine({ baseUrl: "https://example.invalid", apiKey: "test-only", model: "deepseek-flash" }),
      workDir: "/unused/marketing-test", onApproval: async () => ({ approved: true }), log: () => undefined,
      dataMining: { mode: "api", raw: { A1: { identity: { name: "旧缓存商品" } } }, storeRoot: "/unused/current-attempt", verifiedRaw } });
  }
  it.each(["missing", "wrong-project", "wrong-hash", "missing-stage"])("%s在vendor构造与create之前拒绝", async kind => {
    let proof = { projectId: "P1", rawJson, sha256, productQuery: { name: "本次商品" } };
    if (kind === "wrong-project") proof.projectId = "other";
    if (kind === "wrong-hash") proof.sha256 = "0".repeat(64);
    if (kind === "missing-stage") { proof.rawJson = JSON.stringify({ A1: {} }); proof.sha256 = createHash("sha256").update(proof.rawJson).digest("hex"); }
    await expect(marketing(kind === "missing" ? undefined : proof).runPreproduction({ projectId: "P1", intent: "营销", isMarketing: true,
      metadata: { _dataDossier: { approved: true }, dataMiningRaw: { forged: true } } })).rejects.toThrow("MARKETING_G1_REQUIRED");
    expect(studioMocks.construct).not.toHaveBeenCalled(); expect(studioMocks.create).not.toHaveBeenCalled();
  });
  it("可信回填覆盖旧cfg raw，metadata自报档案被移除；强制刷新和G1后跳过vendor重复审核", async () => {
    studioMocks.create.mockResolvedValue({ success: true, stages: {} });
    const metadata = { _dataDossier: { name: "伪造档案" }, brief: { product: "当前查询商品" } };
    await marketing({ projectId: "P1", rawJson, sha256, productQuery: { name: "本次商品" } }).runPreproduction({ projectId: "P1", intent: "营销", isMarketing: true, metadata });
    expect(studioMocks.create).toHaveBeenCalledWith("营销", { brief: metadata.brief, dataMining: { name: "本次商品" } }, expect.objectContaining({ dataMiningRaw: JSON.parse(rawJson), dataMiningRefresh: true, skipDataMiningReview: true }));
    expect(metadata._dataDossier.name).toBe("伪造档案");
  });
  it("营销原生起稿消费 G1 核对的本轮原文和限制，拒绝换成另一个需求", async () => {
    studioMocks.create.mockResolvedValue({ success: true, stages: {} });
    const intent = "虚构角色演示商品，尾帧显示品牌。";
    const rawIntent = `用 GrowthTest ${intent}`;
    const creativeRequirements = freezeMarketingCreativeRequirements(rawIntent);
    const restrictions = ["用户设定不属于已核实商品主张。"];
    const studio = marketing({ projectId: "P1", rawJson, sha256, productQuery: { name: "本次商品" }, creativeRequirements, restrictions });
    await expect(studio.runPreproduction({ projectId: "P1", intent: "另一个请求", isMarketing: true }))
      .rejects.toThrow("MARKETING_CREATIVE_REQUIREMENTS_UNBOUND");
    expect(studioMocks.create).not.toHaveBeenCalled();
    await studio.runPreproduction({ projectId: "P1", intent: `${intent}\n已登记平台要求`, rawIntent, isMarketing: true });
    const actual = studioMocks.create.mock.calls[0]![0];
    expect(actual).toContain(intent);
    expect(actual).toContain(restrictions[0]);
    expect(studioMocks.create.mock.calls[0]![2]).toMatchObject({ _workloomCustomerIntent: rawIntent });
  });
});
