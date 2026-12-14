/** Editorial rhythm is measured on the finished timeline, independently of provider clip length. */
import { createHash } from "node:crypto";

export const RHYTHM_PLAN_VERSION = "editorial-rhythm/v1";
export type RhythmProfile = "natural" | "fast-cut" | "cinematic";
export type RhythmRole = "fast" | "hold" | "breath" | "story";
export interface RhythmSegment {
  id: string; sourceId: string; inSeconds: number; outSeconds: number; durationSeconds?: number;
  role?: RhythmRole; cutReason?: string; beatIndex?: number;
  /** Explicit source intervals that must survive intact: a spoken sentence or complete action. */
  protectedRanges?: Array<{ inSeconds: number; outSeconds: number; kind: "speech" | "action"; reason: string }>;
  lockTrim?: boolean;
}
export interface RhythmBeatEvidence {
  status: "measured" | "unverified"; sourceSha256: string; method: string;
  beatTimesSeconds: number[]; /** Times already mapped onto this output timeline. */
  confidence?: number;
}
export interface RhythmSoundCue {
  atSeconds: number; kind: "impact" | "whoosh" | "ambience" | "silence" | "music-entry" | "music-exit";
  reason: string; gainDb?: number;
}
export interface RhythmPlanInput {
  profile?: RhythmProfile; segments: RhythmSegment[]; beatEvidence?: RhythmBeatEvidence;
  soundCues?: RhythmSoundCue[]; beatToleranceSeconds?: number;
}
export interface RhythmPlan {
  version: typeof RHYTHM_PLAN_VERSION; profile: RhythmProfile; inputSha256: string;
  totalSeconds: number; cutTimesSeconds: number[];
  segments: Array<RhythmSegment & { durationSeconds: number; startSeconds: number; endSeconds: number }>;
  beatEvidence: RhythmBeatEvidence | null; soundCues: RhythmSoundCue[];
}
export interface RhythmIssue { code: string; severity: "error" | "advisory"; segmentId: string | null; detail: string }
export interface RhythmAudit {
  version: typeof RHYTHM_PLAN_VERSION; pass: boolean; status: "passed" | "failed" | "unverified";
  plan: RhythmPlan | null; issues: RhythmIssue[];
  measured?: { cuts: number[]; totalSeconds: number; worstOffsetSeconds: number };
  evidence: { timeline: "declared" | "measured"; artisticQuality: "unverified"; beatAlignment: "declared" | "unverified" };
}
// Source bounds are independent of the tolerance for discrete output frames.
const timeEpsilon = 1e-6;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const round = (value: number): number => Number(value.toFixed(6));

/** Strictly compile declared ranges. No automatic speed changes, source padding, or invented beats. */
export function buildRhythmPlan(input: RhythmPlanInput): RhythmPlan {
  if (!input || typeof input !== "object" || !Array.isArray(input.segments) || !input.segments.length) throw new Error("RHYTHM_SEGMENTS_REQUIRED");
  if (input.profile !== undefined && !["natural", "fast-cut", "cinematic"].includes(input.profile)) throw new Error("RHYTHM_PROFILE_INVALID");
  let cursor = 0;
  const seen = new Set<string>();
  const segments = input.segments.map((segment) => {
    if (!segment || typeof segment !== "object" || typeof segment.id !== "string" || !segment.id.trim() || seen.has(segment.id)
      || typeof segment.sourceId !== "string" || !segment.sourceId.trim()) throw new Error("RHYTHM_SEGMENT_ID_INVALID");
    seen.add(segment.id);
    if (!finite(segment.inSeconds) || !finite(segment.outSeconds) || segment.inSeconds < 0 || segment.outSeconds <= segment.inSeconds) throw new Error(`RHYTHM_SOURCE_RANGE_INVALID: ${segment.id}`);
    const durationSeconds = round(segment.outSeconds - segment.inSeconds);
    if (durationSeconds <= 0) throw new Error("RHYTHM_SOURCE_RANGE_INVALID: " + segment.id);
    if (segment.durationSeconds !== undefined && (!finite(segment.durationSeconds) || Math.abs(segment.durationSeconds - durationSeconds) > 0.002)) throw new Error(`RHYTHM_DURATION_CONFLICT: ${segment.id}`);
    if (segment.role !== undefined && !["fast", "hold", "breath", "story"].includes(segment.role)) throw new Error(`RHYTHM_ROLE_INVALID: ${segment.id}`);
    const startSeconds = cursor; cursor = round(cursor + durationSeconds);
    return { ...segment, durationSeconds, startSeconds, endSeconds: cursor };
  });
  return { version: RHYTHM_PLAN_VERSION, profile: input.profile ?? "natural", inputSha256: digest(input), totalSeconds: cursor,
    cutTimesSeconds: segments.slice(0, -1).map((segment) => segment.endSeconds), segments,
    beatEvidence: input.beatEvidence ?? null, soundCues: input.soundCues ?? [] };
}

/** Errors concern verifiable contracts; editorial suggestions never masquerade as visual review. */
export function auditRhythmPlan(input: RhythmPlanInput, options: {
  sourceDurationsSeconds?: Record<string, number>; actualDurationsSeconds?: number[]; frameToleranceSeconds?: number;
} = {}): RhythmAudit {
  const issues: RhythmIssue[] = [];
  const issue = (code: string, severity: RhythmIssue["severity"], detail: string, segmentId: string | null = null): void => { issues.push({ code, severity, detail, segmentId }); };
  let plan: RhythmPlan;
  try { plan = buildRhythmPlan(input); } catch (error) {
    issue("RHYTHM_INPUT_INVALID", "error", error instanceof Error ? error.message : String(error));
    return { version: RHYTHM_PLAN_VERSION, pass: false, status: "failed", plan: null, issues,
      evidence: { timeline: "declared", artisticQuality: "unverified", beatAlignment: "unverified" } };
  }
  const tolerance = options.frameToleranceSeconds ?? 0.05;
  if (!finite(tolerance) || tolerance < 0 || tolerance > 0.2) issue("RHYTHM_TOLERANCE_INVALID", "error", "Frame tolerance must be between 0 and 0.2 seconds");
  const safeTolerance = finite(tolerance) && tolerance >= 0 && tolerance <= 0.2 ? tolerance : 0.05;
  for (const segment of plan.segments) {
    const sourceDuration = options.sourceDurationsSeconds?.[segment.sourceId];
    if (options.sourceDurationsSeconds && (!finite(sourceDuration) || sourceDuration <= 0)) issue("RHYTHM_SOURCE_UNMEASURED", "error", "Source duration has no current probe evidence", segment.id);
    else if (sourceDuration !== undefined && segment.outSeconds > sourceDuration + timeEpsilon) issue("RHYTHM_SOURCE_OVERRUN", "error", `Source ends at ${sourceDuration}s; requested out point is ${segment.outSeconds}s`, segment.id);
    if (segment.lockTrim && (segment.inSeconds > timeEpsilon || options.sourceDurationsSeconds !== undefined && (sourceDuration === undefined || Math.abs(segment.outSeconds - sourceDuration) > timeEpsilon))) issue("RHYTHM_LOCKED_SOURCE_TRIMMED", "error", "Complete-action trim lock requires the entire measured source", segment.id);
    if (segment.protectedRanges !== undefined && !Array.isArray(segment.protectedRanges)) issue("RHYTHM_PROTECTION_INVALID", "error", "protectedRanges must be an array", segment.id);
    for (const range of Array.isArray(segment.protectedRanges) ? segment.protectedRanges : []) {
      if (!range || !finite(range.inSeconds) || !finite(range.outSeconds) || range.inSeconds < 0 || range.outSeconds <= range.inSeconds
        || !["speech", "action"].includes(range.kind) || typeof range.reason !== "string" || !range.reason.trim()) issue("RHYTHM_PROTECTION_INVALID", "error", "Protected interval requires source in/out, kind, and evidence reason", segment.id);
      else if (range.inSeconds < segment.inSeconds - timeEpsilon || range.outSeconds > segment.outSeconds + timeEpsilon) issue("RHYTHM_PROTECTED_CONTENT_CUT", "error", `${range.kind}: ${range.reason}`, segment.id);
    }
    if (plan.profile === "fast-cut" && (typeof segment.cutReason !== "string" || !segment.cutReason.trim())) issue("RHYTHM_CUT_REASON_MISSING", "error", "Explicit fast cut requires a story, action, speech, or measured beat reason", segment.id);
  }
  if (plan.profile === "fast-cut") {
    // These are transparent editorial heuristics, not universal cinematic quality thresholds.
    const fast = plan.segments.filter((segment) => segment.role === "fast" && segment.durationSeconds <= 1.2);
    const rests = plan.segments.filter((segment) => ["hold", "breath"].includes(segment.role ?? "") && segment.durationSeconds >= 1.5);
    if (!fast.length || !rests.length) issue("RHYTHM_FAST_SLOW_MISSING", "error", "Fast-cut contract requires at least one fast segment <=1.2s and one hold/breath >=1.5s; cut duration alone is insufficient");
    if (!plan.segments.some((segment) => segment.role === "breath")) issue("RHYTHM_BREATH_MISSING", "error", "Fast-cut contract requires a declared breathing moment");
    if (!Array.isArray(plan.soundCues) || !plan.soundCues.length) issue("RHYTHM_SOUND_UNPLANNED", "advisory", "No action/ambience/music contrast cues were declared; sound design remains unverified");
  } else if (plan.segments.length >= 4 && Math.max(...plan.segments.map((s) => s.durationSeconds)) - Math.min(...plan.segments.map((s) => s.durationSeconds)) < 0.1) {
    issue("RHYTHM_FLAT_DURATION", "advisory", "Shot lengths are uniform; review whether the story needs an emphasis or breathing moment");
  }
  const actual = options.actualDurationsSeconds;
  let measured: RhythmAudit["measured"];
  if (actual !== undefined) {
    if (!Array.isArray(actual) || actual.length !== plan.segments.length) {
      issue("RHYTHM_OUTPUT_COUNT_MISMATCH", "error", "Measured output intervals do not cover the declared sequence");
    } else {
      let cursor = 0, worstOffsetSeconds = 0;
      const cuts: number[] = [];
      for (const [index, segment] of plan.segments.entries()) {
        const duration = actual[index];
        if (!finite(duration) || duration <= 0 || Math.abs(duration - segment.durationSeconds) > safeTolerance + timeEpsilon) {
          issue("RHYTHM_OUTPUT_DURATION_MISMATCH", "error", "Output duration differs from the source plan", segment.id);
          continue;
        }
        if (segment.protectedRanges && Array.isArray(segment.protectedRanges)
          && segment.protectedRanges.some(range => range && range.outSeconds > segment.inSeconds + duration + timeEpsilon)) {
          issue("RHYTHM_PROTECTED_CONTENT_CUT", "error", "Measured clip ends inside a protected interval", segment.id);
        }
        cursor += duration;
        const offset = Math.abs(cursor - segment.endSeconds);
        if (offset > safeTolerance + timeEpsilon) issue("RHYTHM_CUT_DRIFT", "error", "Measured cumulative cut outside the output tolerance", segment.id);
        worstOffsetSeconds = Math.max(worstOffsetSeconds, offset);
        if (index < actual.length - 1) cuts.push(cursor);
      }
      if (cuts.length === actual.length - 1 && cursor > 0 && !issues.some(entry => entry.severity === "error")) {
        measured = { cuts, totalSeconds: cursor, worstOffsetSeconds };
      }
    }
  }
  const beats = plan.beatEvidence;
  let measuredBeats = false;
  if (beats) {
    measuredBeats = beats.status === "measured" && /^[a-f0-9]{64}$/i.test(beats.sourceSha256) && typeof beats.method === "string" && Boolean(beats.method.trim())
      && Array.isArray(beats.beatTimesSeconds) && beats.beatTimesSeconds.length > 0
      && beats.beatTimesSeconds.every((time, index, all) => finite(time) && time >= 0 && (index === 0 || time > all[index - 1]!))
      && (beats.confidence === undefined || finite(beats.confidence) && beats.confidence >= 0 && beats.confidence <= 1);
    if (!measuredBeats) issue("RHYTHM_BEAT_EVIDENCE_UNVERIFIED", "advisory", "Measured beats require a source hash, method and strictly increasing finite timestamps; BPM metadata is insufficient");
  }
  const beatTolerance = input.beatToleranceSeconds ?? 0.08;
  if (!finite(beatTolerance) || beatTolerance < 0 || beatTolerance > 0.2) issue("RHYTHM_BEAT_TOLERANCE_INVALID", "error", "Beat tolerance must be between 0 and 0.2 seconds");
  for (const [index, segment] of plan.segments.slice(0, -1).entries()) if (segment.beatIndex !== undefined) {
    const cut = measured?.cuts[index] ?? segment.endSeconds;
    const beat = measuredBeats && Number.isInteger(segment.beatIndex) && segment.beatIndex >= 0 ? beats!.beatTimesSeconds[segment.beatIndex] : undefined;
    if (beat === undefined) issue("RHYTHM_BEAT_REFERENCE_INVALID", "error", "Claimed beat cut has no measured beat at this index", segment.id);
    else if (Math.abs(beat - cut) > beatTolerance + timeEpsilon) issue("RHYTHM_BEAT_MISALIGNED", "error", `Cut ${cut}s differs from measured beat ${beat}s`, segment.id);
  }
  if (!Array.isArray(plan.soundCues)) issue("RHYTHM_SOUND_CUE_INVALID", "error", "soundCues must be an array");
  for (const cue of Array.isArray(plan.soundCues) ? plan.soundCues : []) if (!cue || !finite(cue.atSeconds) || cue.atSeconds < 0 || cue.atSeconds > plan.totalSeconds
    || ["impact", "whoosh"].includes(cue.kind) && cue.atSeconds >= (measured?.totalSeconds ?? plan.totalSeconds)
    || !["impact", "whoosh", "ambience", "silence", "music-entry", "music-exit"].includes(cue.kind) || typeof cue.reason !== "string" || !cue.reason.trim()
    || cue.gainDb !== undefined && (!finite(cue.gainDb) || cue.gainDb < -60 || cue.gainDb > 0)) issue("RHYTHM_SOUND_CUE_INVALID", "error", "Sound cue requires a valid output time, supported kind, reason, and gain between -60 and 0 dB");
  const pass = !issues.some((entry) => entry.severity === "error");
  return { version: RHYTHM_PLAN_VERSION, pass, status: pass ? actual !== undefined ? "passed" : "unverified" : "failed", plan, issues, ...(measured ? { measured } : {}),
    // Supplied timestamps can be compared; this pure audit did not decode their music source.
    evidence: { timeline: actual !== undefined ? "measured" : "declared", artisticQuality: "unverified", beatAlignment: measuredBeats ? "declared" : "unverified" } };
}

/** Only explicitly authored synthetic cues execute here; ambience/music need their own source receipts. */
export function rhythmSfxPlacements(input: RhythmPlanInput): Array<{ atSec: number; kind: "impact" | "whoosh"; gainDb: number; reason: string }> {
  const audit = auditRhythmPlan(input);
  if (!audit.pass || !audit.plan) throw new Error("RHYTHM_SOUND_PLAN_INVALID");
  return audit.plan.soundCues.filter((cue): cue is RhythmSoundCue & { kind: "impact" | "whoosh" } => cue.kind === "impact" || cue.kind === "whoosh")
    .map((cue) => ({ atSec: cue.atSeconds, kind: cue.kind, gainDb: cue.gainDb ?? -18, reason: cue.reason }));
}

/** Same 1x timeline for picture and programme audio; reset timestamps only, never accelerate speech. */
export function rhythmTrimFilters(segment: Pick<RhythmSegment, "inSeconds" | "outSeconds">): { video: string; audio: string } {
  if (!finite(segment.inSeconds) || !finite(segment.outSeconds) || segment.inSeconds < 0 || segment.outSeconds <= segment.inSeconds) throw new Error("RHYTHM_SOURCE_RANGE_INVALID");
  const range = `start=${segment.inSeconds.toFixed(6)}:end=${segment.outSeconds.toFixed(6)}`;
  return { video: `trim=${range},setpts=PTS-STARTPTS`, audio: `atrim=${range},asetpts=PTS-STARTPTS` };
}

/**
 * Fit every editorial cut on the output grid. Each clip can occupy either
 * neighbouring frame count. A protected end can force the upper one.
 * Propagate the reachable intervals before selecting the closest cut points
 * backwards. This reserves space for later word endings without retiming.
 */
export function allocateRhythmFrames(plan: RhythmPlan, fps: number): number[] {
  if (!finite(fps) || fps < 1 || fps > 240) throw new Error("RHYTHM_EXPORT_FPS_INVALID");
  let lower = 0, upper = 0;
  const windows = plan.segments.map(segment => {
    const exact = (segment.outSeconds - segment.inSeconds) * fps;
    const guarded = segment.lockTrim ? exact : (segment.protectedRanges ?? []).reduce(
      (end, range) => Math.max(end, (range.outSeconds - segment.inSeconds) * fps), 0);
    const minimum = Math.max(1, Math.floor(exact + timeEpsilon), Math.ceil(guarded - timeEpsilon));
    const maximum = Math.ceil(exact - timeEpsilon);
    const ideal = segment.endSeconds * fps;
    lower = Math.max(lower + minimum, Math.floor(ideal + timeEpsilon));
    upper = Math.min(upper + maximum, Math.ceil(ideal - timeEpsilon));
    if (lower > upper || minimum > maximum) throw new Error("RHYTHM_FRAME_GRID_CONFLICT: " + segment.id);
    return { lower, upper, ideal, minimum, maximum };
  });
  const counts = new Array<number>(windows.length);
  let next = 0;
  for (let i = windows.length - 1; i >= 0; i--) {
    const current = windows[i]!, following = windows[i + 1];
    const first = following ? Math.max(current.lower, next - following.maximum) : current.lower;
    const last = following ? Math.min(current.upper, next - following.minimum) : current.upper;
    const end = Math.max(first, Math.min(last, Math.round(current.ideal)));
    if (following) counts[i + 1] = next - end;
    next = end;
  }
  counts[0] = next;
  return counts;
}
