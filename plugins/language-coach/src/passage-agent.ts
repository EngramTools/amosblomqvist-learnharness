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
import type { PassageAnswer, PassageMode, PassagePayload } from "./passage-contract.ts";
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

/** The read-or-listen start message when the learner has no working band yet. */
export const PASSAGE_NO_LEVEL = "Run the placement check first (ask the teacher in a teaching session).";
/** The read-or-listen start message when the cheap model slot is unset. */
export const CHEAP_SLOT_MISSING = "Configure the cheap model slot in LearnHarness settings to use Read or listen.";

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

/** The read-or-listen backend handlers: start a passage agent per request, and read its status and accepted passage. */
export function passageAgentHandlers(ctx: PluginBackendContext, deps: PassageAgentDeps): (() => void)[] {
  const registered = new Set<string>();
  const conversations = new Map<string, string>();

  return [
    ctx.handle("start-passage", async input => {
      deps.assertActive();
      const requestId = isRecord(input) ? input.requestId : undefined;
      if (typeof requestId !== "string" || !requestId.trim()) throw new Error("Expected a request id.");
      const existing = conversations.get(requestId);
      if (existing) return { id: existing };

      const locale = coachProfile(deps.settings).targetLanguage;
      const store = LearnerStore.load(deps.dataDirectory);
      const profile = store.read(locale);
      if (profile.workingLevel === null) throw new Error(PASSAGE_NO_LEVEL);

      const model = cheapModel(await ctx.inference.catalog());
      const definitionId = passageAgentDefinitionId(model);
      if (!registered.has(definitionId)) {
        registered.add(definitionId);
        ctx.cleanup(ctx.agents.register(passageAgentDefinition(definitionId, model, ctx, deps)));
      }
      const conversation = ctx.agents.create(definitionId);
      const prompt = passagePrompt({ ...profile, nextPassageMode: scheduledPassageMode(store, locale, deps.canListen()) });
      await ctx.agents.send(conversation.id, prompt, { requestId, purpose: "user" });
      conversations.set(requestId, conversation.id);
      return { id: conversation.id };
    }),
    ctx.handle("get-passage-agent", input => {
      deps.assertActive();
      const id = isRecord(input) ? input.id : undefined;
      if (typeof id !== "string" || !id.trim()) throw new Error("Expected an agent id.");
      const snapshot = ctx.agents.get(id);
      const passage = acceptedPassage(snapshot);
      return {
        status: snapshot.status,
        ...(snapshot.error ? { error: snapshot.error } : {}),
        ...(passage ? { passage } : {}),
      };
    }),
  ];
}

/** The view's grading bridge: the same logic as the graded-passage gradeAnswer, over the same word-bank writes. */
export function gradePassageAnswerHandler(ctx: PluginBackendContext, deps: PassageAgentDeps): (() => void)[] {
  return [
    ctx.handle("grade-passage-answer", input => {
      deps.assertActive();
      const record = isRecord(input) ? input : undefined;
      const payload = record?.payload;
      const answer = record?.answer;
      if (!isRecord(payload)) throw new Error("Expected a passage payload.");
      const problems = validatePassageAnswer(answer);
      if (problems) throw new Error(problems[0]);
      return gradePassageAnswer(
        payload as unknown as PassagePayload,
        answer as PassageAnswer,
        deps.vocabulary,
        deps.dataDirectory,
        deps.options.now ?? Date.now,
      );
    }),
  ];
}
