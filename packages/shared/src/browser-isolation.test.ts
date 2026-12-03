/**
 * Compiled browser-subpath dependency isolation and supplemental runtime probe tests.
 *
 * Prerequisite: `npm run build` must be executed beforehand so compiled outputs under
 * `packages/shared/dist/` (including `browser.js`, `browser.d.ts`, `index.js`, and
 * `graph-cursor.js`) are present and current.
 *
 * The selected Zod ESM graph is also inspected recursively. Node resolution with
 * default and additional browser conditions is not a substitute for actual
 * Next.js bundler resolution or Chromium execution.
 */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isBuiltin } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SHARED_PKG_ROOT = path.resolve(THIS_DIR, '..');
const REPO_ROOT = path.resolve(SHARED_PKG_ROOT, '..', '..');
const SHARED_PKG_JSON_PATH = path.join(SHARED_PKG_ROOT, 'package.json');
const SHARED_DIST_DIR = path.join(SHARED_PKG_ROOT, 'dist');

/**
 * The sole approved external entry from the shared browser graph. Its selected
 * ESM internals are checked separately with no additional bare dependencies.
 */
const ALLOWED_EXTERNAL_PACKAGES = new Set<string>(['zod']);

const APPROVED_BROWSER_DIST_FILES = new Set<string>([
  'browser.js',
  'app-metadata.js',
  'analysis-contracts.js',
  'github-url.js',
  'api-contracts.js',
  'graph-query-contracts.js',
  'blast-radius-contracts.js',
  'gemini-model-contract.js',
  'risk-report-contracts.js',
  'search-contracts.js',
]);

const PROHIBITED_INTERNAL_DIST_FILES = new Set<string>([
  'index.js',
  'graph-cursor.js',
  'env.js',
  'logger.js',
  'parser-ipc.js',
]);

const PROHIBITED_NODE_GLOBALS = new Set<string>([
  'Buffer',
  'process',
  'require',
  'module',
  'exports',
]);

const sharedPackageManifestSchema = z.object({
  name: z.literal('@archon/shared'),
  exports: z.record(
    z.string(),
    z.object({
      types: z.string().min(1),
      default: z.string().min(1),
    }),
  ),
});

const runtimeProbeOutputSchema = z
  .object({
    resolvedBrowserUrl: z.string().min(1),
    loadedUrls: z.array(z.string()),
    resolvedSpecifiers: z.array(z.string()),
    exportedKeys: z.array(z.string()),
    appName: z.string(),
    appVersion: z.string(),
    validGitHubOk: z.boolean(),
    validGitHubCanonical: z.string().nullable(),
    invalidGitHubOk: z.boolean(),
    normalizedUuid: z.string().nullable(),
    invalidUuidResult: z.string().nullable(),
    graphValidParseSuccess: z.boolean(),
    graphInvalidParseSuccess: z.boolean(),
    blastRadiusValidParseSuccess: z.boolean(),
    blastRadiusInvalidParseSuccess: z.boolean(),
    createRepoValidParseSuccess: z.boolean(),
    createRepoInvalidStrictSuccess: z.boolean(),
    createRepoResponseValidSuccess: z.boolean(),
    jobResponseValidSuccess: z.boolean(),
    jobResponseInvalidProgressSuccess: z.boolean(),
    healthResponseValidSuccess: z.boolean(),
    errorEnvelopeValidSuccess: z.boolean(),
    riskBodyValidSuccess: z.boolean(),
    riskBodyInvalidSuccess: z.boolean(),
    readyIsActive: z.boolean(),
    readyIsTerminal: z.boolean(),
    parsingIsTerminal: z.boolean(),
    canonicalEdgeTypes: z.array(z.string()),
    sortedNodeIds: z.array(z.string()),
  })
  .strict();

type ViolationKind =
  | 'missing_entry'
  | 'unresolved_relative'
  | 'escape_boundary'
  | 'prohibited_internal_module'
  | 'unapproved_internal_module'
  | 'prohibited_node_builtin'
  | 'prohibited_external_package'
  | 'unsupported_import_form'
  | 'prohibited_cjs_require'
  | 'prohibited_get_builtin_module'
  | 'prohibited_node_global';

interface DependencyViolation {
  readonly kind: ViolationKind;
  readonly file: string;
  readonly detail: string;
}

interface InspectionReport {
  readonly visitedFiles: readonly string[];
  readonly externalPackages: readonly string[];
  readonly externalImporters: readonly string[];
  readonly violations: readonly DependencyViolation[];
}

interface ExtractedModuleDependencies {
  readonly specifiers: readonly string[];
  readonly violations: readonly DependencyViolation[];
}

function toPosixRelative(baseDir: string, targetPath: string): string {
  return path.relative(baseDir, targetPath).split(path.sep).join('/');
}

function isInsideDirectory(parentRealPath: string, candidateRealPath: string): boolean {
  const rel = path.relative(parentRealPath, candidateRealPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isPurePropertyOrDeclarationName(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
    return true;
  }
  if (ts.isPropertyAssignment(parent) && parent.name === node) {
    return true;
  }
  if (
    (ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isBindingElement(parent)) &&
    parent.name === node
  ) {
    return true;
  }
  if (
    (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) &&
    (parent.name === node || parent.propertyName === node)
  ) {
    return true;
  }
  if (ts.isImportClause(parent) && parent.name === node) {
    return true;
  }
  if (ts.isNamespaceImport(parent) && parent.name === node) {
    return true;
  }
  if (ts.isLabeledStatement(parent) && parent.label === node) {
    return true;
  }
  return false;
}

function extractCompiledModuleDependencies(
  filePath: string,
  displayLabel: string,
): ExtractedModuleDependencies {
  const sourceText = readFileSync(filePath, 'utf8');
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );

  const specifiers = new Set<string>();
  const violations: DependencyViolation[] = [];
  if (
    'parseDiagnostics' in sourceFile &&
    Array.isArray(sourceFile.parseDiagnostics) &&
    sourceFile.parseDiagnostics.length > 0
  ) {
    violations.push({
      kind: 'unsupported_import_form',
      file: displayLabel,
      detail: 'Compiled JavaScript contains parse diagnostics.',
    });
  }

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      if (ts.isStringLiteral(node.moduleSpecifier)) {
        specifiers.add(node.moduleSpecifier.text);
      } else {
        violations.push({
          kind: 'unsupported_import_form',
          file: displayLabel,
          detail: 'Non-literal static import specifier.',
        });
      }
    } else if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier !== undefined) {
        if (ts.isStringLiteral(node.moduleSpecifier)) {
          specifiers.add(node.moduleSpecifier.text);
        } else {
          violations.push({
            kind: 'unsupported_import_form',
            file: displayLabel,
            detail: 'Non-literal re-export specifier.',
          });
        }
      }
    } else if (ts.isImportEqualsDeclaration(node)) {
      violations.push({
        kind: 'unsupported_import_form',
        file: displayLabel,
        detail: 'TypeScript import-equals declaration in emitted JavaScript.',
      });
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const firstArg = node.arguments[0];
        if (
          node.arguments.length === 1 &&
          firstArg !== undefined &&
          ts.isStringLiteralLike(firstArg)
        ) {
          specifiers.add(firstArg.text);
        } else {
          violations.push({
            kind: 'unsupported_import_form',
            file: displayLabel,
            detail: 'Computed or multi-argument dynamic import() expression.',
          });
        }
      } else if (
        (ts.isIdentifier(node.expression) && node.expression.text === 'require') ||
        (ts.isPropertyAccessExpression(node.expression) &&
          (node.expression.name.text === 'require' ||
            (ts.isIdentifier(node.expression.expression) &&
              node.expression.expression.text === 'require'))) ||
        (ts.isElementAccessExpression(node.expression) &&
          ts.isStringLiteralLike(node.expression.argumentExpression) &&
          node.expression.argumentExpression.text === 'require')
      ) {
        violations.push({
          kind: 'prohibited_cjs_require',
          file: displayLabel,
          detail: 'CommonJS require() call detected.',
        });
      } else if (
        (ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'getBuiltinModule') ||
        (ts.isElementAccessExpression(node.expression) &&
          ts.isStringLiteralLike(node.expression.argumentExpression) &&
          node.expression.argumentExpression.text === 'getBuiltinModule')
      ) {
        violations.push({
          kind: 'prohibited_get_builtin_module',
          file: displayLabel,
          detail: 'getBuiltinModule() call detected.',
        });
      }
    } else if (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      ts.isIdentifier(node.expression) &&
      ['globalThis', 'global', 'window', 'self'].includes(node.expression.text)
    ) {
      const name = ts.isPropertyAccessExpression(node)
        ? node.name.text
        : ts.isStringLiteralLike(node.argumentExpression)
          ? node.argumentExpression.text
          : null;
      if (name !== null && PROHIBITED_NODE_GLOBALS.has(name)) {
        violations.push({
          kind: 'prohibited_node_global',
          file: displayLabel,
          detail: `Qualified runtime reference to Node global "${name}".`,
        });
      }
    } else if (
      ts.isIdentifier(node) &&
      PROHIBITED_NODE_GLOBALS.has(node.text) &&
      !isPurePropertyOrDeclarationName(node)
    ) {
      violations.push({
        kind: 'prohibited_node_global',
        file: displayLabel,
        detail: `Runtime reference to Node global "${node.text}".`,
      });
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);

  return {
    specifiers: [...specifiers].sort(),
    violations,
  };
}

function isEsmFileInPackage(file: string, boundary: string): boolean {
  if (!statSync(file).isFile()) {
    return false;
  }
  if (path.extname(file) === '.mjs') {
    return true;
  }
  if (path.extname(file) !== '.js') {
    return false;
  }
  let dir = path.dirname(file);
  while (isInsideDirectory(boundary, dir)) {
    const manifestPath = path.join(dir, 'package.json');
    if (existsSync(manifestPath)) {
      const raw: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
      return z.object({ type: z.literal('module') }).safeParse(raw).success;
    }
    if (dir === boundary) {
      break;
    }
    dir = path.dirname(dir);
  }
  return false;
}

function inspectCompiledDependencyGraph(options: {
  readonly entryPath: string;
  readonly boundaryDir: string;
  readonly approvedRelativeFiles?: ReadonlySet<string>;
  readonly thirdPartyEsm?: boolean;
}): InspectionReport {
  const violations: DependencyViolation[] = [];
  const visitedRealPaths = new Set<string>();
  const visitedLabels: string[] = [];
  const externalPackages = new Set<string>();
  const externalImporters = new Set<string>();

  if (!existsSync(options.entryPath)) {
    return {
      visitedFiles: [],
      externalPackages: [],
      externalImporters: [],
      violations: [
        {
          kind: 'missing_entry',
          file: options.entryPath,
          detail:
            'Compiled entrypoint missing. Run "npm run build" before running isolation tests.',
        },
      ],
    };
  }

  const boundaryRealPath = realpathSync(options.boundaryDir);

  const walk = (candidatePath: string, referencedFrom: string | null): void => {
    if (!existsSync(candidatePath)) {
      violations.push({
        kind: 'unresolved_relative',
        file: referencedFrom ?? candidatePath,
        detail: `Unresolved relative module path "${candidatePath}".`,
      });
      return;
    }

    const realFilePath = realpathSync(candidatePath);
    if (!isInsideDirectory(boundaryRealPath, realFilePath)) {
      violations.push({
        kind: 'escape_boundary',
        file: referencedFrom ?? realFilePath,
        detail: `Resolved path "${realFilePath}" escapes approved directory "${boundaryRealPath}".`,
      });
      return;
    }

    const relLabel = toPosixRelative(boundaryRealPath, realFilePath);
    if (options.thirdPartyEsm && !isEsmFileInPackage(realFilePath, boundaryRealPath)) {
      violations.push({
        kind: 'unsupported_import_form',
        file: relLabel,
        detail: 'Expected an ESM JavaScript file inside the approved package.',
      });
      return;
    }
    if (!options.thirdPartyEsm && PROHIBITED_INTERNAL_DIST_FILES.has(relLabel)) {
      violations.push({
        kind: 'prohibited_internal_module',
        file: referencedFrom ?? relLabel,
        detail: `Transitive import of prohibited server module "${relLabel}".`,
      });
    } else if (
      options.approvedRelativeFiles !== undefined &&
      !options.approvedRelativeFiles.has(relLabel)
    ) {
      violations.push({
        kind: 'unapproved_internal_module',
        file: referencedFrom ?? relLabel,
        detail: `Transitive import of unapproved internal module "${relLabel}".`,
      });
    }

    if (visitedRealPaths.has(realFilePath)) {
      return;
    }
    visitedRealPaths.add(realFilePath);
    visitedLabels.push(relLabel);

    const extracted = extractCompiledModuleDependencies(realFilePath, relLabel);
    for (const violation of extracted.violations) {
      violations.push(violation);
    }

    for (const specifier of extracted.specifiers) {
      if (isBuiltin(specifier) || specifier.startsWith('node:')) {
        violations.push({
          kind: 'prohibited_node_builtin',
          file: relLabel,
          detail: `Prohibited Node built-in module "${specifier}".`,
        });
        continue;
      }

      if (specifier.startsWith('./') || specifier.startsWith('../')) {
        // Only plain, explicit relative JS paths are supported in emitted ESM.
        // Reject URL decorations and encoded separators rather than approximating
        // their Node resolution semantics with filesystem path normalization.
        if (options.thirdPartyEsm && /[?#%\\]/u.test(specifier)) {
          violations.push({
            kind: 'unsupported_import_form',
            file: relLabel,
            detail: `Unsupported decorated relative specifier "${specifier}".`,
          });
          continue;
        }
        const resolvedTarget = path.resolve(path.dirname(realFilePath), specifier);
        walk(resolvedTarget, relLabel);
        continue;
      }

      if (path.isAbsolute(specifier) || specifier.startsWith('file:')) {
        violations.push({
          kind: 'unsupported_import_form',
          file: relLabel,
          detail: `Unsupported absolute or file URL specifier "${specifier}".`,
        });
        continue;
      }

      if (!options.thirdPartyEsm && ALLOWED_EXTERNAL_PACKAGES.has(specifier)) {
        externalPackages.add(specifier);
        externalImporters.add(realFilePath);
        continue;
      }

      violations.push({
        kind: 'prohibited_external_package',
        file: relLabel,
        detail: `Prohibited external runtime dependency "${specifier}".`,
      });
    }
  };

  walk(options.entryPath, null);

  return {
    visitedFiles: [...visitedLabels].sort(),
    externalPackages: [...externalPackages].sort(),
    externalImporters: [...externalImporters].sort(),
    violations,
  };
}

function resolveBrowserSubpathEntry(): {
  readonly jsEntryPath: string;
  readonly dtsEntryPath: string;
} {
  const rawManifest: unknown = JSON.parse(readFileSync(SHARED_PKG_JSON_PATH, 'utf8'));
  const manifest = sharedPackageManifestSchema.parse(rawManifest);
  const browserExport = manifest.exports['./browser'];
  if (browserExport === undefined) {
    throw new Error('packages/shared/package.json is missing "./browser" subpath export.');
  }
  return {
    jsEntryPath: path.resolve(SHARED_PKG_ROOT, browserExport.default),
    dtsEntryPath: path.resolve(SHARED_PKG_ROOT, browserExport.types),
  };
}

function resolveInstalledZodEntries(
  importers: readonly string[],
  browserCondition: boolean,
): string[] {
  const script = [
    'import { pathToFileURL } from "node:url";',
    'const importers = JSON.parse(process.argv[1]);',
    'console.log(JSON.stringify(importers.map((file) =>',
    '  import.meta.resolve("zod", pathToFileURL(file).href))));',
  ].join('\n');
  const stdout = execFileSync(
    process.execPath,
    [
      '--experimental-import-meta-resolve',
      ...(browserCondition ? ['--conditions=browser'] : []),
      '--input-type=module',
      '-e',
      script,
      JSON.stringify(importers),
    ],
    {
      cwd: REPO_ROOT,
      env: {
        NODE_ENV: 'test',
        ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}),
        ...(process.env.Path !== undefined ? { Path: process.env.Path } : {}),
        ...(process.env.SYSTEMROOT !== undefined ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
        ...(process.env.SystemRoot !== undefined ? { SystemRoot: process.env.SystemRoot } : {}),
      },
      encoding: 'utf8',
      timeout: 15_000,
    },
  );
  const raw: unknown = JSON.parse(stdout);
  const urls = z.array(z.string()).length(importers.length).parse(raw);
  return urls.map((value) => {
    const url = new URL(value);
    if (url.protocol !== 'file:' || url.search !== '' || url.hash !== '') {
      throw new Error(`Unexpected Zod ESM resolution: ${value}`);
    }
    return realpathSync(fileURLToPath(url));
  });
}

describe('@archon/shared/browser compiled import isolation', () => {
  it('resolves ./browser subpath exports to compiled JS/d.ts and traverses only approved pure modules plus the allowlisted zod boundary', () => {
    const { jsEntryPath, dtsEntryPath } = resolveBrowserSubpathEntry();
    expect(
      existsSync(jsEntryPath),
      `Missing compiled browser entry "${jsEntryPath}". Run "npm run build" first.`,
    ).toBe(true);
    expect(
      existsSync(dtsEntryPath),
      `Missing browser declarations "${dtsEntryPath}". Run "npm run build" first.`,
    ).toBe(true);

    const report = inspectCompiledDependencyGraph({
      entryPath: jsEntryPath,
      boundaryDir: SHARED_DIST_DIR,
      approvedRelativeFiles: APPROVED_BROWSER_DIST_FILES,
    });

    expect(report.violations).toEqual([]);
    expect(report.externalPackages).toEqual(['zod']);
    expect(report.visitedFiles).toEqual([...APPROVED_BROWSER_DIST_FILES].sort());
    expect(report.externalImporters.length).toBeGreaterThan(0);

    const zodRoot = realpathSync(path.join(REPO_ROOT, 'node_modules', 'zod'));
    const rawManifest: unknown = JSON.parse(
      readFileSync(path.join(zodRoot, 'package.json'), 'utf8'),
    );
    z.object({ name: z.literal('zod'), type: z.literal('module') }).parse(rawManifest);
    for (const browserCondition of [false, true]) {
      const entries = resolveInstalledZodEntries(report.externalImporters, browserCondition);
      for (const entry of new Set(entries)) {
        expect(isInsideDirectory(zodRoot, entry)).toBe(true);
        const zodReport = inspectCompiledDependencyGraph({
          entryPath: entry,
          boundaryDir: zodRoot,
          thirdPartyEsm: true,
        });
        expect(zodReport.violations).toEqual([]);
        expect(zodReport.externalPackages).toEqual([]);
        expect(zodReport.visitedFiles).toContain(toPosixRelative(zodRoot, entry));
        expect(zodReport.visitedFiles.length).toBeGreaterThan(1);
      }
    }
  }, 15_000);

  it('positive control: detects prohibited server modules, Node built-ins, external packages, and Buffer globals on compiled root index and graph-cursor', () => {
    const rootIndexPath = path.join(SHARED_DIST_DIR, 'index.js');
    expect(
      existsSync(rootIndexPath),
      `Missing compiled root entry "${rootIndexPath}". Run "npm run build" first.`,
    ).toBe(true);

    const rootReport = inspectCompiledDependencyGraph({
      entryPath: rootIndexPath,
      boundaryDir: SHARED_DIST_DIR,
      approvedRelativeFiles: APPROVED_BROWSER_DIST_FILES,
    });

    expect(rootReport.violations.some((v) => v.kind === 'prohibited_internal_module')).toBe(true);
    expect(
      rootReport.violations.some(
        (v) => v.kind === 'prohibited_node_builtin' && v.detail.includes('node:crypto'),
      ),
    ).toBe(true);
    expect(
      rootReport.violations.some(
        (v) => v.kind === 'prohibited_node_builtin' && v.detail.includes('node:fs'),
      ),
    ).toBe(true);
    expect(
      rootReport.violations.some(
        (v) => v.kind === 'prohibited_external_package' && v.detail.includes('dotenv'),
      ),
    ).toBe(true);
    expect(
      rootReport.violations.some(
        (v) => v.kind === 'prohibited_external_package' && v.detail.includes('pino'),
      ),
    ).toBe(true);

    const cursorPath = path.join(SHARED_DIST_DIR, 'graph-cursor.js');
    expect(
      existsSync(cursorPath),
      `Missing compiled cursor entry "${cursorPath}". Run "npm run build" first.`,
    ).toBe(true);

    const cursorReport = inspectCompiledDependencyGraph({
      entryPath: cursorPath,
      boundaryDir: SHARED_DIST_DIR,
      approvedRelativeFiles: APPROVED_BROWSER_DIST_FILES,
    });
    expect(
      cursorReport.violations.some(
        (v) => v.kind === 'prohibited_node_builtin' && v.detail.includes('node:crypto'),
      ),
    ).toBe(true);
    expect(
      cursorReport.violations.some(
        (v) => v.kind === 'prohibited_node_global' && v.detail.includes('"Buffer"'),
      ),
    ).toBe(true);
  });

  it('positive control: fails closed on missing entries, unresolved imports, prohibited externals, bare/dynamic built-ins, boundary escapes, require(), and cycles including empty emitted imports', () => {
    const tempParent = mkdtempSync(path.join(os.tmpdir(), 'archon-browser-iso-'));
    const boundaryDir = path.join(tempParent, 'dist');
    try {
      mkdirSync(boundaryDir, { recursive: true });

      const missingReport = inspectCompiledDependencyGraph({
        entryPath: path.join(boundaryDir, 'nonexistent-entry.js'),
        boundaryDir,
      });
      expect(missingReport.violations).toHaveLength(1);
      expect(missingReport.violations[0]?.kind).toBe('missing_entry');

      const outsideFile = path.join(tempParent, 'outside.js');
      writeFileSync(outsideFile, 'export const leaked = 1;\n', 'utf8');

      const cycleA = path.join(boundaryDir, 'cycle-a.js');
      const cycleB = path.join(boundaryDir, 'cycle-b.js');
      const emptyImportSample = path.join(boundaryDir, 'empty-import.js');
      const entry = path.join(boundaryDir, 'entry.js');

      // Verbatim module syntax may emit an empty runtime import for an inline type specifier.
      writeFileSync(emptyImportSample, 'import {} from "node:buffer";\n', 'utf8');
      const emptyImportReport = inspectCompiledDependencyGraph({
        entryPath: emptyImportSample,
        boundaryDir,
      });
      expect(
        emptyImportReport.violations.some(
          (v) => v.kind === 'prohibited_node_builtin' && v.detail.includes('node:buffer'),
        ),
      ).toBe(true);

      writeFileSync(
        cycleA,
        [
          "import { b } from './cycle-b.js';",
          "import crypto from 'crypto';",
          "import pg from 'pg';",
          'export const a = Boolean(b) && Boolean(crypto) && Boolean(pg);',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        cycleB,
        [
          "import { a } from './cycle-a.js';",
          "import { leaked } from '../outside.js';",
          "import { missing } from './does-not-exist.js';",
          'export async function loadDynamic(name) {',
          "  await import('node:fs');",
          '  return import(name);',
          '}',
          'export const builtin = process.getBuiltinModule("node:path");',
          'export const b = Boolean(a) && Boolean(leaked) && Boolean(missing);',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        entry,
        [
          "export { a } from './cycle-a.js';",
          'export const bad = require("pino");',
          'export const qualifiedBuffer = globalThis.Buffer;',
          'export const qualifiedProcess = globalThis["process"];',
        ].join('\n'),
        'utf8',
      );

      const report = inspectCompiledDependencyGraph({
        entryPath: entry,
        boundaryDir,
      });

      expect(report.visitedFiles).toEqual(['cycle-a.js', 'cycle-b.js', 'entry.js']);
      expect(
        report.violations.some(
          (v) => v.kind === 'prohibited_node_builtin' && v.detail.includes('"crypto"'),
        ),
      ).toBe(true);
      expect(
        report.violations.some(
          (v) => v.kind === 'prohibited_node_builtin' && v.detail.includes('"node:fs"'),
        ),
      ).toBe(true);
      expect(
        report.violations.some(
          (v) => v.kind === 'prohibited_external_package' && v.detail.includes('"pg"'),
        ),
      ).toBe(true);
      expect(report.violations.some((v) => v.kind === 'unresolved_relative')).toBe(true);
      expect(report.violations.some((v) => v.kind === 'unsupported_import_form')).toBe(true);
      expect(report.violations.some((v) => v.kind === 'escape_boundary')).toBe(true);
      expect(report.violations.some((v) => v.kind === 'prohibited_cjs_require')).toBe(true);
      expect(report.violations.some((v) => v.kind === 'prohibited_get_builtin_module')).toBe(true);
      for (const name of ['Buffer', 'process']) {
        expect(
          report.violations.some(
            (v) =>
              v.kind === 'prohibited_node_global' &&
              v.detail === `Qualified runtime reference to Node global "${name}".`,
          ),
        ).toBe(true);
      }
      expect(
        report.violations.some(
          (v) => v.kind === 'prohibited_node_global' && v.detail.includes('"process"'),
        ),
      ).toBe(true);
      // Exercise the third-party branch itself, not only the shared-module walker.
      const thirdPartyDir = path.join(tempParent, 'third-party');
      mkdirSync(thirdPartyDir);
      writeFileSync(path.join(thirdPartyDir, 'package.json'), '{"type":"module"}', 'utf8');
      const thirdPartyEntry = path.join(thirdPartyDir, 'index.js');
      const thirdPartyChild = path.join(thirdPartyDir, 'child.js');
      writeFileSync(thirdPartyEntry, 'export * from "./child.js";\n', 'utf8');
      writeFileSync(
        thirdPartyChild,
        [
          'const processSchema = (schema) => schema;',
          'export { processSchema as process };',
          'export class Generator { process(schema) { return processSchema(schema); } }',
          'export * from "./index.js";',
        ].join('\n'),
        'utf8',
      );
      const inspectThirdParty = (): InspectionReport =>
        inspectCompiledDependencyGraph({
          entryPath: thirdPartyEntry,
          boundaryDir: thirdPartyDir,
          thirdPartyEsm: true,
        });
      const safeThirdParty = inspectThirdParty();
      expect(safeThirdParty.violations).toEqual([]);
      expect(safeThirdParty.visitedFiles).toEqual(['child.js', 'index.js']);
      writeFileSync(path.join(thirdPartyDir, 'bad.cjs'), 'module.exports = {};', 'utf8');
      writeFileSync(
        thirdPartyChild,
        [
          'import "node:fs";',
          'import "zod";',
          'import "../outside.js";',
          'import "./absent.js";',
          'import "./bad.cjs";',
          'import "./index.js?query";',
          'export const load = (name) => import(name);',
          'export const value = globalThis.process;',
          'export const bytes = Buffer.from("x");',
          'export const bad = module.require("fs");',
        ].join('\n'),
        'utf8',
      );
      const rejected = inspectThirdParty();
      for (const kind of [
        'prohibited_node_builtin',
        'prohibited_external_package',
        'escape_boundary',
        'unresolved_relative',
        'unsupported_import_form',
        'prohibited_node_global',
        'prohibited_cjs_require',
      ] as const) {
        expect(
          rejected.violations.some((v) => v.kind === kind),
          kind,
        ).toBe(true);
      }
      expect(rejected.violations.some((v) => v.file === 'bad.cjs')).toBe(true);
    } finally {
      rmSync(tempParent, { recursive: true, force: true });
    }
  });

  /**
   * Supplemental isolated Node ESM runtime probe. Exercises compiled `@archon/shared/browser`
   * in a disposable child process without mutating Vitest globals. This is NOT a substitute for
   * actual Next.js bundling or Chromium execution, which remain later acceptance gates.
   */
  it('isolated supplemental runtime probe imports @archon/shared/browser cleanly and validates pure runtime exports without loading Node built-ins or server modules', () => {
    const { jsEntryPath } = resolveBrowserSubpathEntry();
    expect(
      existsSync(jsEntryPath),
      `Missing compiled browser entry "${jsEntryPath}". Run "npm run build" first.`,
    ).toBe(true);

    const expectedBrowserUrl = pathToFileURL(realpathSync(jsEntryPath)).href;

    const probeScript = [
      "import { registerHooks } from 'node:module';",
      'const loadedUrls = new Set();',
      'const resolvedSpecifiers = new Set();',
      'registerHooks({',
      '  resolve(specifier, context, nextResolve) {',
      '    resolvedSpecifiers.add(specifier);',
      '    const res = nextResolve(specifier, context);',
      '    if (res && typeof res.url === "string") loadedUrls.add(res.url);',
      '    return res;',
      '  },',
      '  load(url, context, nextLoad) {',
      '    loadedUrls.add(url);',
      '    return nextLoad(url, context);',
      '  },',
      '});',
      'const resolvedBrowserUrl = import.meta.resolve("@archon/shared/browser");',
      'const mod = await import("@archon/shared/browser");',
      'const validGh = mod.safeParseGitHubRepoUrl("https://github.com/pmndrs/zustand");',
      'const invalidGh = mod.safeParseGitHubRepoUrl("https://gitlab.com/pmndrs/zustand");',
      'const repoId = "11111111-1111-4111-8111-111111111111";',
      'const jobId = "44444444-4444-4444-8444-444444444444";',
      'const nodeA = "22222222-2222-4222-8222-222222222222";',
      'const nodeB = "33333333-3333-4333-8333-333333333333";',
      'const validGraphPayload = {',
      '  repository: {',
      '    repoId,',
      '    owner: "pmndrs",',
      '    name: "zustand",',
      '    commitSha: "9fed2eb2f3af672da9f7bf694b996df3831fc207",',
      '    defaultBranch: "main",',
      '    status: "ready",',
      '    fileCount: 1,',
      '    skippedFilesCount: 0,',
      '    emptyJsTs: false,',
      '    graphPersistedAt: "2026-12-01T00:00:00.000Z",',
      '  },',
      '  view: {',
      '    level: "file",',
      '    scopeNodeId: null,',
      '    scopeFilePath: null,',
      '    includeImports: true,',
      '    hubThreshold: 30,',
      '    complete: true,',
      '  },',
      '  counts: { returnedNodes: 1, returnedEdges: 0 },',
      '  nodes: [',
      '    {',
      '      id: nodeA,',
      '      nodeType: "file",',
      '      name: "index.ts",',
      '      qualifiedName: "file:src/index.ts",',
      '      filePath: "src/index.ts",',
      '      parentNodeId: null,',
      '      isExported: false,',
      '      startLine: 1,',
      '      endLine: 5,',
      '      inDegreeDistinct: 0,',
      '      rawIncomingEdgeCount: 0,',
      '      distinctImporterCount: 0,',
      '      distinctCallerCount: 0,',
      '      dependentFileCount: 0,',
      '      isHub: false,',
      '      isFileRollupHub: false,',
      '    },',
      '  ],',
      '  edges: [],',
      '};',
      'const graphValidRes = mod.repositoryGraphViewResponseSchema.safeParse(validGraphPayload);',
      'const graphInvalidRes = mod.repositoryGraphViewResponseSchema.safeParse({',
      '  ...validGraphPayload,',
      '  view: { ...validGraphPayload.view, complete: false },',
      '});',
      'const validBlastPayload = {',
      '  target: {',
      '    id: nodeA,',
      '    repoId,',
      '    nodeType: "file",',
      '    name: "index.ts",',
      '    qualifiedName: "file:src/index.ts",',
      '    filePath: "src/index.ts",',
      '    isExported: false,',
      '    seedFileCount: 1,',
      '    seedExportedCallableCount: 0,',
      '    excludedSubtreeNodeCount: 1,',
      '  },',
      '  params: { maxDepth: 2, hubThreshold: 30 },',
      '  semantics: {',
      '    propagationModel: "conservative_file_wide_structural",',
      '    fileWidePropagationNote: "Conservative static reachability.",',
      '    containmentProjectionHops: 0,',
      '    hubPredicate: "inDegreeDistinct > hubThreshold",',
      '    fileRollupHubPredicate: "dependentFileCount > hubThreshold",',
      '  },',
      '  completeness: {',
      '    complete: true,',
      '    traversalStrategy: "bounded_reverse_frontier_bfs",',
      '    visitedFileStates: 1,',
      '    visitedCallableStates: 0,',
      '    virtualExportedTargetsExpanded: 0,',
      '    cumulativeRawEdgesScanned: 0,',
      '    totalEvidenceItems: 0,',
      '  },',
      '  summary: {',
      '    totalImpactedNodes: 0,',
      '    directNodeCount: 0,',
      '    transitiveNodeCount: 0,',
      '    totalImpactedFiles: 0,',
      '    directFileCount: 0,',
      '    transitiveFileCount: 0,',
      '    totalImpactedFolders: 0,',
      '    directFolderCount: 0,',
      '    transitiveFolderCount: 0,',
      '    impactedNodeHubCount: 0,',
      '    impactedFileRollupHubCount: 0,',
      '    byHop: {',
      '      "1": { nodes: 0, files: 0, folders: 0 },',
      '      "2": { nodes: 0, files: 0, folders: 0 },',
      '      "3": { nodes: 0, files: 0, folders: 0 },',
      '    },',
      '  },',
      '  impactedNodes: [],',
      '  impactedFiles: [],',
      '  impactedFolders: [],',
      '};',
      'const blastValidRes = mod.blastRadiusResponseSchema.safeParse(validBlastPayload);',
      'const blastInvalidRes = mod.blastRadiusResponseSchema.safeParse({',
      '  ...validBlastPayload,',
      '  summary: { ...validBlastPayload.summary, totalImpactedNodes: 1 },',
      '});',
      'const createRepoValidRes = mod.createRepoBodySchema.safeParse({ githubUrl: "https://github.com/pmndrs/zustand" });',
      'const createRepoInvalidStrictRes = mod.createRepoBodySchema.safeParse({ githubUrl: "https://github.com/pmndrs/zustand", sha: "9fed2eb2f3af672da9f7bf694b996df3831fc207" });',
      'const createRepoResponseValidRes = mod.createRepoResponseSchema.safeParse({ repoId, jobId, status: "queued", reused: false });',
      'const jobResponseValidRes = mod.getJobResponseSchema.safeParse({ jobId, repoId, status: "ready", progressPct: 100, stats: { fileCount: 0, skippedFilesCount: 1, emptyJsTs: true } });',
      'const jobResponseInvalidProgressRes = mod.getJobResponseSchema.safeParse({ jobId, repoId, status: "ready", progressPct: 105, stats: { fileCount: 0, skippedFilesCount: 1, emptyJsTs: true } });',
      'const healthResponseValidRes = mod.healthResponseSchema.safeParse({ status: "ok", db: "ok", redis: "ok", workerMode: "external", uptimeSec: 12 });',
      'const errorEnvelopeValidRes = mod.apiErrorEnvelopeSchema.safeParse({ error: { code: "REPO_BLOCKED", message: "Blocked." } });',
      'const sorted = [',
      '  { id: nodeB, nodeType: "file", filePath: "src/b.ts", startLine: 1, qualifiedName: "file:src/b.ts" },',
      '  { id: nodeA, nodeType: "folder", filePath: "src", startLine: null, qualifiedName: "folder:src" },',
      '].sort(mod.compareGraphNodeSummaries);',
      'process.stdout.write(JSON.stringify({',
      '  resolvedBrowserUrl,',
      '  loadedUrls: [...loadedUrls].sort(),',
      '  resolvedSpecifiers: [...resolvedSpecifiers].sort(),',
      '  exportedKeys: Object.keys(mod).sort(),',
      '  appName: mod.ARCHON_APP_NAME,',
      '  appVersion: mod.ARCHON_VERSION,',
      '  validGitHubOk: validGh.ok,',
      '  validGitHubCanonical: validGh.ok ? validGh.value.canonicalUrl : null,',
      '  invalidGitHubOk: invalidGh.ok,',
      '  normalizedUuid: mod.normalizeCanonicalUuid("11111111-1111-4111-8111-1111111111AA"),',
      '  invalidUuidResult: mod.normalizeCanonicalUuid("not-a-uuid"),',
      '  graphValidParseSuccess: graphValidRes.success,',
      '  graphInvalidParseSuccess: graphInvalidRes.success,',
      '  blastRadiusValidParseSuccess: blastValidRes.success,',
      '  blastRadiusInvalidParseSuccess: blastInvalidRes.success,',
      '  createRepoValidParseSuccess: createRepoValidRes.success,',
      '  createRepoInvalidStrictSuccess: createRepoInvalidStrictRes.success,',
      '  createRepoResponseValidSuccess: createRepoResponseValidRes.success,',
      '  jobResponseValidSuccess: jobResponseValidRes.success,',
      '  jobResponseInvalidProgressSuccess: jobResponseInvalidProgressRes.success,',
      '  healthResponseValidSuccess: healthResponseValidRes.success,',
      '  errorEnvelopeValidSuccess: errorEnvelopeValidRes.success,',
      '  riskBodyValidSuccess: mod.riskReportRequestBodySchema.safeParse({}).success,',
      '  riskBodyInvalidSuccess: mod.riskReportRequestBodySchema.safeParse({ maxDepth: 4 }).success,',
      '  readyIsActive: mod.isActiveRepositoryStatus("ready"),',
      '  readyIsTerminal: mod.isTerminalRepositoryStatus("ready"),',
      '  parsingIsTerminal: mod.isTerminalRepositoryStatus("parsing"),',
      '  canonicalEdgeTypes: mod.sortEdgeTypesCanonical(["CALLS", "IMPORTS", "CALLS"]),',
      '  sortedNodeIds: sorted.map((n) => n.id),',
      '}));',
    ].join('\n');

    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
      cwd: REPO_ROOT,
      env: {
        NODE_ENV: 'test',
        ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}),
        ...(process.env.Path !== undefined ? { Path: process.env.Path } : {}),
        ...(process.env.SYSTEMROOT !== undefined ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
        ...(process.env.SystemRoot !== undefined ? { SystemRoot: process.env.SystemRoot } : {}),
      },
      encoding: 'utf8',
      timeout: 15_000,
    });

    const parsedRaw: unknown = JSON.parse(stdout);
    const probe = runtimeProbeOutputSchema.parse(parsedRaw);

    expect(realpathSync(fileURLToPath(probe.resolvedBrowserUrl))).toBe(
      realpathSync(fileURLToPath(expectedBrowserUrl)),
    );
    expect(probe.loadedUrls.some((u) => u.startsWith('node:'))).toBe(false);
    expect(probe.resolvedSpecifiers.some((s) => isBuiltin(s))).toBe(false);

    const distRoot = realpathSync(SHARED_DIST_DIR);
    const zodRoot = realpathSync(path.join(REPO_ROOT, 'node_modules', 'zod'));
    for (const url of probe.loadedUrls) {
      expect(url.startsWith('file:'), `Unexpected module URL ${url}`).toBe(true);
      const loaded = realpathSync(fileURLToPath(url));
      const allowed =
        (isInsideDirectory(distRoot, loaded) &&
          APPROVED_BROWSER_DIST_FILES.has(toPosixRelative(distRoot, loaded))) ||
        isInsideDirectory(zodRoot, loaded);
      expect(allowed, `Unexpectedly loaded ${url}`).toBe(true);
    }

    expect(probe.exportedKeys).toEqual([
      'ACTIVE_REPOSITORY_STATUSES',
      'ARCHON_APP_NAME',
      'ARCHON_VERSION',
      'BLAST_RADIUS_PROPAGATION_MODELS',
      'BLAST_RADIUS_REASONS',
      'DEFAULT_BLAST_RADIUS_MAX_DEPTH',
      'DEFAULT_GRAPH_PAGE_LIMIT',
      'DEFAULT_HUB_THRESHOLD',
      'EDGE_DIRECTIONS',
      'EDGE_TYPES',
      'EDGE_TYPE_FILTERS',
      'GITHUB_PRECHECK_ERROR_CODES',
      'GRAPH_ZOOM_LEVELS',
      'HUB_DEGREE_METRICS',
      'HUB_SCOPES',
      'InvalidGitHubUrlError',
      'MAX_BLAST_RADIUS_MAX_DEPTH',
      'MAX_GITHUB_URL_LENGTH',
      'MAX_GRAPH_CURSOR_CHARS',
      'MAX_GRAPH_FILE_PATH_CHARS',
      'MAX_GRAPH_PAGE_LIMIT',
      'MAX_HUB_THRESHOLD',
      'MIN_BLAST_RADIUS_MAX_DEPTH',
      'MIN_HUB_THRESHOLD',
      'NODE_TYPES',
      'NODE_TYPE_SORT_RANK',
      'REPOSITORY_STATUSES',
      'RISK_REPORT_MAX_IMPACTED_NODE_CANDIDATES',
      'RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES',
      'SEARCH_MAX_INDEX_NODES',
      'SEARCH_MAX_QUERY_BYTES',
      'SEARCH_MAX_RESULTS',
      'TERMINAL_REPOSITORY_STATUSES',
      'apiErrorEnvelopeSchema',
      'blastRadiusCallSiteSchema',
      'blastRadiusImpactedFileSchema',
      'blastRadiusImpactedFolderSchema',
      'blastRadiusImpactedNodeSchema',
      'blastRadiusPropagationModelSchema',
      'blastRadiusReasonSchema',
      'blastRadiusResponseSchema',
      'compareBlastRadiusCallSites',
      'compareBlastRadiusImpactedFiles',
      'compareBlastRadiusImpactedFolders',
      'compareBlastRadiusImpactedNodes',
      'compareGraphAggregatedEdges',
      'compareGraphNodeSummaries',
      'createRepoBodySchema',
      'createRepoResponseSchema',
      'edgeDirectionSchema',
      'edgeTypeFilterSchema',
      'edgeTypeSchema',
      'embeddingStatusResponseSchema',
      'getJobParamsSchema',
      'getJobResponseSchema',
      'githubPrecheckErrorCodeSchema',
      'graphAggregatedEdgeSchema',
      'graphNodeSummarySchema',
      'graphPageMetadataSchema',
      'graphZoomLevelSchema',
      'healthResponseSchema',
      'hubNodeItemSchema',
      'hubScopeSchema',
      'isActiveRepositoryStatus',
      'isCallableOrSymbolNodeType',
      'isTerminalRepositoryStatus',
      'nodeAncestorSchema',
      'nodeDetailResponseSchema',
      'nodeEdgeEvidenceItemSchema',
      'nodeEdgesResponseSchema',
      'nodeTypeSchema',
      'normalizeCanonicalUuid',
      'parseGitHubRepoUrl',
      'repositoryGraphViewResponseSchema',
      'repositoryHubsResponseSchema',
      'repositoryStatusSchema',
      'riskReportRequestBodySchema',
      'riskReportRequestParamsSchema',
      'riskReportResponseSchema',
      'safeParseGitHubRepoUrl',
      'searchRequestSchema',
      'searchResponseSchema',
      'searchSnapshotSchema',
      'sortBlastRadiusReasonsCanonical',
      'sortEdgeTypesCanonical',
    ]);

    expect(probe.appName).toBe('Archon');
    expect(probe.appVersion).toBe('0.1.0');
    expect(probe.validGitHubOk).toBe(true);
    expect(probe.validGitHubCanonical).toBe('https://github.com/pmndrs/zustand');
    expect(probe.invalidGitHubOk).toBe(false);
    expect(probe.normalizedUuid).toBe('11111111-1111-4111-8111-1111111111aa');
    expect(probe.invalidUuidResult).toBeNull();
    expect(probe.graphValidParseSuccess).toBe(true);
    expect(probe.graphInvalidParseSuccess).toBe(false);
    expect(probe.blastRadiusValidParseSuccess).toBe(true);
    expect(probe.blastRadiusInvalidParseSuccess).toBe(false);
    expect(probe.createRepoValidParseSuccess).toBe(true);
    expect(probe.createRepoInvalidStrictSuccess).toBe(false);
    expect(probe.createRepoResponseValidSuccess).toBe(true);
    expect(probe.jobResponseValidSuccess).toBe(true);
    expect(probe.jobResponseInvalidProgressSuccess).toBe(false);
    expect(probe.healthResponseValidSuccess).toBe(true);
    expect(probe.errorEnvelopeValidSuccess).toBe(true);
    expect(probe.riskBodyValidSuccess).toBe(true);
    expect(probe.riskBodyInvalidSuccess).toBe(false);
    expect(probe.readyIsActive).toBe(true);
    expect(probe.readyIsTerminal).toBe(true);
    expect(probe.parsingIsTerminal).toBe(false);
    expect(probe.canonicalEdgeTypes).toEqual(['IMPORTS', 'CALLS']);
    expect(probe.sortedNodeIds).toEqual([
      '22222222-2222-4222-8222-222222222222',
      '33333333-3333-4333-8333-333333333333',
    ]);
  }, 20_000);
});
