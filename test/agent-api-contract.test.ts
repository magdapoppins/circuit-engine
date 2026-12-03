import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const routesRoot = fileURLToPath(new URL("../src/app/api/v1/", import.meta.url));
const spec = JSON.parse(readFileSync(new URL("../public/openapi.json", import.meta.url), "utf8"));

// Include OpenAPI's TRACE so an extra TRACE operation in the spec is caught, even though Next does not dispatch it.
const httpMethods = new Set(["GET", "PUT", "POST", "DELETE", "OPTIONS", "HEAD", "PATCH", "TRACE"]);
const pathItemFields = new Set(["summary", "description", "parameters", "servers"]);

function routeFiles(dir: string): string[][] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory() && !entry.name.startsWith("_")) {
      return routeFiles(join(dir, entry.name)).map((path) => [entry.name, ...path]);
    }
    return entry.isFile() && /^route\.(?:[jt]sx?)$/.test(entry.name) ? [[entry.name]] : [];
  });
}

function openApiPath(segments: string[]): string {
  const urlSegments = segments.filter((segment) => !/^\(.+\)$/.test(segment)).map((segment) => {
    if (!segment.startsWith("[")) return segment;
    // OpenAPI has no Next-style optional or greedy path segment. Make such a route a deliberate contract change.
    const dynamic = /^\[([^.[\]]+)\]$/.exec(segment);
    if (!dynamic) throw new Error(`Unsupported dynamic route segment: ${segment}`);
    return `{${dynamic[1]}}`;
  });
  return ["/api/v1", ...urlSegments].join("/");
}

function exportedMethods(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const names = new Set<string>();
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
      const clause = statement.exportClause;
      if (!clause) throw new Error(`${file}: re-export route methods by name so their contract is explicit`);
      if (ts.isNamedExports(clause)) {
        for (const element of clause.elements) if (!element.isTypeOnly) names.add(element.name.text);
      }
    }
    const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
    if (!modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword) ||
        modifiers.some(({ kind }) => kind === ts.SyntaxKind.DefaultKeyword || kind === ts.SyntaxKind.DeclareKeyword)) continue;
    if (ts.isFunctionDeclaration(statement) && statement.body && statement.name) names.add(statement.name.text);
    if (ts.isVariableStatement(statement)) {
      for (const binding of statement.declarationList.declarations) {
        if (binding.initializer && ts.isIdentifier(binding.name)) names.add(binding.name.text);
      }
    }
  }
  return [...names].filter((name) => httpMethods.has(name)).map((name) => name.toLowerCase());
}

const implemented = routeFiles(routesRoot).map((parts) => {
  const file = join(routesRoot, ...parts);
  return { path: openApiPath(parts.slice(0, -1)), methods: exportedMethods(file, readFileSync(file, "utf8")).sort() };
});

describe("public v1 OpenAPI contract", () => {
  it("uses OpenAPI 3.1 and the serving origin", () => {
    expect(spec.openapi).toMatch(/^3\.1\.\d+$/);
    expect(spec.servers).toEqual([{ url: "/" }]);
  });

  it("matches exactly the explicitly exported route operations", () => {
    const documented = Object.keys(spec.paths).map((path) => {
      const keys = Object.keys(spec.paths[path]);
      const methods = keys.filter((key) => httpMethods.has(key.toUpperCase()) && key === key.toLowerCase());
      expect(keys.filter((key) => !methods.includes(key) && !pathItemFields.has(key) && !key.startsWith("x-")), path).toEqual([]);
      return { path, methods: methods.sort() };
    });
    const byPath = (a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path);
    expect(implemented.length).toBeGreaterThan(0);
    expect(documented.sort(byPath)).toEqual(implemented.sort(byPath));
  });

  it("documents stored research, prompts and package reads with their own auth and errors", () => {
    const llms = readFileSync(new URL("../public/llms.txt", import.meta.url), "utf8");
    const root = "/api/v1/parts/{mpn}";
    const customerKey = { CustomerKey: [] };
    expect(spec.components.securitySchemes.CustomerKey).toMatchObject({ type: "apiKey", in: "header", name: "x-api-key" });
    for (const [route, security, statuses, schema] of [
      ["research", [customerKey, {}], ["200", "401", "404", "500"], "PartResearch"],
      ["prompt", [customerKey, {}], ["200", "400", "401", "404", "500"], "PartPrompt"],
      ["atopile-package", [customerKey], ["200", "401", "403", "404", "500"], "PartAtopilePackage"],
    ] as const) {
      const path = `${root}/${route}`;
      expect(llms).toContain(`GET ${path}`);
      const operation = spec.paths[path].get;
      expect(operation.security, path).toEqual(security);
      expect(Object.keys(operation.responses), path).toEqual(statuses);
      expect(operation.responses[200].headers["Cache-Control"].schema.const).toBe("private, no-store");
      expect(operation.responses[200].content["application/json"].schema).toEqual({ $ref: `#/components/schemas/${schema}` });
    }
  });

  it("pins the research evidence, prompt target enum and package file map", () => {
    const { PartResearch, PartPromptTarget, PartPrompt, PartAtopilePackage } = spec.components.schemas;
    expect(PartResearch.properties.facts.items.$ref).toBe("#/components/schemas/ResearchFact");
    expect(PartResearch.properties.selected_address.anyOf).toContainEqual({ type: "null" });
    expect(PartResearch.properties.bus_advisory.$ref).toBe("#/components/schemas/ResearchBusAdvisory");
    expect(PartResearch.required).not.toContain("bus_advisory");

    const prompt = spec.paths["/api/v1/parts/{mpn}/prompt"].get;
    const target = { $ref: "#/components/schemas/PartPromptTarget" };
    expect(prompt.parameters).toEqual([{ name: "target", in: "query", required: false, schema: { ...target, default: "claude-code" } }]);
    expect(PartPromptTarget).toEqual({ type: "string", enum: ["claude-code", "atopile"] });
    expect(PartPrompt.properties.target).toEqual(target);

    expect(PartAtopilePackage.required).toEqual(["files"]);
    expect(Object.keys(PartAtopilePackage.properties)).toEqual(["files"]);
    expect(PartAtopilePackage.properties.files).toMatchObject({ type: "object", additionalProperties: { type: "string" } });
    expect(PartAtopilePackage.properties.files.description).toMatch(/check-receipt\.json.*SHA-256/);
  });

  it("resolves all references within the downloadable document", () => {
    function checkRefs(value: unknown) {
      if (!value || typeof value !== "object") return;
      for (const [key, child] of Object.entries(value)) {
        if (key === "$ref" && typeof child === "string") {
          expect(child).toMatch(/^#\//);
          const target = child.slice(2).split("/").reduce((node, token) => node?.[token.replaceAll("~1", "/").replaceAll("~0", "~")], spec);
          expect(target, child).toBeDefined();
        } else {
          checkRefs(child);
        }
      }
    }
    checkRefs(spec);
  });

  it("declares exactly the required path parameters for each operation", () => {
    for (const { path, methods } of implemented) {
      const names = [...path.matchAll(/\{([^}]+)\}/g)].map(([, name]) => name).sort();
      const item = spec.paths[path];
      expect(item, path).toBeDefined();
      expect(item.servers, path).toBeUndefined();
      for (const method of methods) {
        const label = `${method.toUpperCase()} ${path}`;
        const operation = item[method];
        expect(operation, label).toBeDefined();
        expect(operation.servers, label).toBeUndefined();
        const params = [...(item.parameters ?? []), ...(operation.parameters ?? [])]
          .filter((parameter) => parameter.in === "path");
        expect(params.map((parameter) => parameter.name).sort(), label).toEqual(names);
        for (const parameter of params) expect(parameter.required, label).toBe(true);
      }
    }
  });
});
