import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// Security floors for dependencies with a known advisory. Checked against
// package-lock.json (exactly what `npm ci` installs on the Mac mini), and
// against EVERY resolved copy, including nested ones, so a transitive
// dependency cannot quietly pull a vulnerable version back in.
// Plan: docs/plans/done/deps-audit-nov2026.md

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

interface LockfilePackage {
  readonly version?: string;
}

const lockPackages = (
  JSON.parse(readFileSync(path.join(repoRoot, "package-lock.json"), "utf8")) as {
    packages: Record<string, LockfilePackage>;
  }
).packages;

function resolvedVersions(name: string): string[] {
  const suffix = `node_modules/${name}`;
  return Object.entries(lockPackages)
    .filter(([key]) => key === suffix || key.endsWith(`/${suffix}`))
    .map(([, pkg]) => pkg.version)
    .filter((v): v is string => v !== undefined);
}

function compareVersions(a: string, b: string): number {
  const parse = (v: string) =>
    v.split("-")[0]!.split(".").map((n) => Number.parseInt(n, 10));
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

const FLOORS: readonly { pkg: string; min: string; advisory: string }[] = [
  { pkg: "@azure/msal-node", min: "7.1.0", advisory: "GHSA-xcx6-jx8p-x3h5" },
  { pkg: "zod", min: "4.6.6", advisory: "GHSA-mrhx-c7xc-m3w5" },
  { pkg: "body-parser", min: "2.4.0", advisory: "GHSA-27r3-jxmh-p828" },
  { pkg: "fast-uri", min: "3.1.9", advisory: "GHSA-w74x-v6f9-j3xg" },
];

describe("dependency security floors (package-lock.json)", () => {
  it("compareVersions orders by major, minor, patch numerically", () => {
    expect(compareVersions("7.1.0", "7.1.0")).toBe(0);
    expect(compareVersions("7.10.0", "7.9.9")).toBeGreaterThan(0);
    expect(compareVersions("5.6.0", "7.1.0")).toBeLessThan(0);
    expect(compareVersions("2.4.0", "2.3.9")).toBeGreaterThan(0);
    expect(compareVersions("4.6.6-beta.1", "4.6.6")).toBe(0);
  });

  for (const { pkg, min, advisory } of FLOORS) {
    it(`${pkg} resolves >= ${min} everywhere in the lockfile (${advisory})`, () => {
      const versions = resolvedVersions(pkg);
      expect(versions.length).toBeGreaterThan(0);
      const below = versions.filter((v) => compareVersions(v, min) < 0);
      expect(below).toEqual([]);
    });
  }
});
