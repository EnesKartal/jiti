import type {
  Jiti,
  TransformOptions,
  JitiOptions,
  Context,
  EvalModuleOptions,
  JitiResolveOptions,
} from "./types";
import { existsSync } from "node:fs";
import { platform } from "node:os";
import { fileURLToPath, pathToFileURL } from "mlly";
import { join, dirname, resolve } from "pathe";
import escapeStringRegexp from "escape-string-regexp";
import { normalizeAliases } from "pathe/utils";
import pkg from "../package.json";
import { debug, isDir } from "./utils";
import { resolveJitiOptions } from "./options";
import { jitiResolve } from "./resolve";
import { evalModule } from "./eval";
import { transform } from "./transform";
import { jitiRequire } from "./require";
import { prepareCacheDir } from "./cache";

const isWindows = platform() === "win32";

export default function createJiti(
  filename: string,
  userOptions: JitiOptions = {},
  parentContext: Pick<
    Context,
    | "parentModule"
    | "parentCache"
    | "nativeImport"
    | "onError"
    | "createRequire"
  >,
  isNested = false,
): Jiti {
  // Resolve options
  const opts = isNested ? userOptions : resolveJitiOptions(userOptions);

  // Normalize filename (if url)
  if (typeof filename === "string" && filename.startsWith("file://")) {
    filename = fileURLToPath(filename);
  }

  // Normalize aliases (and disable if non given)
  const alias =
    opts.alias && Object.keys(opts.alias).length > 0
      ? normalizeAliases(opts.alias || {})
      : undefined;

  // If filename is dir, createRequire goes with parent directory, so we need fakepath
  if (!filename) {
    filename = process.cwd();
  }
  if (!isNested && isDir(filename)) {
    filename = join(filename, "_index.js");
  }

  // Initialize tsconfig paths matcher (lazy-loaded to avoid cost when disabled)
  let resolveTsConfigPaths:
    | ((specifier: string, parentFile?: string) => string[])
    | undefined;
  if (opts.tsconfigPaths) {
    const getTsconfigModule =
      require("get-tsconfig") as typeof import("get-tsconfig");
    const searchPath =
      typeof opts.tsconfigPaths === "string"
        ? opts.tsconfigPaths
        : dirname(filename);
    const tsconfig = getTsconfigModule.getTsconfig(searchPath);
    if (tsconfig) {
      resolveTsConfigPaths = createTsConfigPathsResolver(
        tsconfig,
        getTsconfigModule,
      );
    }
  }

  const nativeModules = ["typescript", "jiti", ...(opts.nativeModules || [])];
  const isNativeRe = new RegExp(
    `node_modules/(${nativeModules
      .map((m) => escapeStringRegexp(m))
      .join("|")})/`,
  );

  const transformModules = [...(opts.transformModules || [])];
  const isTransformRe = new RegExp(
    `node_modules/(${transformModules
      .map((m) => escapeStringRegexp(m))
      .join("|")})/`,
  );

  const url = pathToFileURL(filename);

  const additionalExts = [...(opts.extensions as string[])].filter(
    (ext) => ext !== ".js",
  );

  const nativeRequire = parentContext.createRequire(
    isWindows
      ? filename.replace(/\//g, "\\") // Import maps does not work with normalized paths!
      : filename,
  );

  // Create shared context
  const ctx: Context = {
    filename,
    url,
    opts,
    alias,
    resolveTsConfigPaths,
    nativeModules,
    transformModules,
    isNativeRe,
    isTransformRe,
    additionalExts,
    nativeRequire,
    onError: parentContext.onError,
    parentModule: parentContext.parentModule,
    parentCache: parentContext.parentCache,
    nativeImport: parentContext.nativeImport,
    createRequire: parentContext.createRequire,
  };

  // Debug
  if (!isNested) {
    debug(
      ctx,
      "[init]",
      ...[
        ["version:", pkg.version],
        ["module-cache:", opts.moduleCache],
        ["fs-cache:", opts.fsCache],
        ["rebuild-fs-cache:", opts.rebuildFsCache],
        ["interop-defaults:", opts.interopDefault],
      ].flat(),
    );
  }

  // Prepare cache dir
  if (!isNested) {
    prepareCacheDir(ctx);
  }

  // Create jiti instance
  const jiti: Jiti = Object.assign(
    function jiti(id: string) {
      return jitiRequire(ctx, id, { async: false });
    },
    {
      cache: opts.moduleCache ? nativeRequire.cache : Object.create(null),
      extensions: nativeRequire.extensions,
      main: nativeRequire.main,
      options: opts,
      resolve: Object.assign(
        function resolve(path: string, options?: NodeJS.RequireResolveOptions) {
          return jitiResolve(ctx, path, { ...options, async: false });
        },
        {
          paths: nativeRequire.resolve.paths,
        },
      ),
      transform(opts: TransformOptions) {
        return transform(ctx, opts);
      },
      evalModule(source: string, options?: EvalModuleOptions) {
        return evalModule(ctx, source, options);
      },
      async import<T = unknown>(
        id: string,
        opts?: JitiResolveOptions & { default?: true },
      ): Promise<T> {
        const mod = await jitiRequire(ctx, id, { ...opts, async: true });
        return opts?.default ? (mod?.default ?? mod) : mod;
      },
      esmResolve(id: string, opts?: string | JitiResolveOptions): string {
        if (typeof opts === "string") {
          opts = { parentURL: opts };
        }
        const resolved = jitiResolve(ctx, id, {
          parentURL: url as any,
          ...opts,
          async: true,
        });
        if (
          !resolved ||
          typeof resolved !== "string" ||
          resolved.startsWith("file://")
        ) {
          return resolved;
        }
        return pathToFileURL(resolved);
      },
    },
  ) as Jiti;

  return jiti;
}

function createTsConfigPathsResolver(
  rootTsconfig: import("get-tsconfig").TsConfigResult,
  {
    parseTsconfig,
    createPathsMatcher,
    createFilesMatcher,
  }: typeof import("get-tsconfig"),
): ((specifier: string, parentFile?: string) => string[]) | undefined {
  const visited = new Set<string>([resolve(rootTsconfig.path)]);
  const parseCache = new Map<string, string>();
  const queue = [rootTsconfig];
  const referencedConfigs: import("get-tsconfig").TsConfigResult[] = [];

  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const ref of current.config.references || []) {
      if (!ref?.path) {
        continue;
      }
      let refPath = resolve(dirname(current.path), ref.path);
      if (isDir(refPath)) {
        refPath = join(refPath, "tsconfig.json");
      }
      if (visited.has(refPath) || !existsSync(refPath)) {
        continue;
      }
      visited.add(refPath);
      try {
        const refConfig = {
          path: refPath,
          config: parseTsconfig(refPath, parseCache),
        };
        referencedConfigs.push(refConfig);
        queue.push(refConfig);
      } catch {
        // Ignore invalid referenced tsconfig files
      }
    }
  }

  // Check referenced projects before root so more specific project configs take precedence
  const matchers: Array<{
    matchFile: ReturnType<typeof createFilesMatcher>;
    matchPaths: NonNullable<ReturnType<typeof createPathsMatcher>>;
  }> = [];
  for (const tsconfig of [...referencedConfigs, rootTsconfig]) {
    const matchPaths = createPathsMatcher(tsconfig);
    if (matchPaths) {
      matchers.push({
        matchFile: createFilesMatcher(tsconfig),
        matchPaths,
      });
    }
  }

  if (matchers.length === 0) {
    return undefined;
  }

  if (matchers.length === 1 && referencedConfigs.length === 0) {
    return matchers[0].matchPaths;
  }

  return (specifier: string, parentFile?: string) => {
    const activeMatchers = parentFile
      ? matchers.filter((m) => Boolean(m.matchFile(parentFile)))
      : [];
    const targetMatchers =
      activeMatchers.length > 0 ? activeMatchers : matchers;
    const candidates: string[] = [];
    for (const m of targetMatchers) {
      for (const candidate of m.matchPaths(specifier)) {
        if (!candidates.includes(candidate)) {
          candidates.push(candidate);
        }
      }
    }
    return candidates;
  };
}
