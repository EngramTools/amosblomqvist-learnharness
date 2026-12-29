import { createHash } from "node:crypto";
import type {
  ModelCatalogResponse,
  PluginAgentDefinition,
  PluginAgentSnapshot,
  PluginAgentTool,
  PluginBackendContext,
  PluginModelSpec,
} from "learnharness-plugin-api";
import { isRecord } from "./json-record.ts";
import type { LearnerProfileView } from "./learner-store.ts";
import { LearnerStore } from "./learner-store.ts";
import { learnerProfileTools } from "./learner-profile-tools.ts";
import type { NeedsLevel, PassageAnswer, PassageMode, PassagePayload, PassageResult } from "./passage-contract.ts";
import { definition as passageDefinition } from "./passage-contract.ts";
import type { PassageSegmenter } from "./passage-coverage.ts";
import {
  gradePassageAnswer,
  scheduledPassageMode,
  validatePassageAnswer,
  validatePassageQuestion,
} from "./passage-question.ts";
import { coachProfile, type StoredSettings } from "./settings-store.ts";
import type { Vocabulary } from "./vocab-lookup.ts";

/** The read-or-listen start message when the cheap model slot is unset. */
export const CHEAP_SLOT_MISSING = "Configure the cheap model slot in LearnHarness settings to use Read or listen.";
/** The grading message when the agent id names no accepted passage. */
export const NO_ACCEPTED_PASSAGE = "No accepted passage for this request.";

/** The dependencies the passage agent and its handlers share with the rest of the backend. */
export type PassageAgentDeps = {
  settings: StoredSettings;
  options: { segmenter?: PassageSegmenter; now?: () => number };
  dataDirectory: string;
  vocabulary: Vocabulary;
  canListen: () => boolean;
  assertActive: () => void;
};

/** The definition id is a hash of the model spec, so one registration serves every run on that model. */
export function passageAgentDefinitionId(model: PluginModelSpec): string {
  return "passage_" + createHash("sha256").update(JSON.stringify(model)).digest("hex").slice(0, 24);
}

/** The cheap model slot from the catalog; throws the configured message when the slot is unset. */
function cheapModel(catalog: ModelCatalogResponse): PluginModelSpec {
  const cheap = catalog.slots.cheap;
  if (!cheap) throw new Error(CHEAP_SLOT_MISSING);
  return {
    provider: cheap.model.provider,
    id: cheap.model.id,
    ...(cheap.thinkingLevel !== undefined ? { thinkingLevel: cheap.thinkingLevel } : {}),
  };
}

/** The prompt for the passage agent: the scheduled mode, the working level and the interests (or everyday life). */
function passagePrompt(profile: LearnerProfileView & { nextPassageMode: PassageMode }): string {
  const topic = profile.interests.length > 0
    ? `the learner's interests: ${profile.interests.join(", ")}`
    : "everyday life (the learner has not saved any interests)";
  return [
    `Write a short graded reading passage in the scheduled mode ${profile.nextPassageMode}.`,
    `The learner's working level is ${profile.levelLabel ?? profile.workingLevel}.`,
    `Write about ${topic}.`,
    "Call learner_profile for the details, then submit the finished passage with submit_passage.",
  ].join(" ");
}

/** The accepted passage stored in the agent transcript, or undefined while none has been accepted yet. */
function acceptedPassage(snapshot: PluginAgentSnapshot): PassagePayload | undefined {
  for (let index = snapshot.messages.length - 1; index >= 0; index--) {
    const message = snapshot.messages[index];
    if (!message || !isRecord(message)) continue;
    if (message.role !== "toolResult" || message.toolName !== "submit_passage") continue;
    if (message.isError === true) continue;
    if (isRecord(message.details)) return message.details as unknown as PassagePayload;
  }
  return undefined;
}

/** The agent's learner_profile tool: the native tool behind a PluginAgentTool server tool. */
function profileAgentTool(deps: PassageAgentDeps): PluginAgentTool {
  const language = () => coachProfile(deps.settings).targetLanguage;
  const profile = learnerProfileTools(deps.dataDirectory, language, deps.canListen)[0]!;
  return {
    name: profile.name,
    description: profile.description,
    parameters: profile.parameters,
    execute: profile.execute,
  };
}

/** The agent's submit_passage tool: the coverage and mode check, then the accepted passage as the run's result. */
function submitAgentTool(ctx: PluginBackendContext, deps: PassageAgentDeps): PluginAgentTool {
  return {
    name: "submit_passage",
    description: "Submit a graded reading passage. The checker reports every problem to fix; correct each listed offender and call submit_passage again.",
    parameters: passageDefinition.questionSchema,
    endRun: true,
    execute: async (_toolCallId, params, signal) => {
      if (signal?.aborted) throw new Error("Passage submission cancelled.");
      const problems = validatePassageQuestion(params, {
        vocabulary: deps.vocabulary,
        dataDirectory: deps.dataDirectory,
        canListen: deps.canListen(),
        segmenter: deps.options.segmenter,
      });
      if (problems) {
        return { content: [{ type: "text", text: problems.join("\n") }], details: {}, isError: true };
      }
      const payload = params as PassagePayload;
      ctx.events.emit("passage-ready");
      return { content: [{ type: "text", text: "Passage accepted." }], details: payload };
    },
  };
}

function passageAgentDefinition(id: string, model: PluginModelSpec, ctx: PluginBackendContext, deps: PassageAgentDeps): PluginAgentDefinition {
  return {
    id,
    model,
    instructions: [
      "Write a short graded reading passage for a language learner.",
      "Call learner_profile to read the learner's working level, interests and the scheduled passage mode.",
      "Introduce 3 to 5 new words at or above the learner's level and use each at least twice.",
      "Submit the passage with submit_passage; when it reports problems, correct every listed offender and call submit_passage again.",
    ].join(" "),
    tools: [profileAgentTool(deps), submitAgentTool(ctx, deps)],
  };
}

/** The request id of a start-passage input; throws when it is missing or blank. */
function requestIdOf(input: unknown): string {
  const requestId = isRecord(input) ? input.requestId : undefined;
  if (typeof requestId !== "string" || !requestId.trim()) throw new Error("Expected a request id.");
  return requestId;
}

/** The agent id of a get-passage-agent or grade-passage-answer input; throws when it is missing or blank. */
function agentIdOf(input: unknown): string {
  const id = isRecord(input) ? input.id : undefined;
  if (typeof id !== "string" || !id.trim()) throw new Error("Expected an agent id.");
  return id;
}

/** The profile a passage is written for. */
type PassageProfile = LearnerProfileView & { nextPassageMode: PassageMode };

/** The learner's profile with the scheduled mode, or the level choices to offer when there is no working level. */
function passageProfile(deps: PassageAgentDeps): PassageProfile | NeedsLevel {
  const locale = coachProfile(deps.settings).targetLanguage;
  const store = LearnerStore.load(deps.dataDirectory);
  const profile = store.read(locale);
  if (profile.workingLevel === null) return { needsLevel: { locale, levelOptions: profile.levelOptions } };
  return { ...profile, nextPassageMode: scheduledPassageMode(store, locale, deps.canListen()) };
}

/** Starts one passage run: the cheap model, the agent registered once per model, then one prompt. */
function passageStarter(
  ctx: PluginBackendContext,
  deps: PassageAgentDeps,
): (requestId: string, profile: PassageProfile) => Promise<{ id: string }> {
  const registered = new Set<string>();

  // Recorded only once register returns, so a failed registration is attempted again on the next start.
  const ensureRegistered = (model: PluginModelSpec): string => {
    const definitionId = passageAgentDefinitionId(model);
    if (registered.has(definitionId)) return definitionId;
    const unregister = ctx.agents.register(passageAgentDefinition(definitionId, model, ctx, deps));
    registered.add(definitionId);
    ctx.cleanup(unregister);
    return definitionId;
  };

  const sendPrompt = async (definitionId: string, prompt: string, requestId: string) => {
    const conversation = ctx.agents.create(definitionId);
    await ctx.agents.send(conversation.id, prompt, { requestId, purpose: "user" });
    return { id: conversation.id };
  };

  return async (requestId, profile) => {
    const model = cheapModel(await ctx.inference.catalog());
    return sendPrompt(ensureRegistered(model), passagePrompt(profile), requestId);
  };
}

/** The read-or-listen backend handlers: start a passage agent per request, and read its status and accepted passage. */
export function passageAgentHandlers(ctx: PluginBackendContext, deps: PassageAgentDeps): (() => void)[] {
  const startPassage = passageStarter(ctx, deps);
  // One start per request id, reserved in the same tick as the check, so a concurrent or replayed call shares it.
  const starts = new Map<string, Promise<{ id: string }>>();

  return [
    ctx.handle("start-passage", input => {
      deps.assertActive();
      const requestId = requestIdOf(input);
      const reserved = starts.get(requestId);
      if (reserved) return reserved;
      const profile = passageProfile(deps);
      // Nothing is reserved without a level: the same request id can start once one is saved.
      if ("needsLevel" in profile) return profile;
      const started = startPassage(requestId, profile);
      starts.set(requestId, started);
      // A failed start releases its request id, so a retry with the same id runs again from the top.
      started.catch(() => { if (starts.get(requestId) === started) starts.delete(requestId); });
      return started;
    }),
    ctx.handle("get-passage-agent", input => {
      deps.assertActive();
      const snapshot = ctx.agents.get(agentIdOf(input));
      const passage = acceptedPassage(snapshot);
      return {
        status: snapshot.status,
        ...(snapshot.error ? { error: snapshot.error } : {}),
        ...(passage ? { passage } : {}),
      };
    }),
  ];
}

/** The passage a passage agent's submit_passage accepted (it passed the coverage and mode checks), or the no-passage error. */
function storedPassage(ctx: PluginBackendContext, id: string): PassagePayload {
  const snapshot = ctx.agents.get(id);
  const passage = snapshot.definitionId.startsWith("passage_") ? acceptedPassage(snapshot) : undefined;
  if (!passage) throw new Error(NO_ACCEPTED_PASSAGE);
  return passage;
}

/** The view's grading bridge: the agent's stored passage graded once, by the same logic and word-bank writes as gradeAnswer. */
export function gradePassageAnswerHandler(ctx: PluginBackendContext, deps: PassageAgentDeps): (() => void)[] {
  const graded = new Map<string, PassageResult>();
  return [
    ctx.handle("grade-passage-answer", input => {
      deps.assertActive();
      const id = agentIdOf(input);
      const answer = isRecord(input) ? input.answer : undefined;
      const problems = validatePassageAnswer(answer);
      if (problems) throw new Error(problems[0]);
      // A repeat (a double click or a remount) returns the first result instead of writing a second history entry.
      const previous = graded.get(id);
      if (previous) return previous;
      const result = gradePassageAnswer(storedPassage(ctx, id), answer as PassageAnswer, deps.vocabulary, deps.dataDirectory, deps.options.now ?? Date.now);
      // An unavailable result wrote nothing, so a later attempt may still record the answer.
      if (result.status === "ok") graded.set(id, result);
      return result;
    }),
  ];
}
