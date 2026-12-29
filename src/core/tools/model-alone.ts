/**
 * What a script may send a model the user allowed. Permission for a model covers that model's own price: not another
 * model, and not a service the provider sells beside it, such as web search, file search, a faster tier or an analysis
 * add-on. Providers keep adding those, so a request in a documented format may only hold fields known to belong to the
 * model's own run; an unknown one is refused before anything is sent.
 */
import type { JsonValue } from "@earendil-works/chord/json";

export type JsonRecord = { readonly [key: string]: JsonValue };

export const isJsonRecord = (value: JsonValue | undefined): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const words = (list: string) => new Set(list.trim().split(/\s+/));

/**
 * From the API references of OpenAI, Anthropic, Google, OpenRouter, OpenCode and xAI, December 2026. Left out for what
 * they buy or hide: `web_search_options`, `search_parameters`, `plugins`, `mcp_servers`, `deferred_tools`, `container`,
 * `storage_options`, `keyterms` and `diarize` (add-ons of some transcribers), `separate_tracks` (billed at a rate of its
 * own), and what is kept at the provider and can
 * hold tools of its own or a file xAI would search (`preset`, `conversation`, `previous_response_id`, `cachedContent`, `agent`).
 */
const FIELDS = words(`
  messages input instructions guidelines system prompt max_tokens max_completion_tokens max_output_tokens temperature top_p top_k
  top_a min_p frequency_penalty presence_penalty repetition_penalty logit_bias logprobs top_logprobs n seed stop
  stop_sequences stream stream_options response_format text verbosity modalities audio image_config reasoning
  reasoning_effort thinking enable_thinking thinking_budget output_config tools tool_choice parallel_tool_calls
  max_tool_calls prediction cache_control prompt_cache_key prompt_cache_options prompt_cache_retention metadata user
  safety_identifier session_id trace store include truncation background context_management
  provider service_tier serviceTier speed deferred

  contents systemInstruction system_instruction generationConfig generation_config safetySettings safety_settings
  toolConfig tool_config labels response_modalities response_mime_type previous_interaction_id

  dimensions encoding_format input_type query documents top_n return_documents
  questions state assets fields reference_date

  size quality resolution aspect_ratio output_format output_compression style moderation image images mask markup
  input_fidelity input_references image_edit_details partial_images frame_count frame_duration_ms negative_prompt
  duration seconds frame_images generate_audio callback_url creativity upscale_factor task previous_job_id video
  keyframes reference_images reference_audios last_frame content ratio extra area disable_prompt_enhanced

  voice voice_id stream_format output_delivery timestamp_granularities file language input_audio
  languages keywords chunking_strategy vad_threshold text_normalization optimize_streaming_latency with_timestamps replace source_url url format audio_format sample_rate multichannel channels filler_words
`);

/** Fields that hold messages, each with parts of its own. */
const MESSAGES = ["messages", "input", "contents", "content", "system"];

/**
 * The messages and parts that only talk to the model. Others declare tools inside a message (`additional_tools`,
 * `tool_addition`), name something kept at the provider, or attach a file, which xAI searches and OpenRouter can parse,
 * each for a price.
 */
const PARTS = words(`
  message text input_text output_text summary_text reasoning_text refusal reasoning thinking redacted_thinking thought
  image image_url input_image audio audio_url input_audio video video_url input_video
  function_call function_call_output function_result custom_tool_call custom_tool_call_output tool_use tool_result
  user_input model_output search_result compaction
`);

/**
 * Services Cloudflare's resold models take as a field of their own, each model with other names for the rest: search,
 * and what its price lists charge for beside size and length (key terms, speakers, medical speech, lyrics written for a
 * song), with the other transcript analyses.
 */
const SERVICES =
  /search|(^|_)grounding|^(plugins|mcp_servers|service_tier|domain|lyrics_optimizer)$|keyterm|word_boost|diariz|speaker_labels|sentiment|entity_detection|highlights|chapters|^iab_|^content_safety|summar|redact/i;

/** Fields that hold the user's own data and shapes, whose names say nothing about a service. */
const DATA = new Set([...MESSAGES, "tools", "response_format", "state", "questions", "metadata"]);

/** How OpenRouter picks among a model's hosts. Its `options` go to a host unread, and can turn on services there. */
const ROUTING = words(`
  allow_fallbacks data_collection enforce_distillable_text ignore max_price only order preferred_max_latency
  preferred_min_throughput quantizations require_parameters sort tee zdr
`);

/** Options of Cloudflare's envelope that say how the answer comes back. */
const DELIVERY = ["background", "webhookUrl", "webhookFormat"];

/** Names of another model to run. */
const OTHERS = ["model", "models", "fallbacks", "preset"];

/** An untyped tool is a function when it holds nothing else. */
const FUNCTION = words(
  "name description parameters input_schema input_examples strict cache_control",
);

const ORDINARY_TIERS = new Set<JsonValue>([
  null,
  "auto",
  "default",
  "standard",
  "standard_only",
  "flex",
]);

/** Whether `tool` only describes a function for the model to ask for; any other runs at the provider, for a price. */
const describesFunction = (tool: JsonValue): boolean => {
  if (!isJsonRecord(tool)) return false;
  if (tool.type !== undefined) return tool.type === "function" || tool.type === "custom";
  const keys = Object.keys(tool);
  return (
    (tool.name !== undefined && keys.every((key) => FUNCTION.has(key))) ||
    (keys.length === 1 && /^function_?declarations$/i.test(keys[0] ?? ""))
  );
};

const isOff = (value: JsonValue | undefined) =>
  value === undefined || value === null || value === false || value === "";

const holdsOnly = (value: JsonRecord, ...names: string[]) =>
  Object.keys(value).every((key) => names.includes(key));

/**
 * What a model's request may hold:
 * - `documented`: the fields of a format its provider documents, all known here.
 * - `enveloped`: those inside Cloudflare's envelope, `{ input, options }`.
 * - `resold`: fields of the model's own, some of which buy a service beside it.
 * - `hosted`: fields of the model's own, all within its price.
 */
export type RequestFields = "documented" | "enveloped" | "resold" | "hosted";

/** Refuses a body that would run or buy something besides `model`, which is all the user allowed. */
export function requireAlone(body: JsonRecord, model: string, takes: RequestFields): void {
  const refuse = (what: string): never => {
    throw new Error(
      `Leave ${what} out of body: the user allowed ${model} alone, and this can run or charge for something else`,
    );
  };

  const checkTools = (tools: JsonValue | undefined, where: string) => {
    if (tools !== undefined && !(Array.isArray(tools) && tools.every(describesFunction)))
      refuse(`every tool but functions of yours (${where})`);
  };

  const checkParts = (value: JsonValue | undefined, where: string): void => {
    if (Array.isArray(value)) return value.forEach((item) => checkParts(item, where));
    if (!isJsonRecord(value)) return;
    if (value.type !== undefined && !(typeof value.type === "string" && PARTS.has(value.type)))
      refuse(`${where} of type ${JSON.stringify(value.type)}`);
    // xAI's text parts share their shape with its file parts.
    if (!isOff(value.file)) refuse(`${where} with a file`);
    checkTools(value.tools, `${where}.tools`);
    // A call's own arguments are data, whatever they hold.
    for (const key of ["content", "output", "parts"]) checkParts(value[key], where);
  };

  const checkServices = (value: JsonValue | undefined, where: string): void => {
    if (Array.isArray(value)) return value.forEach((item) => checkServices(item, where));
    if (!isJsonRecord(value)) return;
    for (const [key, item] of Object.entries(value)) {
      if (DATA.has(key)) continue;
      if (SERVICES.test(key) && !isOff(item)) refuse(`${where}${key}`);
      checkServices(item, `${where}${key}.`);
    }
  };

  const checkRouting = (provider: JsonValue | undefined) => {
    if (provider === undefined || provider === null) return;
    // As text, in a form, it would hide what is in it.
    if (!isJsonRecord(provider)) return refuse("provider as text");
    const unread = Object.keys(provider).find((key) => !ROUTING.has(key));
    if (unread !== undefined) refuse(`provider.${unread}`);
    // `openai/fast` is a host's pricier tier, where `openai` is the host.
    for (const key of ["only", "order"])
      if ([provider[key]].flat().some((host) => typeof host === "string" && host.includes("/")))
        refuse(`a host's variant in provider.${key}`);
  };

  const other = OTHERS.find((key) => Object.hasOwn(body, key));
  if (other !== undefined) refuse(other);
  checkTools(body.tools, "tools");
  // Cloudflare's envelope holds the model's own body, and options that can carry headers.
  if ((takes === "enveloped" || takes === "resold") && isJsonRecord(body.input)) {
    const { input, options, ...others } = body;
    requireAlone(input, model, takes);
    if (!isOff(options) && !(isJsonRecord(options) && holdsOnly(options, ...DELIVERY)))
      refuse(`options but ${DELIVERY.join(", ")}`);
    return requireAlone(others, model, takes);
  }
  for (const key of MESSAGES) checkParts(body[key], key);
  if (takes === "hosted") return;
  if (takes === "resold") return checkServices(body, "");

  // A form names a list's field `name[]`.
  const unknown = Object.keys(body).find((key) => !FIELDS.has(key.replace(/\[\]$/, "")));
  if (unknown !== undefined) refuse(unknown);
  checkRouting(body.provider);
  // A form can carry it as text, which would hide what is in it.
  if (typeof body.image_config === "string") refuse("image_config as text");
  checkServices(body.image_config, "image_config.");
  if (
    !isOff(body.extra) &&
    !(isJsonRecord(body.extra) && holdsOnly(body.extra, "prompt_expansion_mode"))
  )
    refuse("extra but prompt_expansion_mode");
  // A prompt kept at the provider, with a model and tools of its own.
  if (isJsonRecord(body.prompt)) refuse("a stored prompt");
  for (const key of ["service_tier", "serviceTier"]) {
    const tier = body[key];
    if (tier !== undefined && !ORDINARY_TIERS.has(tier)) refuse(`${key} ${JSON.stringify(tier)}`);
  }
  // How fast a voice talks, or a model's pricier fast mode.
  if (body.speed !== undefined && body.speed !== "standard" && Number.isNaN(Number(body.speed)))
    refuse(`speed ${JSON.stringify(body.speed)}`);
}
