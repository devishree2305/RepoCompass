"use strict";
/* eslint-disable @typescript-eslint/no-require-imports -- Traced Node worker asset. */

const { JAVA_LIMITS } = require("./java-parser-limits.cjs");
const isTrivia = node => node.type === "line_comment" || node.type === "block_comment";
const typeKinds = ["class_declaration", "interface_declaration"];
const callableKinds = ["method_declaration", "constructor_declaration"];
const evidenceKinds = new Set(["annotation", "marker_annotation", "field_declaration", "constant_declaration",
  "formal_parameter", "spread_parameter", "extends_interfaces", "type_parameter", "method_invocation", "assignment_expression"]);

/** Emit compact span-only evidence during the existing tree walk. No source execution or AST transfer. */
function springRecords(node, { check, field, child, span, emit, calls, stop }) {
  if (!evidenceKinds.has(node.type)) return;
  const ownerOf = kinds => {
    let current = node;
    while (current) {
      check();
      current = current.parent;
      if (current && kinds.includes(current.type)) return current;
    }
    return null;
  };
  const children = function* (parent) {
    if (!parent) return;
    for (let i = 0; i < parent.namedChildCount; i++) {
      check();
      const entry = parent.namedChild(i);
      if (!isTrivia(entry)) yield entry;
    }
  };
  const record = (kind, owner, parts, count = null, range = node) => {
    if (!owner || parts.some(part => part === undefined)) stop("unsupported_syntax");
    emit({ kind, span: span(range), owner: owner.startIndex, parts: parts.map(part => part === null ? null : span(part)), count });
  };
  if (node.type === "annotation" || node.type === "marker_annotation") {
    check();
    const modifiers = node.parent;
    check();
    const owner = modifiers?.type === "modifiers" ? modifiers.parent : null;
    if (owner && [...typeKinds, ...callableKinds].includes(owner.type)) {
      record("annotation", owner, [field(node, "name") ?? undefined, field(node, "arguments")]);
    }
  } else if (node.type === "field_declaration" || node.type === "constant_declaration") {
    const owner = ownerOf(typeKinds);
    const type = field(node, "type");
    for (const variable of children(node)) {
      if (variable.type === "variable_declarator") record("field", owner, [field(variable, "name") ?? undefined, type ?? undefined]);
    }
  } else if (node.type === "formal_parameter" || node.type === "spread_parameter") {
    const owner = ownerOf(callableKinds);
    check();
    if (owner?.type === "constructor_declaration" && node.parent?.type === "formal_parameters") {
      const variable = node.type === "spread_parameter" ? child(node, ["variable_declarator"]) : null;
      const name = field(variable ?? node, "name");
      const type = field(node, "type") ?? (variable ? child(node, ["type_identifier", "scoped_type_identifier", "generic_type", "array_type", "integral_type", "floating_point_type", "boolean_type"]) : null);
      record("parameter", owner, [name ?? undefined, type ?? undefined]);
    }
  } else if (node.type === "extends_interfaces") {
    const owner = ownerOf(["interface_declaration"]);
    for (const base of children(child(node, ["type_list"]))) {
      const name = base.type === "generic_type" ? child(base, ["type_identifier", "scoped_type_identifier"]) : base;
      record("base", owner, [name ?? undefined], null, base);
    }
  } else if (node.type === "type_parameter") {
    const owner = ownerOf([...typeKinds, ...callableKinds]);
    record("shadow", owner, [child(node, ["type_identifier"]) ?? undefined]);
  } else if (node.type === "method_invocation" || node.type === "assignment_expression") {
    const owner = ownerOf(callableKinds);
    if (!owner) return;
    const body = field(owner, "body");
    if (!body || node.startIndex < body.startIndex || node.endIndex > body.endIndex) return;
    if (node.type === "assignment_expression") {
      if (owner.type === "constructor_declaration") record("assignment", owner,
        [field(node, "left") ?? undefined, field(node, "right") ?? undefined, field(node, "operator") ?? undefined]);
      return;
    }
    const previous = calls.get(owner.startIndex) ?? 0;
    if (previous >= JAVA_LIMITS.callSites) stop();
    calls.set(owner.startIndex, previous + 1);
    const args = field(node, "arguments");
    let count = 0;
    for (const argument of children(args)) { void argument; count++; }
    record("call", owner, [field(node, "name") ?? undefined, field(node, "object"), args ?? undefined], count);
  }
}

module.exports = { springRecords };
