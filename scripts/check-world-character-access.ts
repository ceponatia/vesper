import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import ts from "typescript";

export interface WorldCharacterAccessViolation {
  file: string;
  line: number;
  rule: "world-character-access";
  specifier: string;
  message: string;
}

const engine = "server/engine/";
const successorRoute = "app/api/successor-chats/";
const worldChatRoute = "app/api/chats/[chatId]/";
const sourceFilePath = engine + "world-character-source.ts";
const provisionService = engine + "simulation/successor-chats/provisioning.ts";
const importFilePath = engine + "world-character-import.ts";
const legacyParticipants = engine + "chat-legacy-participants.ts";
const legacyReaders = new Map([
  ["loadLegacyChatRoster", "app/api/chats/owned.ts"],
  ["loadLegacyChatPrimaryName", engine + "chat-summary.ts"],
]);
const allowedOwners = new Map([
  // The shared routes' ordinary-chat branches use this SQL-bounded reader.
  [legacyParticipants, new Set(legacyReaders.values())],
  [sourceFilePath, new Set([provisionService, importFilePath])],
  [provisionService, new Set([successorRoute + "route.ts"])],
  [importFilePath, new Set([successorRoute + "[chatId]/character-import/route.ts"])],
  // A gameplay dependency cannot call these HTTP entry points as helpers.
  [successorRoute + "route.ts", new Set<string>()],
  [successorRoute + "[chatId]/character-import/route.ts", new Set<string>()],
]);
const librarySymbols: ReadonlySet<string> = new Set([
  "characters", "chatParticipants", "characterAppearanceBlurbs", "characterReferenceViews", "characterBodyReferences",
]);
const rawLibraryQuery = /\b(?:from|join|update|into)\s+(?:(?:"public"|public)\s*\.\s*)?"?(?:characters|chat_participants|character_appearance_blurbs|character_reference_views|character_body_references)\b/i;
// Schema families are the same declaration boundary as the old facade.
function isSchemaFile(file: string): boolean {
  return file === "server/db/schema.ts" || file.startsWith("server/db/schema/");
}
const runtimeSuffix = /\.[cm]?[jt]sx?$/;
const testSource = /(?:\.(?:test|spec|d)\.[cm]?[jt]sx?$|(?:^|\/)(?:__tests__|test-support)(?:\/|$))/;

function isWorldEntry(path: string): boolean {
  return path.startsWith(successorRoute)
    || ["world/route.ts", "sim-command/route.ts", "sim-turn/route.ts", "sim-shared.ts"].some((route) => path === worldChatRoute + route)
    || /^(?:server\/engine\/(?:sim-|simulation\/|world-character|prompts\/sim-))/.test(path);
}

function posix(path: string): string {
  return path.split(sep).join("/");
}

/**
 * A World dependency may reach a Library table only via a reviewed creation
 * or import edge. Follow references to the declarations actually used,
 * including aliases and re-exports, so a legacy-only export from a shared
 * barrel does not grant access to it from Worlds.
 *
 * The program is bounded to application sources. It resolves local imports
 * and binds identifiers only. It loads no dependencies or library types and
 * never runs type diagnostics or emits application code.
 */
export function checkWorldCharacterAccess(repoRoot: string): WorldCharacterAccessViolation[] {
  const appRoot = join(repoRoot, "apps/web");
  const src = join(appRoot, "src");
  if (!existsSync(src)) return [];
  const rel = (file: string) => posix(relative(src, file));
  const isLocal = (file: string) => {
    const path = rel(file);
    return !path.startsWith("../") && !isAbsolute(path) && !testSource.test(path) && runtimeSuffix.test(path);
  };
  const roots = ts.sys.readDirectory(src, [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"])
    .filter((file) => isLocal(file) && isWorldEntry(rel(file)));
  if (roots.length === 0) return [];

  const configFile = join(appRoot, "tsconfig.json");
  const config: unknown = existsSync(configFile) ? ts.readConfigFile(configFile, ts.sys.readFile).config : {};
  // These are compiler options only. The checker owns the entry files.
  const parsed = ts.parseJsonConfigFileContent(config ?? {}, ts.sys, appRoot).options;
  const options: ts.CompilerOptions = {
    ...parsed,
    paths: { "@/*": [join(src, "*")], ...parsed.paths },
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: [],
    allowJs: true,
    noLib: true,
  };
  const host = ts.createCompilerHost(options);
  const resolutionCache = ts.createModuleResolutionCache(appRoot, host.getCanonicalFileName, options);
  function resolveLocal(specifier: string, from: string): ts.ResolvedModule | undefined {
    const resolution = ts.resolveModuleName(specifier, from, options, host, resolutionCache).resolvedModule;
    if (!resolution || resolution.isExternalLibraryImport) return undefined;
    const resolvedFileName = realpathSync(resolution.resolvedFileName);
    return isLocal(resolvedFileName) ? { ...resolution, resolvedFileName } : undefined;
  }
  host.resolveModuleNames = (specifiers, from) => specifiers.map((specifier) => resolveLocal(specifier, from));
  const program = ts.createProgram(roots, options, host);
  const checker = program.getTypeChecker();

  const findings: WorldCharacterAccessViolation[] = [];
  const reported = new Set<string>();
  const seen = new Set<ts.Node>();
  const scannedExports = new Map<ts.SourceFile, Set<ts.SourceFile>>();
  const executing = new Set<ts.SourceFile>();

  function report(node: ts.Node, specifier: string, detail: string) {
    const file = node.getSourceFile();
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
    const path = posix(relative(repoRoot, file.fileName));
    const key = [path, line, specifier].join(":");
    if (reported.has(key)) return;
    reported.add(key);
    findings.push({
      file: path,
      line,
      rule: "world-character-access",
      specifier,
      message: detail + " Use the world-owned profile reader in server/engine/world-characters.ts. Library profiles enter Worlds only during provisioning or explicit import.",
    });
  }

  function blocksModule(node: ts.Node, file: string, name: string): boolean {
    const from = rel(node.getSourceFile().fileName);
    if (file === from) return false;
    const callers = allowedOwners.get(file);
    if (callers !== undefined && !callers.has(from)) {
      report(node, name, `World play reaches the Library through ${file}.`);
      return true;
    }
    // Shadow comparison reads the ordinary chat membership solely for its
    // legacy baseline. It must never read an authored character.
    if (isSchemaFile(file) && name === "chatParticipants" && from === engine + "sim-shadow.ts") return false;
    if (isSchemaFile(file) && librarySymbols.has(name) && from !== sourceFilePath && from !== legacyParticipants) {
      report(node, name, `World play reads the Library table "${name}".`);
      return true;
    }
    return false;
  }

  function getSymbol(node: ts.Node): ts.Symbol | undefined {
    const symbol = checker.getSymbolAtLocation(node);
    return symbol && (symbol.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(symbol) : symbol;
  }

  function declarationOf(symbol: ts.Symbol | undefined) {
    return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  }

  function follow(node: ts.Node, symbol: ts.Symbol | undefined, traverse = true) {
    if (symbol === undefined) return;
    const target = declarationOf(symbol);
    if (target === undefined || !isLocal(target.getSourceFile().fileName)) return;
    const file = rel(target.getSourceFile().fileName);
    const name = symbol.getName();
    if (blocksModule(node, file, name)) return;
    const caller = rel(node.getSourceFile().fileName);
    if (file === legacyParticipants && caller !== file && legacyReaders.get(name) !== caller) {
      report(node, name, `The shared chat dependency calls "${name}" outside its designated ordinary-chat dispatcher.`);
      return;
    }
    if (!traverse || file === "server/db/client.ts" || isSchemaFile(file)) return;
    if (ts.isSourceFile(target)) {
      visitExports(node, target);
      return;
    }
    visit(target);
  }

  function visitExports(node: ts.Node, source: ts.SourceFile) {
    // The same namespace could be inspected from an approved Library caller
    // and from gameplay. Deduplicate by origin so a permitted edge cannot
    // mask a forbidden edge on the second walk.
    const origin = node.getSourceFile();
    const origins = scannedExports.get(source) ?? new Set<ts.SourceFile>();
    if (origins.has(origin)) return;
    origins.add(origin);
    scannedExports.set(source, origins);
    visitInitializers(source);
    const moduleSymbol = checker.getSymbolAtLocation(source);
    if (moduleSymbol) {
      for (const symbol of checker.getExportsOfModule(moduleSymbol)) {
        follow(node, (symbol.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(symbol) : symbol);
      }
    }
  }

  function visitInitializers(source: ts.SourceFile) {
    const file = rel(source.fileName);
    if (executing.has(source) || file === "server/db/client.ts" || isSchemaFile(file)) return;
    executing.add(source);
    // A runtime import also evaluates top-level expressions and side effects.
    for (const statement of source.statements) {
      if (ts.isFunctionDeclaration(statement) || ts.isExportDeclaration(statement)) continue;
      if (ts.isImportDeclaration(statement)) {
        const clause = statement.importClause;
        const bindings = clause?.namedBindings;
        const typeOnly = clause?.isTypeOnly || (!clause?.name && bindings && ts.isNamedImports(bindings)
          && bindings.elements.length > 0 && bindings.elements.every((binding) => binding.isTypeOnly));
        if (!typeOnly) inspectModule(statement, statement.moduleSpecifier, false);
      } else if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          const initializer = declaration.initializer;
          if (initializer && !ts.isArrowFunction(initializer) && !ts.isFunctionExpression(initializer)) {
            visit(initializer);
          }
        }
      } else {
        visit(statement);
      }
    }
  }

  function inspectModule(node: ts.Node, specifier: ts.Expression | undefined, visitAll: boolean) {
    if (!specifier || !ts.isStringLiteralLike(specifier)) {
      report(node, "computed import", "A Worlds dependency uses a computed module specifier. Use an explicit module path so CI can verify the boundary.");
      return;
    }
    const target = resolveLocal(specifier.text, node.getSourceFile().fileName);
    if (!target || blocksModule(node, rel(target.resolvedFileName), specifier.text)) return;
    const imported = program.getSourceFile(target.resolvedFileName);
    if (!imported) return;
    if (visitAll) visitExports(node, imported);
    else visitInitializers(imported);
  }

  function isRelationalQuery(node: ts.Expression, aliases = new Set<ts.Node>()): boolean {
    if (ts.isPropertyAccessExpression(node)) return node.name.text === "query";
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
      return node.argumentExpression.text === "query";
    }
    if (ts.isIdentifier(node)) {
      const declaration = declarationOf(getSymbol(node));
      if (declaration !== undefined && ts.isVariableDeclaration(declaration) && declaration.initializer && !aliases.has(declaration)) {
        aliases.add(declaration);
        return isRelationalQuery(declaration.initializer, aliases);
      }
    }
    return false;
  }

  function checkRawQuery(node: ts.Node, query: string) {
    if (rawLibraryQuery.test(query) && rel(node.getSourceFile().fileName) !== sourceFilePath) {
      report(node, "raw Library query", "A Worlds dependency queries a Library table in raw SQL.");
    }
  }

  // These two image lifecycle installers register deferred maintenance callbacks
  // during barrel initialization. Registration itself does not run the sweep
  // or invalidation. Inspect the registry call and any eagerly evaluated
  // argument, but do not mistake the deferred callback body for a World read.
  // An actual direct reference/call from gameplay still follows the function
  // normally and is subject to the same Library table boundary.
  function visitMaintenanceRegistration(node: ts.CallExpression): boolean {
    const from = rel(node.getSourceFile().fileName);
    const registrations = new Map([
      ["server/images/identity-pack-maintenance.ts", "registerIdentityPackMaintenance"],
      ["server/images/reference-view-maintenance.ts", "registerReferenceViewMaintenance"],
    ]);
    const callee = node.expression;
    const callbackArg = node.arguments[0];
    if (!ts.isIdentifier(callee) || registrations.get(from) !== callee.text ||
      !callbackArg || !ts.isObjectLiteralExpression(callbackArg) || node.arguments.length !== 1) return false;
    const declaration = declarationOf(getSymbol(callee));
    if (!declaration || rel(declaration.getSourceFile().fileName) !== "server/images/asset-lifecycle-hooks.ts") return false;
    visit(callee);
    for (const property of callbackArg.properties) {
      // Only the actual registered callback slots are deferred. Computed keys,
      // spreads, arbitrary values and immediately evaluated expressions are not.
      if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) &&
        ["sweep", "invalidateForImages"].includes(property.name.text)) {
        const value = property.initializer;
        if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) continue;
        if (ts.isIdentifier(value)) {
          const target = declarationOf(getSymbol(value));
          if (target && (ts.isFunctionDeclaration(target) ||
            (ts.isVariableDeclaration(target) && target.initializer &&
              (ts.isArrowFunction(target.initializer) || ts.isFunctionExpression(target.initializer))))) {
            follow(value, getSymbol(value), false);
            continue;
          }
        }
      }
      visit(property);
    }
    return true;
  }

  function visit(node: ts.Node): void {
    if (seen.has(node) || ts.isTypeNode(node) || ts.isInterfaceDeclaration(node)
      || ts.isTypeAliasDeclaration(node)) return;
    seen.add(node);

    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (clause?.isTypeOnly) return;
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        if (!clause?.name && bindings.elements.length > 0 && bindings.elements.every((binding) => binding.isTypeOnly)) return;
        for (const binding of bindings.elements) {
          if (!binding.isTypeOnly) follow(binding, getSymbol(binding.name), false);
        }
      }
      inspectModule(node, node.moduleSpecifier, false);
      return;
    }
    if (ts.isImportEqualsDeclaration(node)) {
      if (!node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
        inspectModule(node, node.moduleReference.expression, true);
      }
      return;
    }
    if (ts.isExportDeclaration(node)) {
      if (!node.isTypeOnly && node.moduleSpecifier) {
        inspectModule(node, node.moduleSpecifier, node.exportClause === undefined);
        if (node.exportClause && ts.isNamedExports(node.exportClause)) {
          for (const element of node.exportClause.elements) {
            if (!element.isTypeOnly) follow(element, getSymbol(element.name));
          }
        }
      }
      return;
    }
    if (ts.isCallExpression(node)) {
      if (visitMaintenanceRegistration(node)) return;
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")) {
        inspectModule(node, node.arguments[0], true);
      } else if (ts.isPropertyAccessExpression(callee) && ["raw", "execute", "query"].includes(callee.name.text)) {
        const query = node.arguments[0];
        if (query && (ts.isStringLiteralLike(query) || ts.isTemplateExpression(query))) {
          checkRawQuery(node, query.getText());
        }
      }
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const access = ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression;
      const name = ts.isIdentifier(access) || ts.isStringLiteralLike(access) ? access.text : undefined;
      const receiver = node.expression;
      const receiverDeclaration = declarationOf(getSymbol(receiver));
      const relationalQuery = isRelationalQuery(receiver);
      const literalAccess = ts.isPropertyAccessExpression(node) || ts.isStringLiteralLike(access);
      if (relationalQuery && (!literalAccess || (name !== undefined && librarySymbols.has(name)))) {
        if (rel(node.getSourceFile().fileName) !== sourceFilePath) {
          report(node, literalAccess ? (name ?? "table") : "computed table", "A Worlds dependency uses a Library or uninspectable relational query.");
        }
      }
      if (receiverDeclaration && ts.isSourceFile(receiverDeclaration) && literalAccess) {
        const namespace = getSymbol(receiver);
        const exported = namespace && checker.getExportsOfModule(namespace).find((candidate) => candidate.getName() === name);
        const declaration = exported && (exported.flags & ts.SymbolFlags.Alias)
          ? checker.getAliasedSymbol(exported) : exported;
        follow(node, declaration ?? getSymbol(access));
      } else {
        visit(receiver);
        follow(node, getSymbol(access));
      }
      return;
    }
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer) {
      const moduleSymbol = getSymbol(node.initializer);
      const moduleSource = declarationOf(moduleSymbol);
      const relationalQuery = isRelationalQuery(node.initializer);
      if (moduleSymbol && moduleSource && ts.isSourceFile(moduleSource)) {
        const exports = checker.getExportsOfModule(moduleSymbol);
        for (const binding of node.name.elements) {
          const member = binding.propertyName ?? binding.name;
          if (!binding.dotDotDotToken && (ts.isIdentifier(member) || ts.isStringLiteralLike(member))) {
            const symbol = exports.find((candidate) => candidate.getName() === member.text);
            follow(binding, symbol && (symbol.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(symbol) : symbol);
          } else {
            visitExports(binding, moduleSource);
          }
        }
        return;
      }
      if (relationalQuery && rel(node.getSourceFile().fileName) !== sourceFilePath) {
        for (const binding of node.name.elements) {
          const member = binding.propertyName ?? binding.name;
          if (binding.dotDotDotToken || ts.isComputedPropertyName(member)) {
            report(binding, "computed table", "A Worlds dependency takes an uninspectable subset of the relational query API.");
          } else if ((ts.isIdentifier(member) || ts.isStringLiteralLike(member)) && librarySymbols.has(member.text)) {
            report(binding, member.text, "A Worlds dependency takes a Library relational query.");
          }
        }
      }
    }
    if (ts.isTaggedTemplateExpression(node)) checkRawQuery(node, node.template.getText());
    if (ts.isIdentifier(node)) follow(node, getSymbol(node));
    ts.forEachChild(node, visit);
  }

  for (const file of roots) {
    const source = program.getSourceFile(resolve(file));
    if (source) visit(source);
  }
  return findings.sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line);
}
