import { create } from "zustand";

export type PromptSource = { id: string; name: string; enabled: boolean; builtIn?: boolean };
export type PromptSourceSchedule = { enabled: boolean; intervalHours: number };
type PromptSourceStore = { sources: PromptSource[]; schedule: PromptSourceSchedule };

export const usePromptSourceStore = create<PromptSourceStore>(() => ({
    sources: [],
    schedule: { enabled: false, intervalHours: 24 },
}));
