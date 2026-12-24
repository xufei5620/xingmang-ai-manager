export type RawPrompt = {
    id: string;
    title: string;
    prompt: string;
    description?: string;
    tags: string[];
    coverUrl?: string;
    referenceImageUrls: string[];
    createdAt?: string;
    updatedAt?: string;
    preview?: string;
};

export type Prompt = RawPrompt & {
    sourceId: string;
    category: string;
};

export const PROMPTS_ENABLED = false;
export const PROMPTS_UNAVAILABLE_MESSAGE = "提示词库在当前版本暂不可用，请直接输入提示词或使用「我的资产」。";

export const ALL_PROMPTS_OPTION = "all";

export type PromptListResponse = {
    items: Prompt[];
    tags: string[];
    categories: string[];
    total: number;
};

export type PromptSourceStatus = {
    sourceId: string;
    count: number;
    lastSuccessAt: string;
    lastError: string;
};

export type PromptSourceRefreshResult = PromptSourceStatus & {
    sourceName: string;
    success: boolean;
};

export type PromptSourceRefreshSummary = {
    results: PromptSourceRefreshResult[];
    total: number;
    successCount: number;
    failureCount: number;
};

export async function fetchPrompts(_query: { keyword?: string; tag?: string[]; category?: string; page?: number; pageSize?: number } = {}): Promise<PromptListResponse> {
    return { items: [], tags: [], categories: [], total: 0 };
}

export async function fetchSourcePrompts(_sourceId: string): Promise<Prompt[]> {
    return [];
}

export async function refreshSource(sourceId: string): Promise<PromptSourceRefreshResult> {
    return { sourceId, sourceName: "", count: 0, lastSuccessAt: "", lastError: "", success: false };
}

export async function refreshAllSources(): Promise<PromptSourceRefreshSummary> {
    return { results: [], total: 0, successCount: 0, failureCount: 0 };
}

export async function refreshDueSources(_maxAgeMs: number): Promise<PromptSourceRefreshSummary> {
    return { results: [], total: 0, successCount: 0, failureCount: 0 };
}

export async function fetchPromptSourceStatuses(): Promise<Record<string, PromptSourceStatus>> {
    return {};
}

export function formatPromptDate(value: string) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "" : new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}
