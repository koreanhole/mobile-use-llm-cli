function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasType(node, target) {
  if (node.type === target) return true;
  if (Array.isArray(node.type) && node.type.includes(target)) return true;
  return false;
}

export function canUseStrictOutputSchema(schema) {
  if (!isPlainObject(schema)) return false;

  const visit = (node) => {
    if (!isPlainObject(node)) return true;

    if (hasType(node, "object") && !isPlainObject(node.properties) && node.additionalProperties !== false) {
      return false;
    }

    if (isPlainObject(node.properties)) {
      for (const propSchema of Object.values(node.properties)) {
        if (!visit(propSchema)) return false;
      }
    }

    for (const defKey of ["$defs", "definitions"]) {
      if (isPlainObject(node[defKey])) {
        for (const defSchema of Object.values(node[defKey])) {
          if (!visit(defSchema)) return false;
        }
      }
    }

    if (node.items !== undefined) {
      if (Array.isArray(node.items)) {
        for (const item of node.items) {
          if (!visit(item)) return false;
        }
      } else if (!visit(node.items)) {
        return false;
      }
    }

    for (const key of ["anyOf", "oneOf", "allOf"]) {
      if (Array.isArray(node[key])) {
        for (const branch of node[key]) {
          if (!visit(branch)) return false;
        }
      }
    }

    if (isPlainObject(node.additionalProperties) && !visit(node.additionalProperties)) {
      return false;
    }

    return true;
  };

  return visit(schema);
}

export function normalizeStrictSchema(schema) {
  const clone = structuredClone(schema);

  const visit = (node) => {
    if (!isPlainObject(node)) return;

    for (const defKey of ["$defs", "definitions"]) {
      if (isPlainObject(node[defKey])) {
        for (const defSchema of Object.values(node[defKey])) {
          visit(defSchema);
        }
      }
    }

    if (isPlainObject(node.properties)) {
      node.additionalProperties = false;
      node.required = Object.keys(node.properties);
      for (const propSchema of Object.values(node.properties)) {
        visit(propSchema);
      }
    }

    if (node.items !== undefined) {
      if (Array.isArray(node.items)) {
        for (const item of node.items) visit(item);
      } else {
        visit(node.items);
      }
    }

    for (const key of ["anyOf", "oneOf", "allOf"]) {
      if (Array.isArray(node[key])) {
        for (const branch of node[key]) visit(branch);
      }
    }

    if (isPlainObject(node.additionalProperties)) {
      visit(node.additionalProperties);
    }
  };

  visit(clone);
  return clone;
}

export function buildToolEnvelopeSchema(toolNames) {
  const nameSchema =
    Array.isArray(toolNames) && toolNames.length > 0
      ? { type: "string", enum: [...toolNames] }
      : { type: "string" };

  return {
    type: "object",
    properties: {
      content: {
        anyOf: [{ type: "string" }, { type: "null" }],
      },
      tool_calls: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: nameSchema,
            arguments_json: { type: "string" },
          },
          required: ["name", "arguments_json"],
          additionalProperties: false,
        },
      },
    },
    required: ["content", "tool_calls"],
    additionalProperties: false,
  };
}

function findBalancedJson(text) {
  for (let start = 0; start < text.length; start += 1) {
    const opener = text[start];
    if (opener !== "{" && opener !== "[") continue;

    const stack = [opener === "{" ? "}" : "]"];
    let inString = false;
    let escaped = false;

    for (let i = start + 1; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === "\"") {
          inString = false;
        }
        continue;
      }

      if (ch === "\"") {
        inString = true;
      } else if (ch === "{") {
        stack.push("}");
      } else if (ch === "[") {
        stack.push("]");
      } else if (ch === "}" || ch === "]") {
        if (stack[stack.length - 1] !== ch) break;
        stack.pop();
        if (stack.length === 0) {
          const candidate = text.slice(start, i + 1);
          try {
            JSON.parse(candidate);
            return candidate;
          } catch {
            break;
          }
        }
      }
    }
  }
  return null;
}

export function extractJsonText(raw) {
  if (typeof raw !== "string") {
    throw new Error("Expected JSON string response");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Empty JSON response");
  }

  try {
    JSON.parse(trimmed);
    return trimmed;
  } catch {
    // Try fenced code block or balanced JSON extraction below.
  }

  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch) {
    const inside = fenceMatch[1].trim();
    try {
      JSON.parse(inside);
      return inside;
    } catch {
      const nested = findBalancedJson(inside);
      if (nested) return nested;
    }
  }

  const balanced = findBalancedJson(trimmed);
  if (balanced) return balanced;

  throw new Error(`Could not extract valid JSON from response: ${trimmed.slice(0, 200)}`);
}
