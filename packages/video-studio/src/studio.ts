import { videoRuntimeRoot } from "./runtime-root.js";
/**
 * studio.ts —— 视频工作室核心桥：HyperrealitySystem（vendor）→ 视频经理运行时
 *
 * 职责：
 *  1. 装配 vendor 的 HyperrealitySystem（注入 WorkloomLLMEngine，禁止静默降级）
 *  2. 把 7 个确认门挂到宿主审批回调（宿主负责创建 IM 审批卡并等待裁决）
 *  3. 把流水线生命周期事件吐给宿主事件汇（宿主负责落 biz_events 五元事件）
 *  4. 产物（PRD/镜头提示词包/定妆照清单）以结构化结果返回，宿主入 asset-cms
 *
 * 本包不直接依赖 @workloom/* ——通过回调接口解耦，由 apps/server 完成接线。
 */

import { createRequire } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runWithConfirmationHandler, type ConfirmationHandler } from "./confirmation.js";
import { resolveGate, type GateVerdict } from "./gates.js";
import { WorkloomLLMEngine } from "./llm-adapter.js";
import { createPortraitRuntime, type PortraitRuntimeOptions } from "./portrait-runtime.js";
import { bindStudioEngineCheckpoints, bindStudioProductionRepairFeedback, type StudioCheckpointAdapter } from "./studio-checkpoints.js";
import type { PromptRepairContext } from "./prompt-repair-plan.js";
import {
  applyDurationPolicyToManager,
  installVendorAudioDisciplineBridge,
  installVendorConfigIsolatorBridge,
  installVendorContractBridge,
  installVendorDurationPolicyBridge,
  installVendorDurationProjectionBridge,
  installVendorFieldQualityBridge,
  installVendorMicroMotionBridge,
  installVendorDiscoveryFixBridge,
  installVendorDiscoveryNarrativeBridge,
  installVendorPhaseInternalsDiagnostics,
  installVendorPhaseDiagnosticsBridge,
  installVendorPromptRebuildBridge,
  installVendorNarrativePromptReviewBridge,
  installVendorPreproductionReviewBridge,
  installVendorQualityGateBridge,
  installSharedBridge,
  narrativeSpeechPolicy,
  runWithDurationProjectionPolicy,
  restoreMarketingDiscoveryCheckpoint,
  type DurationProjectionEvent,
  type SourceBoundMarketingDiscovery,
} from "./vendor-compat.js";
import { AUDIO_DISCIPLINE_CLAUSE, AUDIO_NEGATIVE_TERMS } from "./shot-spec.js";
import { loadDurationRules } from "./duration-rules.js";
import { installVendorMarketingPriceBridge } from "./marketing-price-contract.js";
import { installVendorMarketingReferenceBridge, sourceBoundMarketingAssemblyRaw, verifiedMarketingDossierInput,
  verifyMarketingCreativeRequirements, withExplicitMarketingCreativeClaims, type MarketingCreativeRequirements } from "./marketing-dossier-input.js";

/** 全局桥只安装一次；可变的日志和事件出口属于调用它的异步运行。 */
interface StudioBridgeScope {
  log: (line: string) => void;
  onDurationEvent: (event: DurationProjectionEvent) => void;
  onPromptReview?: (prompts: readonly Record<string, unknown>[]) => void;
  marketingDiscovery?: SourceBoundMarketingDiscovery;
  assertCheckpointActive?: () => void;
}
const studioBridgeScopes = new AsyncLocalStorage<StudioBridgeScope>();
const logFromBridge = (line: string): void => { studioBridgeScopes.getStore()?.log(line); };
const emitFromDurationBridge = (event: DurationProjectionEvent): void => {
  studioBridgeScopes.getStore()?.onDurationEvent(event);
};

interface CreativeThemeGeneratorLike {
  generate?: (...args: unknown[]) => unknown;
}

/** vendor 引擎暴露的最小结构（HyperrealitySystem 实例方法） */
interface HyperrealitySystemLike {
  creativeThemeGenerator?: CreativeThemeGeneratorLike;
  create(
    intent: string,
    metadata: Record<string, unknown>,
    options: Record<string, unknown>
  ): Promise<PreproductionResult>;
}

interface HyperrealitySystemCtor {
  new (options: Record<string, unknown>): HyperrealitySystemLike;
}

export interface PreproductionResult {
  success: boolean;
  stages?: Record<string, unknown>;
  [key: string]: unknown;
}

/** 宿主审批回调：收到待审批内容，返回裁决（由 IM 审批卡驱动） */
export type ApprovalCallback = (approval: {
  gate: string;
  vendorType: string;
  title: string;
  contentMd: string;
  runId: string | null;
}) => Promise<GateVerdict>;

/** 宿主事件汇：流水线生命周期事件（宿主落五元事件库） */
export type EventSink = (event: {
  kind:
    | "pipeline.started"
    | "pipeline.gate.requested"
    | "pipeline.gate.resolved"
    | "pipeline.duration.projected"
    | "pipeline.duration.infeasible"
    | "pipeline.duration.skipped"
    | "pipeline.duration.package_check"
    | "pipeline.prompt.repair_requested"
    | "pipeline.prompt.repair_completed"
    | "pipeline.prompt.repair_blocked"
    | "pipeline.prompt.repair_exhausted"
    | "pipeline.finished"
    | "pipeline.failed"
    | "pipeline.deferred_render_incomplete";
  projectId: string;
  runId: string | null;
  gate?: string;
  payload?: Record<string, unknown>;
}) => void | Promise<void>;

/** 定妆照真实出图配置（StudioConfig.portraits 口径；workDir/projectId 由 studio 运行期补齐） */
export type StudioPortraitConfig =
  | (Omit<PortraitRuntimeOptions, "workDir" | "projectId" | "log"> & { enabled?: true })
  | { enabled: false };

export interface StudioConfig {
  llm: WorkloomLLMEngine;
  /** 项目工作目录（checkpoints / characters / confirmations 等运行产物根） */
  workDir: string;
  onApproval: ApprovalCallback;
  onEvent?: EventSink;
  /** Capture the current native rows after normalization, immediately before G6 sees them. */
  onPromptReview?: (prompts: readonly Record<string, unknown>[]) => void;
  /** Preflight the exact native prompt report before portrait/media generation. */
  onPromptPreflight?: (input: {
    prompts: readonly Record<string, unknown>[];
    contentMd: string;
    runId: string | null;
  }) => Promise<GateVerdict>;
  /** The host verifies durable checkpoint identity, approval, dependencies and source freshness. */
  checkpoints?: StudioCheckpointAdapter;
  /** Private verified late-stage diagnosis; affects only PRODUCTION author input and descendants. */
  productionRepairFeedback?: string;
  /** Structured, host-verified repair scope. It is author context, never a final prompt field. */
  promptRepairContext?: PromptRepairContext;
  /** @deprecated 仅保留调用兼容性，已忽略；超时由各次模型请求的传输层负责。 */
  totalDeadlineMs?: number;
  llmTimeoutMs?: number;
  /**
   * 定妆照真实出图（火山方舟 Seedream）。缺省或 `enabled:false` 时保持 vendor 默认：
   * interactive + spec（只出规格包，不出图）——那是"等人确认"的旧口径，全自动预生产必须开启。
   */
  portraits?: StudioPortraitConfig;
  /**
   * 渲染移交宿主 render-operator（融合设计 §6：vendor 只做预生产，渲染由 render-operator
   * 按 G8 围栏提交）。true 时 vendor Layer 3 只做校验不提交 —— 避免同一批镜头被
   * vendor 与宿主各提交一次、双份烧额度。
   */
  deferRender?: boolean;
  /** 运行期日志（默认 console.log） */
  log?: (line: string) => void;
  /**
   * 镜头时长策略（2026-09-23）：默认从媒体目录读取模型能力（Seedance 2.5 实测 4–30s），
   * 并把 vendor 的三处 15s 口径统一放宽，避免"计划能拍、提交被拒"或节奏被悄悄夹紧。
   */
  durationPolicy?: { maxSingleShotSeconds?: number; minSingleShotSeconds?: number };
  /**
   * 商品情报档案（Stage -2 · 珍妮纺织机）运行参数（2026-09-25 激活）。
   *
   * 为什么要有：vendor 的情报层是**数据驱动**的（`metadata.dataMining` / `metadata.brief.product`
   * 存在才跑），而 `spec` 模式且无 executor 时只产出《采集任务书》、不产档案——宿主此前
   * 两样都没接，于是营销片实际等于叙事片跑法。这里把四个运行开关显式透传给 vendor：
   *
   *  - `mode`：`spec`（出任务书，等执行方回填）| `api`（注入 executor 全自动五站）；
   *  - `executor`：api 模式的检索执行器（宿主实现，见 apps/server/src/video/data-mining-executor.ts）；
   *  - `refresh`：命中旧档案也强制重跑（默认复用未过期档案，30 天 stale）；
   *  - `raw`：执行方已完成回填时直接装订（免重复检索）；
   *  - `storeRoot`：档案落盘根（缺省 `<workDir>/dossiers`，按工作区隔离）。
   */
  dataMining?: {
    mode?: "spec" | "api";
    executor?: (stage: string, plan: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
    refresh?: boolean;
    raw?: Record<string, unknown>;
    storeRoot?: string;
    staleAfterDays?: number;
    /** 仅服务宿主在完整来源/G1通过后装配；浏览器metadata中的同名字段没有权限。 */
    verifiedRaw?: { projectId: string; rawJson: string; sha256: string; productQuery: Record<string, unknown>;
      specSourceUrls?: Record<string, string>; creativeRequirements?: MarketingCreativeRequirements; restrictions?: string[];
      explicitCreativeClaimsOnly?: true };
  };
}

export interface RunInput {
  projectId: string;
  /** 创作意图原文（故事/主题/营销 Brief） */
  intent: string;
  /** 宿主绑定的客户原文，供审核合同校验。intent 可以附带本次路由和片型指导。 */
  rawIntent?: string;
  metadata?: Record<string, unknown>;
  /** 是否为社媒营销类输入（决定是否强制情报层节点 0） */
  isMarketing?: boolean;
}

/**
 * 审批门对外展示的是业务内容，不是内部资产绑定的回执字段。
 * 角色 ID、portraitRef 与 authorization 继续留在运行上下文中，仅从 G2 创意正文剥离。
 */
export function sanitizeGateContent(gate: string, content: string): string {
  if (gate !== "G2_THEME") return content;
  return content
    .replace(
      /(?:\[默认模特锚点\]\s*)?id=[^;；\n]+[;；][\s\S]{0,1800}?name=[^;；\n]+[;；][\s\S]{0,1800}?authorization=[^\n]*/gu,
      "\n",
    )
    .replace(/^\s*(?:id|name|portraitRef|authorization)=[^\n]*$/gmu, "")
    .replace(/^\s*[║│|]?\s*ized\s*[║│|]?\s*$/gmu, "")
    .replace(/平江路讲述人/gu, "授权角色")
    .replace(/bundles\/ai-video\/library\/characters\/[^\s；;]+/gu, "【系统内部角色资产】")
    .replace(
      /时长口径:\s*Brief\s*覆盖（生成器推导\s*\d+(?:\.\d+)?s\s*→\s*(\d+(?:\.\d+)?s)）/gu,
      "时长口径: 用户 Brief 指定为 $1（已冻结）",
    )
    .replace(/请确认以上创意主题是否符合您的预期：[\s\S]*$/u, "")
    .replace(/^\s*[║│|]+\s*$/gmu, "")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

/** Resolve the same platform profile used to plan the work, instead of silently falling back to cinematic 16:9. */
export function packageAuditOptions(
  metadata: Record<string, unknown>,
  targetDuration: number | null,
): { targetDuration?: number; platform?: string } {
  const selection = metadata.platformSelection && typeof metadata.platformSelection === "object"
    ? metadata.platformSelection as Record<string, unknown>
    : {};
  const brief = metadata.brief && typeof metadata.brief === "object"
    ? metadata.brief as Record<string, unknown>
    : {};
  const prd = metadata._prd && typeof metadata._prd === "object"
    ? metadata._prd as Record<string, unknown>
    : {};
  const positioning = prd.productPositioning && typeof prd.productPositioning === "object"
    ? prd.productPositioning as Record<string, unknown>
    : {};
  const raw = String(
    metadata.platform
    ?? selection.id
    ?? brief.platform
    ?? positioning.targetPlatform
    ?? "",
  ).trim();
  const aliases: Record<string, string> = {
    "抖音": "douyin",
    "快手": "kuaishou",
    "小红书": "xiaohongshu",
    "视频号": "wechat-channels",
    "微信视频号": "wechat-channels",
    "哔哩哔哩": "bilibili",
    "B站": "bilibili",
    "tiktok": "tiktok",
  };
  const platform = aliases[raw] ?? (raw ? raw.toLowerCase().replace(/\s+/gu, "-") : "");
  return {
    ...(Number.isFinite(Number(targetDuration)) && Number(targetDuration) > 0
      ? { targetDuration: Number(targetDuration) }
      : {}),
    ...(platform ? { platform } : {}),
  };
}

function isProjectCreativeIntensity(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

/**
 * 用项目显式创意强度统一生成主题口径。返回新对象，不改写 vendor 生成结果；
 * 只在强度是真实的 [0,1] 有限数字时覆盖任务值，缺失/非法输入保持原样。
 */
function applyProjectCreativeIntensity(result: unknown, creativeIntensity: unknown): unknown {
  if (!isProjectCreativeIntensity(creativeIntensity)) return result;
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const theme = result as Record<string, unknown>;
  if (!Array.isArray(theme.tasks)) return { ...theme };
  return {
    ...theme,
    tasks: theme.tasks.map((task) => task && typeof task === "object" && !Array.isArray(task)
      ? { ...(task as Record<string, unknown>), creative_style: creativeIntensity }
      : task),
  };
}

export function attachDefaultCharacterAnchor(
  intent: string,
  metadata: Record<string, unknown>,
): { intent: string; metadata: Record<string, unknown> } {
  const existing = Array.isArray(metadata.characters) ? metadata.characters : [];
  const explicitlyUsesDefault = /(?:使用|采用|启用|使用系统|使用仓库)?\s*(?:内置)?默认模特/u.test(intent)
    && !/(?:不使用|不要|无需|禁止|拒绝)\s*(?:内置)?默认模特/u.test(intent);
  const normalized = intent.normalize("NFKC");
  const excluded = (index: number): boolean =>
    /(?:不使用|不用|不采用|不指定|不要(?:使用)?|无需(?:使用)?|禁止(?:使用)?|拒绝(?:使用)?)\s*(?:(?:仓内|仓库中|系统|内置)\s*)*$/u
      .test(normalized.slice(0, index));
  const ordinalMentions = [...normalized.matchAll(/(?:第\s*)?([0-9]+|[零一二两三四五六七八九十]+)\s*号\s*模特/gu)];
  const selectsOne = (value: string): boolean => value === "1" || value === "一";
  const selectedOrdinals = ordinalMentions.filter(match => !excluded(match.index)).map(match => match[1]!);
  const explicitlyUsesOne = selectedOrdinals.some(selectsOne);
  if (!explicitlyUsesOne && (existing.length > 0 || !explicitlyUsesDefault)) {
    return { intent, metadata };
  }
  try {
    const repoRoot = videoRuntimeRoot(import.meta.url);
    const charactersRoot = path.resolve(repoRoot, "bundles/ai-video/library/characters");
    const registryPath = path.join(charactersRoot, "registry.json");
    const registry = JSON.parse(readFileSync(registryPath, "utf8")) as {
      defaultModel?: string;
      models?: Array<{ ordinal?: number; id?: string; name?: string; aliases?: string[]; archive?: string; authorization?: string }>;
    };
    const model = registry.models?.find((item) => explicitlyUsesOne ? item.ordinal === 1 : item.id === registry.defaultModel);
    if (!model?.id || !model.name || !model.archive) {
      if (explicitlyUsesOne) throw new Error("注册表缺少有效的 1 号模特");
      return { intent, metadata };
    }
    const namedIds = new Set([...normalized.matchAll(/\b[a-z\d]+(?:-[a-z\d]+)+\b/gi)]
      .filter(match => !excluded(match.index)).map(match => match[0].toLowerCase()));
    const alternativeId = registry.models?.some(item => item.id && item.id !== model.id && namedIds.has(item.id));
    const alternativeOrdinal = selectedOrdinals.some(value => (selectsOne(value) ? 1 : Number(value)) !== model.ordinal);
    const conflictingNegation = explicitlyUsesOne && ordinalMentions.some(match => selectsOne(match[1]!) && excluded(match.index));
    const selectedId = typeof metadata.defaultCharacterId === "string" ? metadata.defaultCharacterId.trim() : "";
    if (alternativeId || alternativeOrdinal || conflictingNegation || selectedId && selectedId !== model.id) {
      throw new Error("BUILTIN_CHARACTER_SELECTION_CONFLICT：同一作业选定了相互冲突的内置角色");
    }
    const archive = path.resolve(repoRoot, model.archive);
    const profilePath = path.join(archive, "profile.json");
    const profile = JSON.parse(readFileSync(profilePath, "utf8")) as {
      id?: string;
      name?: string;
      authorization?: { status?: string; expiresAt?: string };
      portraitSets?: Array<{ version?: number; dir?: string; active?: boolean }>;
    };
    if (profile.id !== model.id || !profile.name) {
      throw new Error(`默认模特档案身份不一致：${model.id}`);
    }
    const activeSet = profile.portraitSets?.find((item) => item.active && item.dir);
    if (!activeSet?.dir) throw new Error(`默认模特缺少活动定妆照版本：${model.id}`);
    const portraitDir = path.resolve(archive, activeSet.dir);
    const frontPortrait = readdirSync(portraitDir)
      .filter((name) => /-front\.(?:png|jpe?g|webp)$/iu.test(name))
      .sort()[0];
    if (!frontPortrait) throw new Error(`默认模特缺少 front 定妆照：${model.id}`);
    const portraitAbs = path.join(portraitDir, frontPortrait);
    if (!existsSync(portraitAbs)) throw new Error(`默认模特 front 定妆照不存在：${portraitAbs}`);
    const portraitRef = path.relative(repoRoot, portraitAbs).split(path.sep).join("/");
    const current = existing[0] as Record<string, unknown> | undefined;
    if (existing.length > 0 && (existing.length !== 1 || current?.id !== model.id
      || current.name !== undefined && ![profile.name, ...(model.aliases ?? [])].includes(String(current.name))
      || current.archive !== undefined && current.archive !== model.archive
      || current.portraitRef !== undefined && current.portraitRef !== portraitRef)) {
      throw new Error("BUILTIN_CHARACTER_SELECTION_CONFLICT：已指定的角色或定妆照与本次内置选角不一致");
    }
    const authorization = profile.authorization?.status ?? model.authorization ?? "unknown";
    return {
      intent: `${intent}\n[默认模特锚点] id=${model.id}；name=${profile.name}；portraitRef=${portraitRef}；authorization=${authorization}`,
      metadata: {
        ...metadata,
        defaultCharacterId: model.id,
        characters: [{
          ...current,
          id: model.id,
          name: profile.name,
          aliases: model.aliases ?? [],
          role: "protagonist",
          archive: model.archive,
          portraitRef,
          authorization,
        }],
      },
    };
  } catch (error) {
    throw new Error(
      `DEFAULT_CHARACTER_ANCHOR_UNAVAILABLE：${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function resolveVendorEntry(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // src/ 运行（tsx）与 dist/ 运行（构建产物）两种布局都尝试
  const candidates = [
    path.resolve(videoRuntimeRoot(import.meta.url), "vendor/supermickey/hyperreality-system/index.js"),
    path.resolve(here, "../../../../vendor/supermickey/hyperreality-system/index.js")
  ];
  const require = createRequire(import.meta.url);
  for (const p of candidates) {
    try {
      require.resolve(p);
      return p;
    } catch {
      /* try next */
    }
  }
  throw new Error("未找到 vendor/supermickey/hyperreality-system/index.js");
}

export class VideoStudio {
  private readonly cfg: StudioConfig;

  constructor(cfg: StudioConfig) {
    this.cfg = cfg;
  }

  /**
   * 跑一条完整预生产流水线（节点 0 情报 → 主题 → 洞察 → PRD → 镜头提示词 → 定妆照）
   * 渲染不在此内：渲染由 render-operator 消费 render_scripts 后单独执行（融合设计 §6）
   */
  async runPreproduction(input: RunInput): Promise<PreproductionResult> {
    const { cfg } = this;
    const anchored = attachDefaultCharacterAnchor(input.intent, structuredClone(input.metadata ?? {}));
    const metadata = anchored.metadata;
    let effectiveIntent = anchored.intent;
    delete metadata._dataDossier;
    const verified = cfg.dataMining?.verifiedRaw;
    let verifiedRaw: Record<string, unknown> | undefined;
    let marketingDiscovery: SourceBoundMarketingDiscovery | undefined;
    if (input.isMarketing) {
      if (!verified || verified.projectId !== input.projectId || createHash("sha256").update(verified.rawJson).digest("hex") !== verified.sha256) {
        throw new Error("MARKETING_G1_REQUIRED：营销创意只能消费本次宿主G1通过的事实回填");
      }
      const parsed = JSON.parse(verified.rawJson) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || ["A1", "A2", "A3"].some(stage => !parsed[stage] || typeof parsed[stage] !== "object")) {
        throw new Error("MARKETING_G1_REQUIRED：本次事实回填未覆盖三站");
      }
      if (!verified.productQuery || typeof verified.productQuery.name !== "string" || !verified.productQuery.name.trim()
        || Object.keys(verified.productQuery).some(key => !["name", "brand", "category", "model"].includes(key))) {
        throw new Error("MARKETING_G1_REQUIRED：商品查询必须来自本次已审事实包");
      }
      metadata.dataMining = verifiedMarketingDossierInput(parsed);
      verifiedRaw = sourceBoundMarketingAssemblyRaw(parsed, verified.specSourceUrls ?? {});
      if (verified.creativeRequirements !== undefined) {
        if (!verifyMarketingCreativeRequirements(verified.creativeRequirements)
          || (input.rawIntent ?? input.intent) !== verified.creativeRequirements.intent
          || !Array.isArray(verified.restrictions) || !verified.restrictions.every(value => typeof value === "string" && value.trim())) {
          throw new Error("MARKETING_CREATIVE_REQUIREMENTS_UNBOUND：营销创作输入与 G1 核对的创作合同不同");
        }
        marketingDiscovery = { intent: verified.creativeRequirements.intent, product: verified.productQuery.name,
          restrictions: verified.restrictions };
        const selection = metadata.platformSelection as { aspectRatio?: unknown } | undefined;
        const brief = metadata.brief as Record<string, unknown> | undefined;
        if (typeof selection?.aspectRatio === "string" && !brief?.aspectRatio && !brief?.aspect_ratio) {
          metadata.brief = { ...brief, aspectRatio: selection.aspectRatio };
        }
        effectiveIntent += `\n\n【已核对的创作与交付约束】\n按本次客户创作要求（creativeRequirements.intent）落实以下限制。\n${verified.restrictions.join("\n")}`;
      }
    }
    const log = cfg.log ?? ((line: string) => console.log(line));
    const require = createRequire(import.meta.url);
    const { HyperrealitySystem } = require(resolveVendorEntry()) as {
      HyperrealitySystem: HyperrealitySystemCtor;
    };

    const emit: EventSink = (e) => (cfg.onEvent ? cfg.onEvent(e) : undefined);
    let runId: string | null = null;
    let approvalFailure: { error: unknown } | undefined;
    let checkpointFailure: { error: unknown } | undefined;
    const assertCheckpointActive = (): void => {
      if (checkpointFailure) throw checkpointFailure.error;
      if (cfg.llm.hasUnknownOutcome()) throw new Error("STUDIO_CHECKPOINT_OUTCOME_UNKNOWN：原运行存在未核实的模型结果");
    };

    const handler: ConfirmationHandler = async (req) => {
      const gate = resolveGate(req.type);
      await emit({
        kind: "pipeline.gate.requested",
        projectId: input.projectId,
        runId: req.runId ?? runId,
        gate,
        payload: { vendorType: req.type }
      });
      let verdict: GateVerdict;
      try {
        if (cfg.checkpoints) assertCheckpointActive();
        verdict = await cfg.onApproval({
          gate,
          vendorType: req.type,
          title: `预生产确认门 · ${gate}`,
          contentMd: sanitizeGateContent(gate, req.content),
          runId: req.runId ?? runId
        });
      } catch (error) {
        // A missing approval cannot become the vendor's PRD-generation fallback.
        approvalFailure = { error };
        log(`[studio] ${gate} 审批处理器失败（${error instanceof Error ? error.name : "unknown"}），按未批准结束本次预生产`);
        verdict = { approved: false, reason: `APPROVAL_UNVERIFIED: ${gate} 未取得可核实的审批结果`, fatal: "APPROVAL_UNVERIFIED" };
      }
      await emit({
        kind: "pipeline.gate.resolved",
        projectId: input.projectId,
        runId: req.runId ?? runId,
        gate,
        payload: { approved: verdict.approved, reason: verdict.reason }
      });
      /**
       * Approved 门的 suggestions 是复盘建议，不是“用户修改意见”。
       * Vendor 的 `_confirmRequirementList` 会在 suggestions 非空时重新生成，
       * 曾把已通过的 G3 建议误写进 PRD 的“用户要求/禁止元素”。只在未通过时回传建议。
       */
      return verdict.approved ? { ...verdict, suggestions: [] } : verdict;
    };

    let lastProjectedTarget: number | null = null;
    const bridgeScope: StudioBridgeScope = {
      log,
      onPromptReview: cfg.onPromptReview,
      marketingDiscovery,
      ...(cfg.checkpoints ? { assertCheckpointActive } : {}),
      onDurationEvent: (event) => {
        if (typeof event.targetSeconds === "number" && event.targetSeconds > 0) {
          lastProjectedTarget = event.targetSeconds;
        }
        void emit({
          kind: `pipeline.duration.${event.kind}`,
          projectId: input.projectId,
          runId,
          payload: {
            source: event.source,
            targetSeconds: event.targetSeconds,
            totalSeconds: event.totalSeconds,
            raised: event.shots.filter((shot) => shot.raised).map((shot) => shot.shotId),
            lowered: event.shots.filter((shot) => shot.lowered).map((shot) => shot.shotId),
            message: event.message ?? null
          }
        });
        if (event.kind !== "projected") {
          log(`[studio] 时长投影 ${event.kind}（${event.source}）：${event.message ?? ""}`);
        }
      }
    };
    return runWithConfirmationHandler(handler, () => studioBridgeScopes.run(bridgeScope, async () => {
      const disposers: Array<() => void> = [];
      const keep = (dispose: () => void): void => { disposers.push(dispose); };
      let runFailure: { error: unknown } | undefined;
      try {
        keep(installVendorMarketingPriceBridge());
        if (verifiedRaw) keep(installVendorMarketingReferenceBridge());
        /**
         * 注入依赖保活（vendor ConfigIsolator 会摊平类实例，见 vendor-compat.ts）：
         * 必须在本实例装配之前打上，否则注入的 LLM 引擎在隔离后变成"空心对象"，
         * 链路最开头的创意主题生成器会静默降级成规则兜底（真机 2026-09-22 事故）。
         */
        keep(installSharedBridge("vendor-config-isolator", () => installVendorConfigIsolatorBridge()));
        /** 阶段异常栈诊断：Phase 3/3.5 失败时把栈写进 run 日志（vendor 只打 message，真机无法定位行号） */
        keep(installSharedBridge("vendor-phase-diagnostics", () => installVendorPhaseDiagnosticsBridge({ log: logFromBridge })));
        /**
         * 字段质检桥：Phase 3.5 对结构化 timeline 崩 `tl.match` / `result.reports` 缺失导致整套质检失败
         * （真机：FieldGuard 默认模板覆盖 6 镜并标记降级）。入参归一 + 结果兜底。
         */
        keep(installSharedBridge("vendor-field-quality", () => installVendorFieldQualityBridge({ log: logFromBridge })));
        /**
         * 微动作桥：`_extractCameraDistance` 只读 `camera`（实际字段是 camera_movement）+ 模板缺 neutral
         * → 真机两次 run 均 0/6 增强（环节空转）。补齐字段映射与 neutral 模板。
         */
        keep(installSharedBridge("vendor-micro-motion", () => installVendorMicroMotionBridge({ log: logFromBridge })));
        /**
         * 契约桥：Phase1→2/2→3/3→Output 的类型不匹配此前只告警（且 autoFix 对逐镜头字段不生效），
         * 导致对象字段以 `[object Object]` 进入提示词。这里做入参归一 + 契约账本留痕。
         */
        keep(installSharedBridge("vendor-contract", () => installVendorContractBridge({ log: logFromBridge })));
        /**
         * 提示词重建桥：Phase 3 失败（真机 `Assignment to constant variable.`）时 6 镜 prompt 为空，
         * 最终被 PipelineGuard 严格模式拦下、整条 run 无产物。用 vendor 自己的组装器按字段重建，
         * 并标记 promptRebuilt（非静默兜底）。
         */
        keep(installSharedBridge("vendor-prompt-rebuild", () => installVendorPromptRebuildBridge({ log: logFromBridge })));
        /** 后续字段质检/标题/导演增强会再改 prompt；G6 前必须重新按冻结策略投影。 */
        keep(installSharedBridge("vendor-narrative-prompt-review", () => installVendorNarrativePromptReviewBridge({
          log: logFromBridge,
          capture: (prompts) => studioBridgeScopes.getStore()?.onPromptReview?.(prompts),
        })));
        /** G7 消费完整三件套、摘要、时间轴和真实有效处理时间，不接受截断摘要。 */
        keep(installSharedBridge("vendor-preproduction-review", () => installVendorPreproductionReviewBridge({ log: logFromBridge })));
        /** 非数值的 unverified 验收口径不得被算成 NaN 并让全片质检假红。 */
        keep(installSharedBridge("vendor-quality-gate", () => installVendorQualityGateBridge()));
        /** 需求洞察 _fillDefaults 修复（数组保形 + 消除 const 重赋值，静态审计发现） */
        keep(installSharedBridge("vendor-discovery-fix", () => installVendorDiscoveryFixBridge({ log: logFromBridge })));
        /** 叙事/营销隔离、人物契约补全与需求洞察首个 JSON 修复 */
        keep(installSharedBridge("vendor-discovery-narrative", () => installVendorDiscoveryNarrativeBridge({
          log: logFromBridge,
          requireVerifiedPrd: () => Boolean(studioBridgeScopes.getStore()),
          marketingDiscovery: () => studioBridgeScopes.getStore()?.marketingDiscovery,
          assertActive: () => studioBridgeScopes.getStore()?.assertCheckpointActive?.(),
        })));
        /** Phase 3 后融合链路深栈诊断（vendor 内部 catch 会吞掉栈帧） */
        keep(installSharedBridge("vendor-phase-internals-diagnostics", () => installVendorPhaseInternalsDiagnostics({ log: logFromBridge })));
        /** 镜头内音频纪律（禁止 BGM）与时长策略（模型能力 4–30s）两条产品口径 */
        keep(installSharedBridge("vendor-audio-discipline", () => installVendorAudioDisciplineBridge({
          clause: AUDIO_DISCIPLINE_CLAUSE,
          negativeTerms: AUDIO_NEGATIVE_TERMS,
          log: logFromBridge
        })));
        const durationRules = loadDurationRules();
        const maxSingleShot = cfg.durationPolicy?.maxSingleShotSeconds ?? durationRules.modelMax;
        const minSingleShot = cfg.durationPolicy?.minSingleShotSeconds ?? durationRules.modelMin;
        const inputSpeechPolicy = narrativeSpeechPolicy([
          input.intent,
          JSON.stringify(input.metadata ?? {}),
        ].join("\n"));
        /**
         * 桥按"进程级共享 + 引用计数"安装（T-2026-0925-0001）：
         * 预生产 run 允许并发，而桥是进程全局的；若每个 run 各自装卸，
         * 先结束的 run 会把仍在运行的 run 的补丁一起还原（时长口径中途分裂）。
         * 共享常量采用模型目录能力；每次运行的收紧策略由实例和异步作用域投影执行，
         * 不把首个项目的 min/max 或事件出口捕获成进程策略。
         */
        keep(installSharedBridge("vendor-duration-policy", () =>
          installVendorDurationPolicyBridge({
            maxSingleShotSeconds: durationRules.modelMax,
            minSingleShotSeconds: durationRules.modelMin,
            log: logFromBridge
          })
        ));
        /**
         * 镜头时长单点守恒投影桥（T-2026-0925-0001）：
         * 把 vendor 的四处时长决策（剧本总量对齐 / 制作归一 / 运行期约束 / 台词修复后的重排）
         * 全部收敛到宿主投影器；`WORKLOOM_DURATION_PROJECTION=off` 可一键回到原行为（回滚开关）。
         */
        const projectionEnabled = (process.env.WORKLOOM_DURATION_PROJECTION ?? "on") !== "off";
        keep(projectionEnabled
          ? installSharedBridge("vendor-duration-projection", () =>
              installVendorDurationProjectionBridge({
                minShotSeconds: durationRules.modelMin,
                maxShotSeconds: durationRules.modelMax,
                log: logFromBridge,
                onEvent: emitFromDurationBridge
              })
            )
          : () => undefined);
        if (!projectionEnabled) log("[studio] 时长投影桥已按 WORKLOOM_DURATION_PROJECTION=off 关闭（回滚态）");
        log(
          `[studio] 时长策略：单镜 ${minSingleShot}–${maxSingleShot}s（模型目录口径，Seedance 2.5 实测上限 30s）`
          + `；口径清单 ${durationRules.sources.length} 条（在用 ${durationRules.sources.filter((s) => s.live).length} / 未接线 ${durationRules.nonLive.length}）`
        );
        if (!durationRules.aligned) {
          log(
            `[studio] ⚠️ 仍有在用口径低于模型上限：`
            + durationRules.blockers.map((b) => `${b.id}=${b.value}s`).join("；")
          );
        }

        /**
         * 项目产物目录：checkpoints / characters / 渲染输出一律收在同一 workDir 下。
         * vendor 的三个引擎各自读 `options.<engine>.charactersDir`（顶层 charactersDir 不生效），
         * 必须逐个显式下发，否则引擎回落到 vendor 仓库自带的 characters/，定妆照与绑定清单会对不上。
         */
        const charactersDir = path.join(cfg.workDir, "characters", input.projectId);
        const renderOutputDir = path.join(cfg.workDir, "video-output", input.projectId);

        /**
         * 定妆照真实出图（2026-09-21 真机修复）：不开则 vendor 停在 interactive+spec →
         * completedPortraits=0 → 渲染门 BINDING_MANIFEST_INVALID。
         */
        const portraitCfg = cfg.portraits;
        const portraitRuntime = portraitCfg && portraitCfg.enabled !== false && portraitCfg.apiKey
          ? createPortraitRuntime({
              ...portraitCfg,
              workDir: cfg.workDir,
              projectId: input.projectId,
              log
            })
          : null;
        if (portraitCfg && portraitCfg.enabled !== false && !portraitCfg.apiKey) {
          log("[studio] 定妆照真实出图未启用：缺少图像模型密钥（保持 vendor 规格包口径，不出图）");
        }

        const system = new HyperrealitySystem({
          llmEngine: cfg.llm,
          productionEngine: {
            charactersDir,
            agentConfig: {
              enableLLMAgents: true,
              llmTimeout: cfg.llmTimeoutMs ?? 180_000,
              llmMaxRetries: 2,
              llmModel: cfg.llm.model,
              fastModel: cfg.llm.fastModel,
              promptFusionConcurrency: 1,
              checkpointDir: path.join(cfg.workDir, "checkpoints", input.projectId),
              enableResume: true
            }
          },
          scriptEngine: { charactersDir },
          renderingEngine: { charactersDir, outputDir: renderOutputDir },
          charactersDir,
          durationConstraint: { maxSingleShot, minSingleShot }
        });
        if (cfg.checkpoints) {
          bindStudioEngineCheckpoints(system as unknown as Record<string, unknown>, cfg.checkpoints, {
            projectId: input.projectId, rawIntent: input.rawIntent ?? input.intent, intent: input.intent,
            metadata: input.metadata ?? {}, isMarketing: input.isMarketing === true,
            marketing: verified ? { rawSha256: verified.sha256, productQuery: verified.productQuery,
              creativeRequirements: verified.creativeRequirements, restrictions: verified.restrictions } : null,
          }, {
            assertActive: assertCheckpointActive,
            onFailure: (error) => { checkpointFailure ??= { error }; },
            ...(marketingDiscovery ? {
              restoreDiscovery: (output) => restoreMarketingDiscoveryCheckpoint(output, marketingDiscovery!),
            } : {}),
          });
        }
        if (cfg.productionRepairFeedback !== undefined) {
          bindStudioProductionRepairFeedback(
            system as unknown as Record<string, unknown>,
            cfg.productionRepairFeedback,
            cfg.promptRepairContext,
          );
        }
        /** 实例级放宽 rhythmProfiles（standard 12 / slow 15 → 模型上限），否则 30s 单镜会被重新夹紧 */
        applyDurationPolicyToManager(
          (system as unknown as { durationConstraintManager?: unknown }).durationConstraintManager,
          maxSingleShot,
          minSingleShot
        );
        /**
         * 项目显式 metadata.creativeIntensity 是主题与后续需求/脚本的共同口径。
         * 在主题确认前统一生成任务；外层包装确保 checkpoint 复用的主题结果同样被归一化。
         * 仅接受真实有限 [0,1] 数字，其他输入不改写，且不修改 vendor 返回的原始结果对象。
         */
        const explicitCreativeIntensity = metadata.creativeIntensity;
        const themeGenerator = system.creativeThemeGenerator;
        if (isProjectCreativeIntensity(explicitCreativeIntensity) && themeGenerator
          && typeof themeGenerator.generate === "function") {
          const originalGenerate = themeGenerator.generate;
          themeGenerator.generate = async (...args: unknown[]) =>
            applyProjectCreativeIntensity(await originalGenerate.apply(themeGenerator, args), explicitCreativeIntensity);
        }

        await emit({ kind: "pipeline.started", projectId: input.projectId, runId: null });
        /**
         * vendor create 的第三参是"运行期开关"（batchMode/portraitExecutor/portraitRuntime/dryRun/skipRender）。
         * deferRender=true 时 Layer 3 不提交（渲染由宿主 render-operator 走 G8 围栏提交），
         * 避免 vendor 与宿主对同一批镜头各提交一次、双份烧额度。
         */
        const createOptions: Record<string, unknown> = {
          _workloomCustomerIntent: input.rawIntent ?? input.intent,
        };
        if (cfg.deferRender === true) createOptions.skipRender = true;
        if (cfg.onPromptPreflight) createOptions.promptPreflight = cfg.onPromptPreflight;
        /**
         * 商品情报档案（Stage -2）开关透传：只有宿主显式装配才生效，
         * 未装配时 vendor 保持原有行为（spec 模式出任务书、不落档案）。
         */
        if (cfg.dataMining) {
          createOptions.dataMiningMode = cfg.dataMining.mode ?? "api";
          createOptions.dataMiningStoreRoot = cfg.dataMining.storeRoot
            ?? path.join(cfg.workDir, "dossiers");
          if (cfg.dataMining.executor) createOptions.dataMiningExecutor = cfg.dataMining.executor;
          if (cfg.dataMining.refresh) createOptions.dataMiningRefresh = true;
          if (cfg.dataMining.raw) createOptions.dataMiningRaw = cfg.dataMining.raw;
          if (cfg.dataMining.staleAfterDays) createOptions.dataMiningStaleDays = cfg.dataMining.staleAfterDays;
          log(
            `[studio] 商品情报档案已装配：mode=${String(createOptions.dataMiningMode)}`
            + `${cfg.dataMining.executor ? " + 真实检索执行器" : "（无执行器：只出采集任务书）"}`
            + `；档案根 ${String(createOptions.dataMiningStoreRoot)}`
          );
        }
        if (verifiedRaw) {
          createOptions.dataMiningRaw = verifiedRaw;
          createOptions.dataMiningRefresh = true;
          // G1已经由宿主在vendor.create之前评审；不受portrait batchMode影响，也不再次挑选旧缓存。
          createOptions.skipDataMiningReview = true;
        }
        if (portraitRuntime) {
          createOptions.batchMode = true;
          createOptions.portraitExecutor = "api";
          createOptions.portraitRuntime = portraitRuntime;
          const modelName = portraitCfg && portraitCfg.enabled !== false ? portraitCfg.model : "未指定模型";
          log(`[studio] 定妆照真实出图已启用（${modelName}，产物根 ${charactersDir}）`);
        }
        const create = () => system.create(effectiveIntent, metadata, createOptions);
        const result = await runWithDurationProjectionPolicy(
          { noDialogue: inputSpeechPolicy.allSpeechForbidden, minShotSeconds: minSingleShot, maxShotSeconds: maxSingleShot },
          verifiedRaw && verified?.explicitCreativeClaimsOnly ? () => withExplicitMarketingCreativeClaims(create) : create,
        );
        // Vendor consumes the explicit rejection; the caller still receives
        // the original infrastructure failure after vendor has stopped safely.
        if (approvalFailure) throw approvalFailure.error;
        if (checkpointFailure) throw checkpointFailure.error;
        if (portraitRuntime) {
          const index = portraitRuntime.snapshot();
          const characters = Object.keys(index.characters).length;
          const products = Object.keys(index.products).length;
          log(`[studio] 定妆照索引落盘：${portraitRuntime.indexPath()}（角色 ${characters} / 商品 ${products}）`);
        }
        /**
         * 作品级校验（T-2026-0925-0001，问题 P10）：
         * vendor 的 `PromptDeliveryGuard.verifyPackage`（片头在场 / 平台时长带 / 禁全部同长 / 总时长 ±15%）
         * 此前**全仓 0 处调用**，等于不存在；这里在预生产产物返回后、宣告 finished 之前补上，
         * 结果落 `pipeline.duration.package_check` 事件（只报告不阻断；阻断由渲染提交侧负责）。
         */
        try {
          const shots = (
            (result?.stages?.productionEngine as { shots?: Array<Record<string, unknown>> } | undefined)?.shots ?? []
          ).filter((shot) => Number(shot.duration ?? 0) > 0);
          if (shots.length > 0) {
            const guardMod = createRequire(import.meta.url)(
              path.resolve(
                videoRuntimeRoot(import.meta.url),
                "vendor/supermickey/hyperreality-system/engines/production-engine/agents/prompt-delivery-guard.js"
              )
            ) as { PromptDeliveryGuard: new () => { verifyPackage: (list: unknown[], options?: Record<string, unknown>) => { pass: boolean; issues: string[] } } };
            const check = new guardMod.PromptDeliveryGuard().verifyPackage(
              shots,
              packageAuditOptions(metadata, lastProjectedTarget),
            );
            await emit({
              kind: "pipeline.duration.package_check",
              projectId: input.projectId,
              runId,
              payload: {
                pass: check.pass,
                issueCount: check.issues.length,
                issues: check.issues.slice(0, 20),
                targetSeconds: lastProjectedTarget,
                shots: shots.length,
                totalSeconds: shots.reduce((sum, shot) => sum + Number(shot.duration ?? 0), 0)
              }
            });
            if (!check.pass) {
              log(`[studio] ⚠️ 作品级时长校验未通过（${check.issues.length} 项）：${check.issues.slice(0, 5).join("；")}`);
            }
          }
        } catch (err) {
          log(`[studio] 作品级校验跳过：${err instanceof Error ? err.message : String(err)}`);
        }
        await emit({
          kind: result.success
            ? "pipeline.finished"
            : cfg.deferRender === true
              ? "pipeline.deferred_render_incomplete"
              : "pipeline.failed",
          projectId: input.projectId,
          runId,
          payload: { stages: Object.keys(result.stages ?? {}) }
        });
        return result;
      } catch (err) {
        runFailure = { error: err };
        await emit({
          kind: "pipeline.failed",
          projectId: input.projectId,
          runId,
          payload: { error: err instanceof Error ? err.message : String(err) }
        });
        throw err;
      } finally {
        const cleanupErrors: unknown[] = [];
        for (const dispose of disposers.reverse()) {
          try {
            dispose();
          } catch (err) {
            cleanupErrors.push(err);
          }
        }
        if (cleanupErrors.length > 0) {
          throw new AggregateError(
            [...(runFailure ? [runFailure.error] : []), ...cleanupErrors],
            "video-studio-bridge-cleanup-failed"
          );
        }
      }
    }));
  }
}
