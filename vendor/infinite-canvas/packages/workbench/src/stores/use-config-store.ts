import { StorageError } from "@infinite-canvas/shared/storage-data";
import { getReferenceMediaUnavailableReason, type ReferenceMediaUsage } from "@infinite-canvas/shared/model-http";
import { useMemo } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { nanoid } from "nanoid";

import { createSettingsWriter } from "@workbench/utils/settings-writer";
import { channels } from "@workbench/services/channels/runtime";
import { defaultCallScriptId } from "@workbench/lib/model-utils";
import { defaultGenerationOptions, normalizeGenerationOptions, type GenerationOptions } from "@workbench/lib/generation-options";
import { listCallScripts } from "./use-call-script-store";
import type { ModelChannel, ModelGroup, ChannelModel } from "@infinite-canvas/shared/channels";
import type { CallScript, ModelCapability } from "@infinite-canvas/shared/models";
import type { AgentModelSettings, ModelCall, ReasoningEffort } from "@infinite-canvas/shared/model-execution";

export type AiConfig = {
    agentSettings?: AgentModelSettings;
    channelMode: "remote" | "local";
    channels: ModelChannel[];
    model: string;
    imageModel: string;
    videoModel: string;
    textModel: string;
    audioModel: string;
    audioVoice: string;
    audioFormat: string;
    audioSpeed: string;
    audioInstructions: string;
    videoSize: string;
    videoSeconds: string;
    vquality: string;
    videoGenerateAudio: string;
    videoWatermark: string;
    videoMode: string;
    systemPrompt: string;
    reasoningEffort: ReasoningEffort;
    models: string[];
    quality: string;
    size: string;
    background: string;
    count: string;
    canvasImageCount: string;
    autoFocusOnSelect: boolean;
    generateImageThumbnails: boolean;
    generationOptions: GenerationOptions;
};

export const CONFIG_STORE_KEY = "infinite-canvas-v1:ai_config_store";
const GROUP_MODEL_SEPARATOR = "::";

export const defaultConfig: AiConfig = {
    channelMode: "local",
    channels: [],
    model: "",
    imageModel: "",
    videoModel: "",
    textModel: "",
    audioModel: "",
    audioVoice: "alloy",
    audioFormat: "mp3",
    audioSpeed: "1",
    audioInstructions: "",
    videoSize: "1280x720",
    videoSeconds: "6",
    vquality: "720",
    videoGenerateAudio: "true",
    videoWatermark: "false",
    videoMode: "frames",
    systemPrompt: "",
    reasoningEffort: "auto",
    models: [],
    quality: "auto",
    size: "1:1",
    background: "",
    count: "1",
    canvasImageCount: "3",
    autoFocusOnSelect: false,
    generateImageThumbnails: false,
    generationOptions: defaultGenerationOptions,
};

const PERSISTED_STRING_PREFERENCE_KEYS = [
    "model",
    "imageModel",
    "videoModel",
    "textModel",
    "audioModel",
    "audioVoice",
    "audioFormat",
    "audioSpeed",
    "audioInstructions",
    "videoSize",
    "videoSeconds",
    "vquality",
    "videoGenerateAudio",
    "videoWatermark",
    "videoMode",
    "systemPrompt",
    "quality",
    "size",
    "background",
    "count",
    "canvasImageCount",
] as const;

const PERSISTED_BOOLEAN_PREFERENCE_KEYS = [
    "autoFocusOnSelect",
    "generateImageThumbnails",
] as const;

const REASONING_EFFORT_VALUES = new Set<ReasoningEffort>(["auto", "low", "medium", "high", "xhigh"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 2623-2: 持久化读写双端仅允许非敏感偏好字段进入存储与状态，剥离渠道/密钥/模型列表/代理等敏感或冗余键。
 */
export function pickPersistedConfigPreferences(raw: unknown): Partial<AiConfig> {
    if (!isPlainRecord(raw)) return {};
    const picked: Partial<AiConfig> = {};
    for (const key of PERSISTED_STRING_PREFERENCE_KEYS) {
        const value = raw[key];
        if (typeof value === "string") picked[key] = value;
    }
    for (const key of PERSISTED_BOOLEAN_PREFERENCE_KEYS) {
        const value = raw[key];
        if (typeof value === "boolean") picked[key] = value;
    }
    if (typeof raw.reasoningEffort === "string" && REASONING_EFFORT_VALUES.has(raw.reasoningEffort as ReasoningEffort)) {
        picked.reasoningEffort = raw.reasoningEffort as ReasoningEffort;
    }
    if (isPlainRecord(raw.generationOptions)) {
        picked.generationOptions = normalizeGenerationOptions(raw.generationOptions as unknown as GenerationOptions);
    }
    if (isPlainRecord(raw.agentSettings)) {
        const nextAgentSettings: AgentModelSettings = {};
        if (typeof raw.agentSettings.contextWindow === "number" && Number.isFinite(raw.agentSettings.contextWindow)) {
            nextAgentSettings.contextWindow = raw.agentSettings.contextWindow;
        }
        if (
            typeof raw.agentSettings.reasoningEffort === "string" &&
            REASONING_EFFORT_VALUES.has(raw.agentSettings.reasoningEffort as ReasoningEffort)
        ) {
            nextAgentSettings.reasoningEffort = raw.agentSettings.reasoningEffort as ReasoningEffort;
        }
        if (typeof raw.agentSettings.autoCompact === "boolean") {
            nextAgentSettings.autoCompact = raw.agentSettings.autoCompact;
        }
        if (Object.keys(nextAgentSettings).length > 0) {
            picked.agentSettings = nextAgentSettings;
        }
    }
    return picked;
}

export function resolveModelScriptId(config: AiConfig, value: string | undefined, capability: ModelCapability = "video"): string | undefined {
    if (!value) return undefined;
    const foundModel = findGroupModel(config, value)?.model;
    if (foundModel) {
        return foundModel.scriptId || defaultCallScriptId(foundModel.name, foundModel.capability);
    }
    return defaultCallScriptId(modelOptionName(value), capability);
}

export function getVideoReferenceUnavailableReason(
    config: AiConfig,
    modelValue: string | undefined,
    usage: Omit<ReferenceMediaUsage, "scriptId" | "model"> = {},
): string | null {
    if (!modelValue) return null;
    const foundModel = findGroupModel(config, modelValue)?.model;
    const modelName = foundModel?.name ?? modelOptionName(modelValue);
    const scriptId = foundModel?.scriptId || defaultCallScriptId(modelName, foundModel?.capability ?? "video");
    return getReferenceMediaUnavailableReason({ ...usage, scriptId, model: modelName });
}

type ConfigStore = {
    config: AiConfig;
    isConfigOpen: boolean;
    configSelection: { tab: string; channelId?: string; groupId?: string };
    configModel: string | null;
    autoFetchGroupId: string | null;
    shouldPromptContinue: boolean;
    updateConfig: <K extends Exclude<keyof AiConfig, "channels">>(key: K, value: AiConfig[K]) => void;
    isAiConfigReady: (config: AiConfig, model: string) => boolean;
    openConfigDialog: (shouldPromptContinue?: boolean, tab?: string, model?: string) => void;
    setConfigDialogOpen: (isOpen: boolean) => void;
    clearPromptContinue: () => void;
};

export function boolConfig(value: string, fallback: boolean) {
    return value ? value === "true" : fallback;
}

export function findModelGroup(channels: ModelChannel[], groupId: string) {
    for (const channel of channels) {
        const group = channel.groups.find((item) => item.id === groupId);
        if (group) return { channel, group };
    }
}

export function findGroupModel(config: AiConfig, value: string) {
    const decoded = decodeGroupModel(value);
    if (decoded) {
        const target = findModelGroup(config.channels, decoded.groupId);
        return target && { ...target, model: target.group.models.find((item) => item.name === decoded.model) };
    }
    const matches = config.channels.flatMap((channel) => channel.groups.flatMap((group) => group.models.filter((model) => model.name === value).map((model) => ({ channel, group, model }))));
    return matches.length === 1 ? matches[0] : undefined;
}

export function modelCapabilityOf(config: AiConfig, value: string): ModelCapability | undefined {
    return findGroupModel(config, value)?.model?.capability;
}

export function resolveModelForCapability(config: AiConfig, currentModel: string | undefined, capability: ModelCapability) {
    const defaultModel = capability === "image" ? config.imageModel : capability === "video" ? config.videoModel : capability === "audio" ? config.audioModel : config.textModel;
    for (const model of [currentModel, defaultModel]) {
        if (!model) continue;
        const configuredCapability = modelCapabilityOf(config, model);
        // Keep unavailable selections visible so the readiness check blocks the
        // request. Only a known capability switch may choose another model.
        if (!configuredCapability || configuredCapability === capability) return model;
    }
    return "";
}

export function selectableModelsByCapability(config: AiConfig, capability?: ModelCapability) {
    if (!capability) return config.models;
    return config.channels.flatMap((channel) => channel.groups.flatMap((group) => group.models.filter((model) => model.capability === capability).map((model) => encodeGroupModel(group.id, model.name))));
}

export function getModelConfigIssue(config: AiConfig, value: string, scripts: CallScript[] = listCallScripts(), requestedScriptId?: string) {
    const decoded = decodeGroupModel(value);
    const name = modelOptionName(value);
    const { channel, group, model } = findGroupModel(config, value) || {};
    const scriptId = requestedScriptId ?? (model && (model.scriptId ?? defaultCallScriptId(model.name, model.capability)));
    const script = scripts.find((item) => item.id === scriptId);
    let reason: string;
    if (!value) reason = "modelRequired";
    else if (decoded && !group) reason = "groupUnavailable";
    else if (!channel || !group || !model) reason = "modelUnavailable";
    else if (!channel.baseUrl) reason = "baseUrlRequired";
    else if (!group.apiKey && !group.hasApiKey) reason = "apiKeyRequired";
    else if (!scriptId) reason = "scriptRequired";
    else if (!script) reason = "scriptUnavailable";
    else if (script.capability !== model.capability) reason = "scriptCapabilityMismatch";
    else if (!script.source) reason = "scriptEmpty";
    else return null;
    return { message: ({ "modelRequired": "尚未选择模型，请先选择模型后重新发送。", "groupUnavailable": `模型「${name}」当前所属分组不可用，请重新选择可用模型。`, "modelUnavailable": `当前无法使用模型「${name}」，请重新选择可用模型。`, "baseUrlRequired": `模型「${name}」服务地址未就绪，请检查账号登录与线路状态。`, "apiKeyRequired": `模型「${name}」授权未就绪，请检查账号登录状态后重试。`, "scriptRequired": `模型「${name}」缺少调用方式配置，请联系管理员或重新同步模型列表。`, "scriptUnavailable": `模型「${name}」所选调用方式不可用，请重新选择可用模型。`, "scriptCapabilityMismatch": `模型「${name}」调用方式与用途不匹配，请重新选择可用模型。`, "scriptEmpty": `模型「${name}」调用脚本内容为空，请重新选择可用模型。` } as Record<string, string>)[reason], channelId: channel?.id, groupId: group?.id };
}

export const useConfigStore = create<ConfigStore>()(persist(
    (set) => ({
        config: defaultConfig,
        isConfigOpen: false,
        configSelection: { tab: "builtin:preferences" },
        configModel: null,
        autoFetchGroupId: null,
        shouldPromptContinue: false,
        updateConfig: (key, value) => set((state) => ({ config: { ...state.config, [key]: value } })),
        isAiConfigReady: (config, model) => !getModelConfigIssue(config, model),
        openConfigDialog: (shouldPromptContinue = false, tab = "builtin:preferences", configModel: string | null = null) => set({ isConfigOpen: true, shouldPromptContinue, configSelection: { tab }, configModel }),
        setConfigDialogOpen: (isConfigOpen) => set({ isConfigOpen, configModel: null }),
        clearPromptContinue: () => set({ shouldPromptContinue: false }),
    }),
    {
        name: CONFIG_STORE_KEY,
        storage: createJSONStorage(() => { if (typeof localStorage === "undefined") throw new Error("NO_LOCAL_STORAGE"); return localStorage; }),
        version: 3,
        partialize: (state) => ({ config: pickPersistedConfigPreferences(state.config) }),
        merge: (persisted, current) => ({
            ...current,
            config: {
                ...defaultConfig,
                ...pickPersistedConfigPreferences((persisted as { config?: unknown } | undefined)?.config),
                channelMode: defaultConfig.channelMode,
                channels: [],
                models: [],
            },
        }),
    },
));

export function useEffectiveConfig() {
    const config = useConfigStore((state) => state.config);
    return useMemo(() => ({ ...config, channelMode: "local" as const }), [config]);
}

/**
 * 按模型名称去重，未选择调用方式的模型按名称和用途预选脚本。
 */
export function normalizeChannelModels(models: ChannelModel[]): ChannelModel[] {
    const seen = new Set<string>();
    return models.filter((model) => {
        if (seen.has(model.name)) return false;
        seen.add(model.name);
        return true;
    }).map((model) => ({ ...model, scriptId: model.scriptId ?? defaultCallScriptId(model.name, model.capability) }));
}

export function createModelGroup({ id = nanoid(), name = "新分组", apiKey = "", hasApiKey = false, models = [] }: Partial<ModelGroup> = {}): ModelGroup {
    return { id, name, apiKey, hasApiKey, models: normalizeChannelModels(models) };
}

export function createModelChannel({ id = nanoid(), name = "新渠道", baseUrl = "", groups = [] }: Partial<ModelChannel> = {}): ModelChannel {
    return { id, name, baseUrl, groups: groups.map(createModelGroup) };
}

export function encodeGroupModel(groupId: string, model: string) {
    return `${groupId}${GROUP_MODEL_SEPARATOR}${model}`;
}

export function decodeGroupModel(value: string) {
    const index = value.indexOf(GROUP_MODEL_SEPARATOR);
    if (index < 0) return null;
    return { groupId: value.slice(0, index), model: value.slice(index + GROUP_MODEL_SEPARATOR.length) };
}

export function modelOptionName(value: string) {
    return decodeGroupModel(value)?.model || value;
}

export function modelOptionLabel(config: AiConfig, value: string) {
    const decoded = decodeGroupModel(value);
    if (!decoded) return value;
    const target = findModelGroup(config.channels, decoded.groupId);
    return target ? `${decoded.model}（${target.channel.name} / ${target.group.name}）` : decoded.model;
}

export function modelOptionsFromChannels(channels: ModelChannel[]) {
    return channels.flatMap((channel) => channel.groups.flatMap((group) => group.models.map((model) => encodeGroupModel(group.id, model.name))));
}

export function normalizeModelOptionValue(value: string | undefined, channels: ModelChannel[]) {
    if (!value) return "";
    if (decodeGroupModel(value)) return value;
    const matches = channels.flatMap((channel) => channel.groups.filter((group) => group.models.some((model) => model.name === value)));
    return matches.length === 1 ? encodeGroupModel(matches[0].id, value) : value;
}

export function resolveModelRequestConfig(config: AiConfig, value: string, requestedScriptId?: string): ModelCall {
    const issue = getModelConfigIssue(config, value, undefined, requestedScriptId);
    if (issue) throw new Error(issue.message);
    const { channel, group, model } = findGroupModel(config, value)!;
    const scriptId = requestedScriptId ?? model!.scriptId ?? defaultCallScriptId(model!.name, model!.capability);
    const callScript = listCallScripts().find((item) => item.id === scriptId)!;
    return {
        groupId: group.id,
        model: model!.name,
        baseUrl: channel.baseUrl,
        apiKey: group.apiKey,
        systemPrompt: config.systemPrompt,
        reasoningEffort: config.reasoningEffort,
        scriptId,
        script: callScript.source,
        agentSettings: model!.agentSettings,
    };
}

export const channelWrites = createSettingsWriter(async (value: ModelChannel[]) => {
    try {
        const saved = await channels.save(value);
        if (useConfigStore.getState().config.channels === value) {
            useConfigStore.setState((state) => ({ config: withChannels(state.config, saved) }));
        }
    } catch (error) {
        throw error instanceof StorageError ? error : new StorageError("STORAGE_UNAVAILABLE");
    }
});

export async function loadChannelConfig() {
    const saved = await channels.load();
    const initial = saved === null ? await channels.save(defaultConfig.channels) : saved;
    useConfigStore.setState((state) => ({ config: withChannels(state.config, initial.map(createModelChannel)) }));
}

export function updateChannels(value: ModelChannel[]) {
    value = value.map(createModelChannel);
    useConfigStore.setState((state) => ({ config: withChannels(state.config, value) }));
    return channelWrites.save(value);
}

function withChannels(config: AiConfig, channels: ModelChannel[]): AiConfig {
    const next: AiConfig = {
        ...config,
        channels,
        models: modelOptionsFromChannels(channels),
    };
    return {
        ...next,
        generationOptions: normalizeGenerationOptions(config.generationOptions),
        imageModel: pickDefaultModel(next, "image", config.imageModel),
        videoModel: pickDefaultModel(next, "video", config.videoModel),
        textModel: pickDefaultModel(next, "text", config.textModel),
        audioModel: pickDefaultModel(next, "audio", config.audioModel),
    };
}

function pickDefaultModel(config: AiConfig, capability: ModelCapability, current: string) {
    const options = selectableModelsByCapability(config, capability);
    const normalized = normalizeModelOptionValue(current, config.channels);
    return current ? normalized : options[0] || "";
}

