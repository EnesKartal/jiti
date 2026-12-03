import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "pathe";
import { afterAll, describe, expect, it } from "vitest";
import { createJiti } from "../lib/jiti.mjs";

describe("tsconfigPaths", () => {
  const tempDirs: string[] = [];

  function createTempProject(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), "jiti-tsconfig-paths-"));
    tempDirs.push(dir);
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = join(dir, relPath);
      mkdirSync(join(fullPath, ".."), { recursive: true });
      writeFileSync(fullPath, content, "utf8");
    }
    return dir;
  }

  afterAll(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves paths from referenced tsconfig in solution-style tsconfig.json", async () => {
    const dir = createTempProject({
      "tsconfig.json": JSON.stringify({
        files: [],
        references: [{ path: "./tsconfig.node.json" }],
      }),
      "tsconfig.node.json": JSON.stringify({
        compilerOptions: {
          paths: {
            "@/*": ["./src/*"],
          },
        },
        include: ["test.ts", "src"],
      }),
      "src/helper.ts": 'export const value = "from-referenced-tsconfig";\n',
      "test.ts": 'import { value } from "@/helper";\nexport { value };\n',
    });

    const jiti = createJiti(join(dir, "test.ts"), {
      tsconfigPaths: true,
      moduleCache: false,
    });
    const mod = await jiti.import<{ value: string }>(join(dir, "test.ts"));
    expect(mod.value).toBe("from-referenced-tsconfig");
  });

  it("resolves paths when createJiti is initialized with a directory path", async () => {
    const dir = createTempProject({
      "tsconfig.json": JSON.stringify({
        files: [],
        references: [{ path: "./tsconfig.node.json" }],
      }),
      "tsconfig.node.json": JSON.stringify({
        compilerOptions: {
          paths: {
            "@/*": ["./src/*"],
          },
        },
        include: ["test.ts", "src"],
      }),
      "src/helper.ts": 'export const value = "from-dir-root";\n',
      "test.ts": 'import { value } from "@/helper";\nexport { value };\n',
    });

    const jiti = createJiti(dir, {
      tsconfigPaths: true,
      moduleCache: false,
    });
    const mod = await jiti.import<{ value: string }>(join(dir, "test.ts"));
    expect(mod.value).toBe("from-dir-root");
  });

  it("resolves distinct paths per referenced project based on importing file", async () => {
    const dir = createTempProject({
      "tsconfig.json": JSON.stringify({
        files: [],
        references: [
          { path: "./tsconfig.app.json" },
          { path: "./tsconfig.node.json" },
        ],
      }),
      "tsconfig.app.json": JSON.stringify({
        compilerOptions: {
          paths: {
            "@/*": ["./src/app/*"],
          },
        },
        include: ["src/app"],
      }),
      "tsconfig.node.json": JSON.stringify({
        compilerOptions: {
          paths: {
            "@/*": ["./src/node/*"],
          },
        },
        include: ["src/node"],
      }),
      "src/app/util.ts": 'export const target = "app";\n',
      "src/app/entry.ts": 'export { target } from "@/util";\n',
      "src/node/util.ts": 'export const target = "node";\n',
      "src/node/entry.ts": 'export { target } from "@/util";\n',
    });

    const jiti = createJiti(dir, {
      tsconfigPaths: true,
      moduleCache: false,
    });
    const appMod = await jiti.import<{ target: string }>(
      join(dir, "src/app/entry.ts"),
    );
    const nodeMod = await jiti.import<{ target: string }>(
      join(dir, "src/node/entry.ts"),
    );
    expect(appMod.target).toBe("app");
    expect(nodeMod.target).toBe("node");
  });

  it("resolves directory-style project references", async () => {
    const dir = createTempProject({
      "tsconfig.json": JSON.stringify({
        files: [],
        references: [{ path: "./packages/sub" }],
      }),
      "packages/sub/tsconfig.json": JSON.stringify({
        compilerOptions: {
          paths: {
            "@sub/*": ["./src/*"],
          },
        },
        include: ["src"],
      }),
      "packages/sub/src/dep.ts": 'export const ok = "sub-package";\n',
      "entry.ts": 'export { ok } from "@sub/dep";\n',
    });

    const jiti = createJiti(dir, {
      tsconfigPaths: true,
      moduleCache: false,
    });
    const mod = await jiti.import<{ ok: string }>(join(dir, "entry.ts"));
    expect(mod.ok).toBe("sub-package");
  });
});
