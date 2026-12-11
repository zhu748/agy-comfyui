import { createHash } from "node:crypto";
import type { ComfyClient } from "../comfyui/client.js";
import type { WorkflowValidationIssue, WorkflowValidationResult } from "../shared/types.js";
import { nodeTrustMetadata, record, resolveInstalledModelName, safeComfyName } from "../scoped/library/graph.js";
import { resolveWorkflowInputSpec } from "./input-schema.js";

const MODEL_INPUT_TO_FOLDER: Record<string, string[]> = {
  ckpt_name: ["checkpoints"],
  unet_name: ["diffusion_models", "unet"],
  diffusion_model: ["diffusion_models", "unet"],
  vae_name: ["vae"],
  lora_name: ["loras"],
  clip_name: ["text_encoders", "clip"],
  clip_name1: ["text_encoders", "clip"],
  clip_name2: ["text_encoders", "clip"],
  clip_name3: ["text_encoders", "clip"],
  clip_name4: ["text_encoders", "clip"],
  audio_encoder_name: ["audio_encoders"],
  control_net_name: ["controlnet"],
  model_name: ["upscale_models", "latent_upscale_models", "sams", "facerestore_models", "model_patches"],
  style_model_name: ["style_models"],
  gligen_name: ["gligen"],
  hypernetwork_name: ["hypernetworks"],
  photomaker_model_name: ["photomaker"],
  ipadapter_file: ["ipadapter"],
};

const CLASS_INPUT_TO_FOLDER: Record<string, Record<string, string[]>> = {
  CheckpointLoader: { ckpt_name: ["checkpoints"] },
  unCLIPCheckpointLoader: { ckpt_name: ["checkpoints"] },
  UNETLoader: { unet_name: ["diffusion_models", "unet"] },
  VAELoader: { vae_name: ["vae"] },
  CLIPLoader: { clip_name: ["text_encoders", "clip"] },
  DualCLIPLoader: { clip_name1: ["text_encoders", "clip"], clip_name2: ["text_encoders", "clip"] },
  TripleCLIPLoader: { clip_name1: ["text_encoders", "clip"], clip_name2: ["text_encoders", "clip"], clip_name3: ["text_encoders", "clip"] },
  QuadrupleCLIPLoader: { clip_name1: ["text_encoders", "clip"], clip_name2: ["text_encoders", "clip"], clip_name3: ["text_encoders", "clip"], clip_name4: ["text_encoders", "clip"] },
  CLIPVisionLoader: { clip_name: ["clip_vision"] },
  AudioEncoderLoader: { audio_encoder_name: ["audio_encoders"] },
  LoraLoader: { lora_name: ["loras"] },
  LoraLoaderModelOnly: { lora_name: ["loras"] },
  UpscaleModelLoader: { model_name: ["upscale_models"] },
  LatentUpscaleModelLoader: { model_name: ["latent_upscale_models", "upscale_models"] },
  ModelPatchLoader: { model_name: ["model_patches"] },
  QwenImageDiffsynthControlnet: { model_name: ["model_patches"] },
  ControlNetLoader: { control_net_name: ["controlnet"] },
  DiffControlNetLoader: { control_net_name: ["controlnet"] },
  StyleModelLoader: { style_model_name: ["style_models"] },
  GLIGENLoader: { gligen_name: ["gligen"] },
  HypernetworkLoader: { hypernetwork_name: ["hypernetworks"] },
  PhotoMakerLoader: { photomaker_model_name: ["photomaker"] },
};

function getModelFoldersForInput(classType: string, inputName: string): string[] | undefined {
  const byClass = Object.hasOwn(CLASS_INPUT_TO_FOLDER, classType) ? CLASS_INPUT_TO_FOLDER[classType] : undefined;
  if (byClass && Object.hasOwn(byClass, inputName)) return byClass[inputName];
  return Object.hasOwn(MODEL_INPUT_TO_FOLDER, inputName) ? MODEL_INPUT_TO_FOLDER[inputName] : undefined;
}

function modelInput(classType: string, input: string, def: unknown, values: Record<string, unknown>) {
  const { spec, dynamicPath } = resolveWorkflowInputSpec(def, input, key => Object.hasOwn(values, key) ? values[key] : undefined);
  // A dotted child counts only if the current selector actually declares it.
  const name = dynamicPath && spec !== undefined ? input.slice(input.lastIndexOf('.') + 1) : input;
  const folders = getModelFoldersForInput(classType, name);
  if (!folders) return;
  let options: unknown;
  if (Array.isArray(spec)) {
    if (Array.isArray(spec[0])) options = spec[0];
    else if (spec[0] === "COMBO") options = spec[1]?.options;
  }
  // A declared empty enum is definitive. Mixed choices may still contain
  // string names; never replace the node's contract with a folder list.
  return { folders, choices: Array.isArray(options) ? options : undefined };
}

export interface ModelEvidence {
  modelsByFolder?: Record<string, string[]>;
  requireModelEvidence?: boolean;
}

type PlanGraph = Readonly<Record<string, { class_type: string; inputs: Record<string, unknown> }>>;

function selectedImageDefinition(name: string, def: unknown, selected: ReadonlySet<string>) {
  if (!record(def) || !record(def.input) || !record(def.input.required)) return def;
  const { custom, cloud } = nodeTrustMetadata(def, name);
  if (custom || cloud) return def;
  const spec = def.input.required.image;
  if (!Array.isArray(spec)) return def;
  const options = record(spec[1]) ? spec[1] : {};
  if (options.remote || (options.image_folder !== undefined && options.image_folder !== "input")) return def;
  const choices = spec[0] === "COMBO" ? options.options : spec[0];
  if (!Array.isArray(choices) || !choices.every(choice => typeof choice === "string")) return def;
  const files = [...new Set(choices.filter(choice => selected.has(choice)))].sort();
  const image = spec[0] === "COMBO" ? ["COMBO", { ...options, options: files }, ...spec.slice(2)] : [files, ...spec.slice(1)];
  return { ...def, input: { ...def.input, required: { ...def.input.required, image } } };
}

function catalogStamp(classes: readonly string[], catalog: Record<string, unknown>, imageReferences?: Map<string, Set<string>>) {
  const hash = createHash("sha256");
  for (const name of classes) {
    const def = Object.hasOwn(catalog, name) ? catalog[name] : null;
    const selected = imageReferences?.get(name);
    hash.update(JSON.stringify([name, selected ? selectedImageDefinition(name, def, selected) : def])).update("\n");
  }
  return hash.digest("hex");
}

export function planCatalogStamp(graphs: ReadonlyArray<PlanGraph | undefined>, catalog: Record<string, unknown>,
  pendingImageNodes?: ReadonlySet<string>,
) {
  // Only a prepared local upload supplies its own evidence before ComfyUI
  // assigns a filename. Direct references still depend on exact membership.
  const classes = new Set<string>();
  const references = new Map<string, Set<string>>();
  for (const graph of graphs) {
    for (const [id, { class_type: name, inputs }] of Object.entries(graph ?? {})) {
      classes.add(name);
      if (name !== "LoadImage" && name !== "LoadImageMask") continue;
      let files = references.get(name);
      if (!files) {
        files = new Set();
        references.set(name, files);
      }
      if (typeof inputs.image === "string" && !pendingImageNodes?.has(id)) files.add(inputs.image);
    }
  }
  return catalogStamp([...classes].sort(), catalog, references);
}

export function matchesPlanCatalogStamp(graph: PlanGraph, catalog: Record<string, unknown>, expected: string) {
  if (planCatalogStamp([graph], catalog) === expected) return true;
  // Older staged batches recorded full declarations. Retain that stronger
  // check for those plans rather than silently changing their saved evidence.
  const classes = [...new Set(Object.values(graph).map(node => node.class_type))].sort();
  return catalogStamp(classes, catalog) === expected;
}

/** Determine only the model folders needed to validate a specific API graph against objectInfo. */
export function neededModelFoldersForGraph(
  apiPrompt: Record<string, any>,
  objectInfo?: Record<string, any>,
): string[] {
  const folders = new Set<string>();
  for (const node of Object.values(apiPrompt || {})) {
    if (!node || typeof node !== "object") continue;
    const classType = String((node as any).class_type || "");
    if (!classType) continue;
    const def = objectInfo && Object.hasOwn(objectInfo, classType) ? objectInfo[classType] : undefined;
    const inputs = (node as any).inputs || {};
    for (const [inputName, value] of Object.entries(inputs)) {
      if (typeof value !== "string" || !value.trim()) continue;
      const model = modelInput(classType, inputName, def, inputs);
      // Do not query generic folders if this node explicitly declares zero choices.
      if (model && model.choices === undefined) {
        for (const f of model.folders) folders.add(f);
      }
    }
  }
  return Array.from(folders);
}

export async function readModelFolders(client: ComfyClient, folders: readonly string[], signal?: AbortSignal) {
  const models: Record<string, string[]> = {};
  let next = 0;
  const read = async () => {
    while (next < folders.length) {
      signal?.throwIfAborted();
      const folder = folders[next++];
      try { models[folder] = await client.getModels(folder, signal); }
      catch { signal?.throwIfAborted(); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, folders.length) }, read));
  return models;
}

type ModelProblem = { issue: WorkflowValidationIssue; missing?: WorkflowValidationResult["missingModels"][number] };

export function workflowModelProblem(
  node: { id: string; classType: string; inputs: Record<string, unknown>; definition: unknown },
  inputName: string, value: unknown, evidence: ModelEvidence,
): ModelProblem | undefined {
  if (typeof value !== "string" || !value.trim()) return;
  const { id: nodeId, classType: nodeType, inputs, definition } = node;
  const model = modelInput(nodeType, inputName, definition, inputs);
  if (!model) return;
  const { folders, choices } = model;
  const issue = (code: string, message: string): ModelProblem => ({
    issue: { severity: "error", code, nodeId, nodeType, inputName, message },
  });
  if (choices !== undefined) {
    const { state } = resolveInstalledModelName(value, choices);
    if (state === "exact") return;
    if (state === "ambiguous")
      return issue("AMBIGUOUS_MODEL_NAME", "More than one installed model spelling matches this input. Select one exact choice from the node's live model list.");
    if (state === "separator_alias")
      return issue("MODEL_NAME_REQUIRES_ADVERTISED_SPELLING", "Select the exact model name advertised by this input. The workflow's spelling does not match the live choice.");
  } else {
    const lists = folders.map(folder => evidence.modelsByFolder?.[folder]).filter(Array.isArray);
    const name = value.replaceAll("\\", "/");
    if (safeComfyName(value) && lists.some(list => list.some(item =>
      safeComfyName(item) && item.replaceAll("\\", "/") === name))) return;
    if (evidence.requireModelEvidence && lists.length < folders.length)
      return issue("MODEL_INVENTORY_UNAVAILABLE", `无法从当前设备完整核对节点 ${nodeId}.${inputName} 的模型清单。`);
    if (!lists.length) return;
  }
  return {
    ...issue("MISSING_MODEL", `Model "${value}" for ${nodeType}.${inputName} not found in ComfyUI (${folders.join("/")}).`),
    missing: { nodeId, inputName, value, modelType: folders[0] },
  };
}
