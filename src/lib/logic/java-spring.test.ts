import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { LOGIC_LIMITS, LOGIC_SCHEMA_VERSION, type LogicFileIdentity, type LogicRange } from "./contracts";
import { parseJavaRaw } from "./java-parser-client.cjs";
import { JAVA_LIMITS } from "./java-parser-limits.cjs";
import { extractSpringEvidence, JAVA_SPRING_EXTRACTOR_VERSION, normalizeSpringEvidence } from "./java-spring";
import { LogicSourceIndex } from "./source-ranges";

const mvc = "org.springframework.web.bind.annotation.";
const stereotype = "org.springframework.stereotype.";
const imports = (...names: string[]) => names.map(name => `import ${name};`).join("\n");
function identity(source: string): LogicFileIdentity {
  return { repositoryId: "repo", snapshotId: "snapshot", logicRunId: "run", fileId: "file", relativePath: "demo/A.java",
    language: "java", schemaVersion: LOGIC_SCHEMA_VERSION, extractorVersion: JAVA_SPRING_EXTRACTOR_VERSION,
    contentSha256: createHash("sha256").update(source).digest("hex") };
}
const extract = (source: string) => extractSpringEvidence(identity(source), source);
const text = (source: string, range: LogicRange | null) => range && source.slice(range.start.offset, range.end.offset);

describe("bounded Spring Boot source evidence", () => {
  it("retains a conventional controller, service and repository declaration chain without resolving calls", async () => {
    const source = imports(mvc + "RestController", mvc + "RequestMapping", mvc + "GetMapping", stereotype + "Service",
      "org.springframework.data.jpa.repository.JpaRepository") + `
      @RestController @RequestMapping("/users") class UserController {
        private final UserService service;
        UserController(UserService service){this.service=service;}
        @GetMapping(path="/email") Object find(String email){return this.service.find(email);}
      }
      @Service class UserService {
        private final UserRepository repo;
        UserService(UserRepository repo){this.repo=repo;}
        Object find(String email){return repo.findByEmail(email);}
      }
      interface UserRepository extends JpaRepository<User, Long> { Object findByEmail(String email); }`;
    const result = await extract(source);
    expect(result.reasons).toEqual([]);
    const roles = result.evidence.filter(item => item.kind === "annotation" || item.kind === "base").map(item => item.role).filter(Boolean);
    expect(roles).toEqual(["rest_controller", "service", "spring_data_repository"]);
    expect(result.endpoints).toHaveLength(1);
    expect(result.endpoints[0]).toMatchObject({ path: "/users/email", httpMethod: "GET" });
    expect(result.endpoints[0].pathRanges.map(range => text(source, range))).toEqual(['"/users"', '"/email"']);
    const fields = result.evidence.filter(item => item.kind === "field");
    expect(fields.map(item => [text(source, item.name), item.type.text])).toEqual([["service", "UserService"], ["repo", "UserRepository"]]);
    // These local type spellings do not establish explicit import/FQN identity.
    expect(fields.every(item => item.type.qualifiedName === null)).toBe(true);
    const params = result.evidence.filter(item => item.kind === "parameter");
    expect(params.map(item => text(source, item.name))).toEqual(["service", "repo"]);
    const assignments = result.evidence.filter(item => item.kind === "assignment");
    expect(assignments.map(item => [text(source, item.left), text(source, item.operator), text(source, item.right)]))
      .toEqual([["this.service", "=", "service"], ["this.repo", "=", "repo"]]);
    const calls = result.evidence.filter(item => item.kind === "call");
    expect(calls.map(item => [text(source, item.receiver), text(source, item.name), item.argumentCount, item.resolution]))
      .toEqual([["this.service", "find", 1, "unresolved"], ["repo", "findByEmail", 1, "unresolved"]]);
    expect(calls.map(item => item.receiverFieldEvidenceId)).toEqual([fields[0].id, null]);
    for (const call of calls) expect(result.declarations.find(item => item.id === call.ownerId)?.definition?.name).toBe("find");
    expect(result.declarations.find(item => item.definition?.name === "findByEmail")?.body).toBeNull();
  });

  it("retains explicit imported field types, multiple declarators and FQN stereotypes", async () => {
    const source = `import demo.Worker; @${stereotype}Component class A { Worker a,b; A(Worker a){this.a=a;} }
      @${stereotype}Repository class B {}`;
    const result = await extract(source);
    expect(result.evidence.filter(item => item.kind === "annotation").map(item => [item.role, item.name.identity]))
      .toEqual([["component", "qualified"], ["repository", "qualified"]]);
    const fields = result.evidence.filter(item => item.kind === "field");
    expect(fields.map(item => text(source, item.name))).toEqual(["a", "b"]);
    expect(fields[0].type).toMatchObject({ identity: "explicit_import", qualifiedName: "demo.Worker" });
    expect(fields[0].type.importRanges.map(range => text(source, range))).toEqual(["import demo.Worker;"]);
    expect(new Set(fields.map(item => item.id)).size).toBe(2);
  });

  it.each(["Get", "Post", "Put", "Patch", "Delete"])("extracts a qualified %sMapping on an MVC controller", async verb => {
    const source = `@${stereotype}Controller @${mvc}RequestMapping(value="/api/") class A { @${mvc}${verb}Mapping("/v") void f(){} }`;
    const result = await extract(source);
    expect(result.endpoints).toEqual([expect.objectContaining({ path: "/api/v", httpMethod: verb.toUpperCase() })]);
  });

  it("supports a single explicit RequestMethod and preserves its import and argument range", async () => {
    const source = imports(mvc + "RestController", mvc + "RequestMapping", mvc + "RequestMethod") +
      '\n@RestController class A { @RequestMapping(method=RequestMethod.POST, path="/new") void f(){} @RequestMapping void all(){} }';
    const result = await extract(source);
    expect(result.endpoints.map(item => [item.path, item.httpMethod])).toEqual([["/new", "POST"], ["", null]]);
    const annotation = result.evidence.find(item => item.kind === "annotation" && item.mapping?.httpMethod === "POST");
    expect(annotation).toMatchObject({ mapping: { httpMethodType: { qualifiedName: mvc + "RequestMethod", identity: "explicit_import" } } });
    if (annotation?.kind === "annotation") expect(text(source, annotation.mapping!.httpMethodRange)).toBe("RequestMethod.POST");
  });

  it.each(["", "import other.RestController;", `import ${mvc}*;`, `import ${mvc}RestController; import other.RestController;`])(
    "does not classify a name-only or ambiguous stereotype with imports %s", async prefix => {
      const source = `${prefix} @RestController class A { @${mvc}GetMapping("/x") void f(){} }`;
      const result = await extract(source);
      expect(result.endpoints).toEqual([]);
      expect(result.reasons).toContain("unverified_annotation");
      expect(result.evidence.find(item => item.kind === "annotation")).toMatchObject({ role: null });
    });

  it.each(["import other./*trivia*/RestController;", "import other . RestController;", "import static other.Nested.RestController;"])(
    "does not verify a Spring name when a noncanonical import can conflict: %s", async conflict => {
      const source = `import ${mvc}RestController; ${conflict} @RestController class A { @${mvc}GetMapping("/x") void f(){} }`;
      const result = await extract(source);
      expect(result.endpoints).toEqual([]);
      const annotation = result.evidence.find(item => item.kind === "annotation");
      expect(annotation).toMatchObject({ role: null, name: { identity: "ambiguous", qualifiedName: null } });
      if (annotation?.kind === "annotation") expect(annotation.name.importRanges.map(range => text(source, range))).toEqual([
        `import ${mvc}RestController;`, conflict,
      ]);
    });

  it("does not verify an enum member expression when a field can shadow its type name", async () => {
    const source = `import ${mvc}RequestMethod; @${mvc}RestController class A { static Object RequestMethod; @${mvc}RequestMapping(path="/x", method=RequestMethod.GET) void f(){} }`;
    const result = await extract(source);
    expect(result.endpoints).toEqual([]);
    expect(result.evidence.find(item => item.kind === "annotation" && item.mapping)).toMatchObject({ mapping: {
      reason: "unresolved_http_method", httpMethodType: { identity: "ambiguous", qualifiedName: null },
    } });
  });

  it("does not treat an unrelated mapping or repository base as Spring evidence", async () => {
    const source = `import other.GetMapping; import other.JpaRepository; @${mvc}RestController class A { @GetMapping("/x") void f(){} } interface R extends JpaRepository<A,Long>{}`;
    const result = await extract(source);
    expect(result.endpoints).toEqual([]);
    expect(result.evidence.find(item => item.kind === "base")).toMatchObject({ role: null, name: { qualifiedName: "other.JpaRepository" } });
  });

  it("treats declared names/type parameters as possible lexical shadowing", async () => {
    const source = `import ${mvc}RestController; @RestController class A<RestController> { @${mvc}GetMapping void f(){} }`;
    const result = await extract(source);
    expect(result.endpoints).toEqual([]);
    expect(result.evidence.find(item => item.kind === "annotation")).toMatchObject({ role: null, name: { identity: "ambiguous" } });
  });

  it.each(['"${prefix}/x"', 'PATH', 'path={"/a","/b"}', 'path="/x", produces="text/plain"', '"/a" + "/b"', '"/users/{id}"', '"/**"'])(
    "retains unresolved mapping arguments %s without inventing a route", async args => {
      const source = `@${mvc}RestController class A { @${mvc}GetMapping(${args}) void f(){} }`;
      const result = await extract(source);
      expect(result.endpoints).toEqual([]);
      expect(result.reasons).toContain("unsupported_mapping");
      const annotation = result.evidence.find(item => item.kind === "annotation" && item.mapping);
      expect(annotation).toMatchObject({ mapping: { status: "unresolved", path: null } });
      if (args === "PATH") expect(annotation).toMatchObject({ mapping: { reason: "unresolved_constant" } });
      if (annotation?.kind === "annotation") expect(text(source, annotation.arguments)).toBe(`(${args})`);
    });

  it("defers custom composed annotations, multiple mappings and class HTTP constraints", async () => {
    const source = `@${mvc}RestController class A { @Custom @${mvc}GetMapping("/a") void a(){} @${mvc}GetMapping("/x") @${mvc}PostMapping("/y") void b(){} }
      @${mvc}RestController @${mvc}RequestMapping(method=${mvc}RequestMethod.GET) class B { @${mvc}GetMapping void f(){} }`;
    const result = await extract(source);
    expect(result.endpoints).toEqual([]);
    expect(result.reasons).toEqual(expect.arrayContaining(["unverified_annotation", "ambiguous_mapping", "unsupported_mapping"]));
  });

  it("leaves a same-name RequestMethod without explicit import unresolved", async () => {
    const source = `@${mvc}RestController class A { @${mvc}RequestMapping(path="/x", method=RequestMethod.GET) void f(){} }`;
    const result = await extract(source);
    expect(result.endpoints).toEqual([]);
    expect(result.evidence.find(item => item.kind === "annotation" && item.mapping)).toMatchObject({ mapping: { reason: "unresolved_http_method" } });
  });

  it("retains chained, implicit, overloaded and shadowable calls only as syntactic evidence", async () => {
    const source = `@${stereotype}Service class A { Worker worker; void f(Worker worker){worker.find(1).orElseThrow(); find(); this.worker.find(2);} void find(){} void find(int n){} }`;
    const result = await extract(source);
    const calls = result.evidence.filter(item => item.kind === "call");
    expect(calls.map(item => [text(source, item.receiver), text(source, item.name), item.argumentCount])).toEqual([
      ["worker.find(1)", "orElseThrow", 0], ["worker", "find", 1], [null, "find", 0], ["this.worker", "find", 1],
    ]);
    expect(calls.every(item => item.resolution === "unresolved")).toBe(true);
  });

  it("excludes anonymous and lambda scopes and leaves nested type coverage explicit", async () => {
    const source = `@${stereotype}Service class A { void f(){Runnable r=()->hidden(); Object o=new Object(){void f(){hidden();}}; visible();} }`;
    const result = await extract(source);
    expect(result.reasons).toContain("unsupported_syntax");
    expect(result.evidence.filter(item => item.kind === "call").map(item => text(source, item.name))).toEqual(["visible"]);
    expect(await extract("class A { class B {} }")).toMatchObject({ coverage: "unsupported", reasons: ["unsupported_syntax"] });
  });

  it.each(["\n", "\r\n", "\r"])("preserves exact BOM/Unicode/newline evidence %j", async newline => {
    const source = `\uFEFF/* é😀 */${newline}@${mvc}RestController class A {${newline}@${mvc}GetMapping("/café😀") void f(){service.café("😀", /*c*/ 1);}${newline}}`;
    const result = await extract(source);
    expect(result.endpoints[0].path).toBe("/café😀");
    expect(result.endpoints[0].pathRanges.map(range => text(source, range))).toEqual(['"/café😀"']);
    const call = result.evidence.find(item => item.kind === "call")!;
    expect(call.kind === "call" && text(source, call.name)).toBe("café");
    expect(call.kind === "call" && call.argumentCount).toBe(2);
    const index = new LogicSourceIndex(source);
    for (const item of result.evidence) index.validate(item.range);
    for (const span of result.endpoints[0].pathRanges) index.validate(span);
    expect(call.range.start.line).toBe(3);
  });

  it("uses deterministic scoped evidence IDs and pins identity before awaiting", async () => {
    const source = `@${mvc}RestController class A { @${mvc}GetMapping void f(){x();} }`;
    const file = identity(source);
    const pending = extractSpringEvidence(file, source);
    file.snapshotId = "changed";
    file.extractorVersion = "changed";
    const first = await pending;
    const second = await extractSpringEvidence({ ...identity(source), fileId: "retry", logicRunId: "retry" }, source);
    expect(first.evidence).toEqual(second.evidence);
    expect(first.declarations).toEqual(second.declarations);
    expect(first.endpoints).toEqual(second.endpoints);
    expect(first.file?.snapshotId).toBe("snapshot");
    const changed = await extractSpringEvidence({ ...identity(source), snapshotId: "other" }, source);
    expect(changed.evidence[0].id).not.toBe(first.evidence[0].id);
  });

  it("rejects malformed text, ambiguous lone CR, Unicode escapes and invalid semantic ranges", async () => {
    expect(await extract("class A { void f( { x(); }")).toMatchObject({ coverage: "unsupported", reasons: ["syntax_error"], evidence: [] });
    expect(await extract("class A { // é😀\rvoid f(){}\n}")).toMatchObject({ reasons: ["unsupported_syntax"], evidence: [] });
    expect(await extract('class A { String s="\\u0061"; }')).toMatchObject({ reasons: ["unsupported_syntax"], evidence: [] });
    const source = 'class A { void f(){x("😀");} }';
    const raw = await parseJavaRaw(source, { mode: "spring" }) as { evidence: { parts: unknown[] }[] };
    raw.evidence[0].parts[0] = [source.indexOf("😀") + 1, source.indexOf("😀") + 2];
    expect(normalizeSpringEvidence(raw, identity(source), source, 1)).toMatchObject({ reasons: ["invalid_source_range"], evidence: [] });
  });

  it("enforces call count, input, output, deadline and cancellation ceilings", async () => {
    expect(JAVA_LIMITS.callSites).toBe(LOGIC_LIMITS.callSitesPerFunction);
    const many = (count: number) => `class A { void f(){${"x();".repeat(count)}} }`;
    expect((await extract(many(25))).evidence.filter(item => item.kind === "call")).toHaveLength(25);
    expect(await extract(many(26))).toMatchObject({ reasons: ["resource_limit"], evidence: [] });
    expect(await extract("é".repeat(LOGIC_LIMITS.sourceBytesPerFile / 2 + 1))).toMatchObject({ reasons: ["resource_limit"] });
    const wide = `class A { ${Array.from({ length: 500 }, (_, i) => `S x${i};`).join("")} }`;
    expect(await extract(wide)).toMatchObject({ reasons: ["resource_limit"], evidence: [] });
    const source = many(1);
    const controller = new AbortController();
    controller.abort();
    expect(await extractSpringEvidence(identity(source), source, { signal: controller.signal })).toMatchObject({ reasons: ["parser_cancelled"] });
    expect(await extractSpringEvidence(identity(source), source, { timeoutMs: 1 })).toMatchObject({ reasons: ["parser_timeout"] });
    expect((await extract(source)).coverage).toBe("complete");
  });
});
