export class JsonExtractionError extends SyntaxError {
  rawText: string;

  constructor(message: string, rawText: string) {
    super(message);
    this.name = "JsonExtractionError";
    this.rawText = rawText;
  }
}

export type ParsedJsonResponse = {
  value: unknown;
  repaired: boolean;
};

function tryParseJson(text: string): unknown | null {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function stripCodeFence(text: string): string | null {
  const fencedMatch = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fencedMatch?.[1]?.trim() ?? null;
}

function containsExtraJsonStart(text: string): boolean {
  let inString = false;
  let escaped = false;

  for (const character of text) {
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === "\"") {
        inString = false;
      }
      continue;
    }

    if (character === "\"") {
      inString = true;
      continue;
    }

    if (character === "{" || character === "[") {
      return true;
    }
  }

  return false;
}

function extractBalancedJsonSegment(text: string): string | null {
  const startIndex = text.search(/[\[{]/);
  if (startIndex === -1) {
    return null;
  }

  const openingCharacter = text[startIndex];
  const closingCharacter = openingCharacter === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = startIndex; index < text.length; index += 1) {
    const character = text[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === "\"") {
        inString = false;
      }
      continue;
    }

    if (character === "\"") {
      inString = true;
      continue;
    }

    if (character === openingCharacter) {
      depth += 1;
      continue;
    }

    if (character === closingCharacter) {
      depth -= 1;
      if (depth === 0) {
        const candidate = text.slice(startIndex, index + 1);
        const leading = text.slice(0, startIndex).trim();
        const trailing = text.slice(index + 1).trim();

        if (containsExtraJsonStart(leading) || containsExtraJsonStart(trailing)) {
          return null;
        }

        return candidate;
      }
    }
  }

  return null;
}

// Repairs common single-token JSON syntax slips outside string literals:
// - an object property key missing its opening quote (e.g. `expectedFitNotes": "..."`)
// - a bare identifier object key (e.g. `expectedFitNotes: "..."`)
// - a trailing comma right before `}` or `]`
function repairJsonSyntax(text: string): string {
  const containers: Array<"{" | "["> = [];
  let out = "";
  let index = 0;

  while (index < text.length) {
    const ch = text[index]!;

    if (ch === "\"") {
      let end = index + 1;
      let escaped = false;
      while (end < text.length) {
        const current = text[end]!;
        if (escaped) {
          escaped = false;
        } else if (current === "\\") {
          escaped = true;
        } else if (current === "\"") {
          end += 1;
          break;
        }
        end += 1;
      }
      out += text.slice(index, end);
      index = end;
      continue;
    }

    if (ch === "{") {
      containers.push("{");
      out += ch;
      index += 1;
    } else if (ch === "[") {
      containers.push("[");
      out += ch;
      index += 1;
      continue;
    } else if (ch === "}" || ch === "]") {
      containers.pop();
      out = out.replace(/,(\s*)$/, "$1") + ch;
      index += 1;
      continue;
    } else if (ch === ",") {
      out += ch;
      index += 1;
    } else {
      out += ch;
      index += 1;
      continue;
    }

    if (containers[containers.length - 1] === "{") {
      const whitespaceMatch = text.slice(index).match(/^\s*/);
      const ws = whitespaceMatch?.[0] ?? "";
      out += ws;
      index += ws.length;

      const remainder = text.slice(index);
      const halfQuotedKey = remainder.match(/^([A-Za-z_$][A-Za-z0-9_$]*)"(\s*:)/);
      if (halfQuotedKey) {
        out += `"${halfQuotedKey[1]}"${halfQuotedKey[2]}`;
        index += halfQuotedKey[0].length;
        continue;
      }

      const bareKey = remainder.match(/^([A-Za-z_$][A-Za-z0-9_$]*)(\s*:)/);
      if (bareKey) {
        out += `"${bareKey[1]}"${bareKey[2]}`;
        index += bareKey[0].length;
        continue;
      }
    }
  }

  return out;
}

export function parseJsonResponse(text: string): ParsedJsonResponse {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new JsonExtractionError("Model returned an empty JSON response.", text);
  }

  const strict = tryParseJson(trimmed);
  if (strict !== null) {
    return { value: strict, repaired: false };
  }

  const unfenced = stripCodeFence(trimmed);
  if (unfenced) {
    const parsedFence = tryParseJson(unfenced) ?? tryParseJson(repairJsonSyntax(unfenced));
    if (parsedFence !== null) {
      return { value: parsedFence, repaired: true };
    }
  }

  const repairedTrimmed = tryParseJson(repairJsonSyntax(trimmed));
  if (repairedTrimmed !== null) {
    return { value: repairedTrimmed, repaired: true };
  }

  const extractedSegment = extractBalancedJsonSegment(trimmed);
  if (extractedSegment) {
    const extracted = tryParseJson(extractedSegment) ?? tryParseJson(repairJsonSyntax(extractedSegment));
    if (extracted !== null) {
      return { value: extracted, repaired: true };
    }
  }

  throw new JsonExtractionError("Could not recover a single valid JSON object or array from the model response.", text);
}

export function isJsonExtractionError(error: unknown): error is JsonExtractionError {
  return error instanceof JsonExtractionError;
}
