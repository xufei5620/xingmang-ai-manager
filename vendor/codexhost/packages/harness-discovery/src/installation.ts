export function installationVersion(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^v?\d+(?:\.\d+){1,3}(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(value.trim())
  )
    throw new Error("Harness returned an invalid version");
  return value.trim().replace(/^v/, "");
}

export function versionFromOutput(output: string): string {
  return installationVersion(output.match(/\b\d+(?:\.\d+){1,3}(?:-[\w.-]+)?(?:\+[\w.-]+)?\b/)?.[0]);
}

/** Preserve release/prerelease ordering; build metadata does not select an update. */
export function newerInstallationVersion(current: string, latest: string): boolean {
  const a = installationVersion(current).replace(/\+.*/, "");
  const b = installationVersion(latest).replace(/\+.*/, "");
  const coreA = a.replace(/-.*/, "").split(".").map(BigInt);
  const coreB = b.replace(/-.*/, "").split(".").map(BigInt);
  for (let i = 0; i < Math.max(coreA.length, coreB.length); i++) {
    if ((coreA[i] ?? 0n) !== (coreB[i] ?? 0n)) return (coreB[i] ?? 0n) > (coreA[i] ?? 0n);
  }
  const preA = a.includes("-") ? a.slice(a.indexOf("-") + 1).split(".") : [];
  const preB = b.includes("-") ? b.slice(b.indexOf("-") + 1).split(".") : [];
  if (!preA.length || !preB.length) return !!preA.length && !preB.length;
  for (let i = 0; i < Math.max(preA.length, preB.length); i++) {
    const x = preA[i];
    const y = preB[i];
    if (x === y) continue;
    if (x === undefined || y === undefined) return x === undefined;
    const numericX = /^\d+$/.test(x);
    const numericY = /^\d+$/.test(y);
    if (numericX && numericY) {
      if (BigInt(x) === BigInt(y)) continue;
      return BigInt(y) > BigInt(x);
    }
    if (numericX !== numericY) return numericX;
    return y > x;
  }
  return false;
}
