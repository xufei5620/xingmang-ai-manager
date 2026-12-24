import { PROMPTS_ENABLED } from "@infinite-canvas/workbench/services/api/prompts";
import { FileText, Images, Maximize2, MessageSquare } from "lucide-react";

const allNavigationTools = [
    {
        slug: "canvas",
        label: "画布",
        icon: Maximize2,
    },
    {
        slug: "create",
        label: "创作",
        icon: MessageSquare,
    },
    {
        slug: "assets",
        label: "资产",
        icon: Images,
    },
    {
        slug: "prompts",
        label: "素材",
        icon: FileText,
    },
] as const;

export const navigationTools = allNavigationTools.filter((item) => PROMPTS_ENABLED || item.slug !== "prompts");
