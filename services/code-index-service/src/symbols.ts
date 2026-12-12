import { createRequire } from "node:module";
import { posix } from "node:path";
import { Language, Parser } from "web-tree-sitter";
import type { Node } from "web-tree-sitter";
import type { SymbolDefinition, SymbolReference } from "./store.ts";

const require = createRequire(import.meta.url);
const functionNodes = new Set([
  "function_declaration", "function_expression", "generator_function_declaration",
  "generator_function", "arrow_function", "method_definition",
]);
const blockNodes = new Set(["statement_block", "catch_clause", "for_statement", "for_in_statement", "switch_body", "class_body"]);
const extensions = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
export const modulePath = (path: string) => path.replace(extensions, "");
const named = (node: Node) => node.namedChildren.filter((child): child is Node => child !== null);

interface Binding {
  symbol: string;
  source: string;
  sourceKind: SymbolReference["sourceKind"];
}

interface Scope {
  parent?: Scope;
  bindings: Map<string, Binding | null>;
  functionScope: boolean;
}

function names(pattern: Node | null): string[] {
  if (!pattern) return [];
  if (["identifier", "shorthand_property_identifier_pattern"].includes(pattern.type)) return [pattern.text];
  if (pattern.type === "pair_pattern") return names(pattern.childForFieldName("value"));
  if (["assignment_pattern", "object_assignment_pattern"].includes(pattern.type)) return names(pattern.childForFieldName("left"));
  if (["required_parameter", "optional_parameter"].includes(pattern.type)) {
    return names(pattern.childForFieldName("pattern") ?? pattern.childForFieldName("name"));
  }
  if (["object_pattern", "array_pattern", "rest_pattern", "formal_parameters"].includes(pattern.type)) {
    return pattern.namedChildren.flatMap(names);
  }
  return [];
}

function findBinding(scope: Scope | undefined, name: string): Binding | undefined {
  for (let current = scope; current; current = current.parent) {
    if (current.bindings.has(name)) return current.bindings.get(name) ?? undefined;
  }
}

function localize(module: string, file: string): Pick<Binding, "source" | "sourceKind"> | undefined {
  if (module.startsWith("./") || module.startsWith("../")) {
    const path = modulePath(posix.normalize(posix.join(posix.dirname(file), module)));
    if (path !== ".." && !path.startsWith("../")) return { source: path === "." ? "" : path, sourceKind: "file" };
  } else if (/^(?:@[\w.-]+\/)?[\w.-]+$/.test(module)) {
    return { source: module, sourceKind: "package" };
  }
}

function declared(node: Node): string[] {
  if (node.type === "lexical_declaration" || node.type === "variable_declaration") {
    return named(node).flatMap((value) => names(value.childForFieldName("name")));
  }
  const identifier = node.childForFieldName("name");
  return identifier ? [identifier.text] : [];
}

function analyze(root: Node, file: string, content: string) {
  const lines = content.split(/\r?\n/);
  const definitions: SymbolDefinition[] = [];
  const references: SymbolReference[] = [];
  const pendingCalls: { node: Node; scope: Scope }[] = [];
  const rootScope: Scope = { bindings: new Map(), functionScope: true };
  const stack: { node: Node; scope: Scope }[] = [{ node: root, scope: rootScope }];

  function location(node: Node) {
    const line = node.startPosition.row + 1;
    return { line, snippet: lines[line - 1]?.trim().slice(0, 250) ?? "" };
  }

  const topLevel = named(root);
  const declarations = new Map<string, Node>();
  for (const node of topLevel) {
    const declaration = node.type === "export_statement" ? node.childForFieldName("declaration") : node;
    if (declaration) for (const name of declared(declaration)) declarations.set(name, declaration);
  }
  function addDefinition(symbol: string, node: Node) {
    definitions.push({ symbol, endLine: node.endPosition.row + 1, ...location(node) });
  }
  for (const node of topLevel.filter(({ type }) => type === "export_statement")) {
    const declaration = node.childForFieldName("declaration");
    if (node.children.some((child) => child?.type === "default")) {
      const value = node.childForFieldName("value");
      addDefinition("default", declaration ?? (value?.type === "identifier" ? declarations.get(value.text) : value) ?? node);
    } else if (declaration) {
      for (const symbol of declared(declaration)) addDefinition(symbol, declaration);
    } else {
      const clause = named(node).find((child) => child.type === "export_clause");
      if (!clause) continue;
      const local = !node.childForFieldName("source");
      for (const item of named(clause)) {
        const original = item.childForFieldName("name");
        if (!original) continue;
        const symbol = item.childForFieldName("alias")?.text ?? original.text;
        addDefinition(symbol, (local ? declarations.get(original.text) : undefined) ?? node);
      }
    }
  }

  function importBindings(node: Node, scope: Scope): void {
    const literal = node.childForFieldName("source");
    const specifier = literal && !literal.text.includes("\\") && localize(literal.text.slice(1, -1), file);
    const clause = named(node).find((child) => child.type === "import_clause");
    if (!specifier || !clause) return;
    const add = (name: string, symbol: string, sourceNode: Node) => {
      const binding = { ...specifier, symbol };
      scope.bindings.set(name, binding);
      if (symbol !== "*") references.push({ ...binding, ...location(sourceNode), kind: "import" });
    };
    for (const child of named(clause)) {
      if (child.type === "identifier") add(child.text, "default", child);
      else if (child.type === "namespace_import" && child.firstNamedChild) {
        add(child.firstNamedChild.text, "*", child);
      } else if (child.type === "named_imports") {
        for (const item of named(child)) {
          const imported = item.childForFieldName("name")?.text;
          if (imported) add(item.childForFieldName("alias")?.text ?? imported, imported, item);
        }
      }
    }
  }

  while (stack.length) {
    const { node, scope: parent } = stack.pop()!;
    const functionScope = functionNodes.has(node.type);
    const scope: Scope = functionScope || blockNodes.has(node.type)
      ? { parent, bindings: new Map(), functionScope } : parent;
    if (functionScope) {
      const name = node.childForFieldName("name");
      if (name && node.type !== "method_definition") {
        scope.bindings.set(name.text, null);
        if (node.type.endsWith("_declaration")) parent.bindings.set(name.text, null);
      }
      for (const arg of names(node.childForFieldName("parameters") ?? node.childForFieldName("parameter"))) {
        scope.bindings.set(arg, null);
      }
    }
    if (node.type === "catch_clause") {
      for (const arg of names(node.childForFieldName("parameter"))) scope.bindings.set(arg, null);
    }
    if (node.type === "variable_declarator" || node.type === "class_declaration") {
      let owner = scope;
      if (node.parent?.type === "variable_declaration") {
        while (!owner.functionScope && owner.parent) owner = owner.parent;
      }
      for (const name of names(node.childForFieldName("name"))) owner.bindings.set(name, null);
    }
    if (node.type === "import_statement") importBindings(node, scope);
    if (node.type === "call_expression" || node.type === "new_expression") pendingCalls.push({ node, scope });
    for (const child of named(node).reverse()) stack.push({ node: child, scope });
  }

  for (const { node, scope } of pendingCalls) {
    const callee = node.childForFieldName("function") ?? node.childForFieldName("constructor");
    let binding: Binding | undefined;
    if (callee?.type === "identifier") binding = findBinding(scope, callee.text);
    else if (callee?.type === "member_expression") {
      const object = callee.childForFieldName("object");
      const property = callee.childForFieldName("property");
      const namespace = object?.type === "identifier" && findBinding(scope, object.text);
      if (namespace && namespace.symbol === "*" && property?.type === "property_identifier") {
        binding = { ...namespace, symbol: property.text };
      }
    }
    if (binding && binding.symbol !== "*") references.push({ ...binding, ...location(node), kind: "call" });
  }
  return { definitions, references };
}

export async function createSymbolIndexer() {
  await Parser.init();
  const [javascript, typescript, tsx] = await Promise.all(
    ["javascript", "typescript", "tsx"].map((name) =>
      Language.load(require.resolve("tree-sitter-wasms/out/tree-sitter-" + name + ".wasm"))),
  );
  const parser = new Parser();
  return {
    analyze(path: string, content: string) {
      if (!extensions.test(path)) return { definitions: [], references: [] };
      parser.setLanguage(/\.tsx$/i.test(path) ? tsx : /\.[cm]?ts$/i.test(path) ? typescript : javascript);
      const tree = parser.parse(content);
      if (!tree) throw new Error("无法解析 " + path);
      try {
        return analyze(tree.rootNode, path, content);
      } finally {
        tree.delete();
      }
    },
    close() { parser.delete(); },
  };
}
