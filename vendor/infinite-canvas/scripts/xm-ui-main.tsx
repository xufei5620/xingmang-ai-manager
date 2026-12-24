// XINGMANG-HOOK: 2623-1 Xingmang standalone canvas entry (no local Express HTTP adapters)
import "../packages/workbench/src/styles/globals.css";
import { startXingmang } from "../packages/workbench/src/startup/xingmang";

void (async () => {
    await startXingmang();
    await import("../apps/cli/ui/src/bootstrap");
})();
