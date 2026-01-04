// src/llm-local.ts
// Local CLI Provider - Executes claude/gemini/codex CLI for LLM operations
// Zero API cost when using local CLI tools with existing quotas

import { execFile as execFileCb, spawn, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { warn, log } from "./utils.js";

const execFile = promisify(execFileCb);

// ============================================================================
// TYPES
// ============================================================================

export type LocalCli = "claude" | "gemini" | "codex";

export interface LocalCliConfig {
  /** Which CLI to use (claude, gemini, codex) */
  cli: LocalCli;
  /** Timeout in milliseconds (default: 120000 = 2 minutes) */
  timeout?: number;
  /** Maximum buffer size in bytes (default: 10MB) */
  maxBuffer?: number;
}

export interface LocalCliResult<T> {
  object: T;
  cli: LocalCli;
  durationMs: number;
}

// ============================================================================
// CLI AVAILABILITY CHECKS
// ============================================================================

const CLI_AVAILABILITY_CACHE = new Map<LocalCli, boolean>();

/**
 * Check if a CLI tool is available on the system.
 * Results are cached for performance.
 */
export function isLocalCliAvailable(cli: LocalCli): boolean {
  if (CLI_AVAILABILITY_CACHE.has(cli)) {
    return CLI_AVAILABILITY_CACHE.get(cli)!;
  }

  try {
    const result = spawnSync("which", [cli], {
      stdio: "pipe",
      timeout: 5000,
      encoding: "utf-8",
    });

    const available = result.status === 0 && result.stdout?.trim().length > 0;
    CLI_AVAILABILITY_CACHE.set(cli, available);
    return available;
  } catch {
    CLI_AVAILABILITY_CACHE.set(cli, false);
    return false;
  }
}

/**
 * Get all available local CLI tools.
 */
export function getAvailableLocalClis(): LocalCli[] {
  const clis: LocalCli[] = ["claude", "gemini", "codex"];
  return clis.filter(isLocalCliAvailable);
}

/**
 * Clear the CLI availability cache (useful for testing).
 */
export function clearLocalCliCache(): void {
  CLI_AVAILABILITY_CACHE.clear();
}

// ============================================================================
// JSON EXTRACTION
// ============================================================================

/**
 * Extract JSON from CLI output that may contain extra text/warnings.
 * Based on parseCassJsonOutput pattern but simplified for structured output.
 */
function extractJsonFromOutput(stdout: string): unknown {
  // 1) Happy path: pure JSON
  try {
    return JSON.parse(stdout);
  } catch {
    // Continue to fallback strategies
  }

  // 2) Strip ANSI codes first
  const cleaned = stdout.replace(/\x1b\[[0-9;]*m/g, "");

  // 3) Try to find JSON object/array boundaries
  const jsonMatch = cleaned.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
  if (jsonMatch) {
    try {
      return JSON.parse(jsonMatch[1]);
    } catch {
      // Continue
    }
  }

  // 4) Look for ```json code blocks
  const codeBlockMatch = cleaned.match(/```json\s*([\s\S]*?)\s*```/);
  if (codeBlockMatch) {
    try {
      return JSON.parse(codeBlockMatch[1]);
    } catch {
      // Continue
    }
  }

  // 5) Brace/bracket depth tracking (robust extraction)
  const extractJsonValue = (text: string, start: number): string | null => {
    const startChar = text[start];
    if (startChar !== "[" && startChar !== "{") return null;

    let depth = 0;
    let inString = false;
    let escaping = false;

    for (let i = start; i < text.length; i++) {
      const ch = text[i];

      if (inString) {
        if (escaping) {
          escaping = false;
          continue;
        }
        if (ch === "\\") {
          escaping = true;
          continue;
        }
        if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
        continue;
      }

      if (ch === "[" || ch === "{") {
        depth++;
      } else if (ch === "]" || ch === "}") {
        depth--;
        if (depth === 0) return text.slice(start, i + 1);
      }
    }
    return null;
  };

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch !== "[" && ch !== "{") continue;

    const extracted = extractJsonValue(cleaned, i);
    if (extracted) {
      try {
        return JSON.parse(extracted);
      } catch {
        continue;
      }
    }
  }

  throw new Error(`Failed to extract JSON from CLI output: ${stdout.slice(0, 200)}...`);
}

// ============================================================================
// CLI EXECUTION
// ============================================================================

async function runClaudeCli<T>(
  prompt: string,
  schema: z.ZodSchema<T>,
  config: LocalCliConfig
): Promise<T> {
  const timeout = config.timeout ?? 120_000;

  // Convert Zod schema to JSON schema string (passed inline to --json-schema)
  const jsonSchema = zodToJsonSchema(schema, { target: "openApi3" });
  const jsonSchemaStr = JSON.stringify(jsonSchema);

  const args = [
    "--print",
    "--output-format", "json",
    "--json-schema", jsonSchemaStr,
  ];

  log(`Running: claude --print --output-format json --json-schema '...'`);

  return new Promise<T>((resolve, reject) => {
    const proc = spawn("claude", args, {
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let killed = false;

    const timeoutId = setTimeout(() => {
      killed = true;
      proc.kill("SIGTERM");
      setTimeout(() => proc.kill("SIGKILL"), 5000);
    }, timeout);

    proc.stdout.on("data", (data) => { stdout += data.toString(); });
    proc.stderr.on("data", (data) => { stderr += data.toString(); });

    proc.stdin.write(prompt);
    proc.stdin.end();

    proc.on("close", (code) => {
      clearTimeout(timeoutId);

      if (killed) {
        reject(new Error(`Claude CLI timed out after ${timeout}ms`));
        return;
      }

      if (code !== 0) {
        reject(new Error(`Claude CLI exited with code ${code}: ${stderr}`));
        return;
      }

      try {
        // Claude CLI --output-format json wraps result in {structured_output: ...}
        const response = JSON.parse(stdout);
        
        if (response.is_error || response.subtype === "error") {
          reject(new Error(`Claude CLI returned error: ${response.result || JSON.stringify(response)}`));
          return;
        }

        const structuredOutput = response.structured_output;
        if (structuredOutput === undefined) {
          // Fallback for potential Claude CLI format changes
          resolve(schema.parse(extractJsonFromOutput(stdout)));
          return;
        }

        resolve(schema.parse(structuredOutput));
      } catch (err: any) {
        reject(new Error(`Failed to parse Claude CLI output: ${err.message}\nOutput: ${stdout.slice(0, 500)}`));
      }
    });

    proc.on("error", (err) => {
      clearTimeout(timeoutId);
      reject(err);
    });
  });
}

/**
 * Execute Gemini CLI (no native schema support - relies on prompt engineering).
 */
async function runGeminiCli<T>(
  prompt: string,
  schema: z.ZodSchema<T>,
  config: LocalCliConfig
): Promise<T> {
  const timeout = config.timeout ?? 120_000;
  const maxBuffer = config.maxBuffer ?? 10 * 1024 * 1024;

  // Add JSON instruction to prompt since Gemini doesn't have native schema support
  const jsonSchema = zodToJsonSchema(schema, { target: "openApi3" });
  const enhancedPrompt = `${prompt}

IMPORTANT: Respond with ONLY valid JSON matching this schema (no markdown, no explanation):
${JSON.stringify(jsonSchema, null, 2)}`;

  const args = [enhancedPrompt, "--yolo"];

  log(`Running: gemini [prompt] --yolo`);

  const { stdout, stderr } = await execFile("gemini", args, {
    timeout,
    maxBuffer,
    encoding: "utf-8",
  });

  if (stderr && stderr.trim()) {
    log(`Gemini CLI stderr: ${stderr.trim()}`);
  }

  const parsed = extractJsonFromOutput(stdout);
  return schema.parse(parsed);
}

/**
 * Execute Codex CLI (no native schema support - relies on prompt engineering).
 */
async function runCodexCli<T>(
  prompt: string,
  schema: z.ZodSchema<T>,
  config: LocalCliConfig
): Promise<T> {
  const timeout = config.timeout ?? 120_000;
  const maxBuffer = config.maxBuffer ?? 10 * 1024 * 1024;

  // Add JSON instruction to prompt
  const jsonSchema = zodToJsonSchema(schema, { target: "openApi3" });
  const enhancedPrompt = `${prompt}

IMPORTANT: Respond with ONLY valid JSON matching this schema (no markdown, no explanation):
${JSON.stringify(jsonSchema, null, 2)}`;

  const args = ["exec", enhancedPrompt];

  log(`Running: codex exec [prompt]`);

  const { stdout, stderr } = await execFile("codex", args, {
    timeout,
    maxBuffer,
    encoding: "utf-8",
  });

  if (stderr && stderr.trim()) {
    log(`Codex CLI stderr: ${stderr.trim()}`);
  }

  const parsed = extractJsonFromOutput(stdout);
  return schema.parse(parsed);
}

// ============================================================================
// MAIN ENTRY POINT
// ============================================================================

/**
 * Run a structured LLM call using local CLI tools.
 * 
 * Priority: claude (has native JSON schema) > gemini > codex
 * 
 * @example
 * ```ts
 * const result = await runLocalCli(
 *   "Extract key points from: ...",
 *   z.object({ points: z.array(z.string()) }),
 *   { cli: "claude" }
 * );
 * ```
 */
export async function runLocalCli<T>(
  prompt: string,
  schema: z.ZodSchema<T>,
  config: LocalCliConfig
): Promise<LocalCliResult<T>> {
  const startTime = Date.now();
  const cli = config.cli;

  // Check availability
  if (!isLocalCliAvailable(cli)) {
    throw new Error(
      `Local CLI '${cli}' is not available. ` +
      `Install it or choose another CLI. Available: ${getAvailableLocalClis().join(", ") || "none"}`
    );
  }

  let result: T;

  switch (cli) {
    case "claude":
      result = await runClaudeCli(prompt, schema, config);
      break;
    case "gemini":
      result = await runGeminiCli(prompt, schema, config);
      break;
    case "codex":
      result = await runCodexCli(prompt, schema, config);
      break;
    default:
      throw new Error(`Unknown CLI: ${cli}`);
  }

  return {
    object: result,
    cli,
    durationMs: Date.now() - startTime,
  };
}

/**
 * Run with automatic fallback through available CLIs.
 * Tries each CLI in order until one succeeds.
 */
export async function runLocalCliWithFallback<T>(
  prompt: string,
  schema: z.ZodSchema<T>,
  options: Omit<LocalCliConfig, "cli"> & { preferredCli?: LocalCli } = {}
): Promise<LocalCliResult<T>> {
  const preferred = options.preferredCli;
  const available = getAvailableLocalClis();

  if (available.length === 0) {
    throw new Error(
      "No local CLI tools available. Install one of: claude, gemini, codex"
    );
  }

  // Build priority order: preferred first (if available), then claude > gemini > codex
  const order: LocalCli[] = [];
  if (preferred && available.includes(preferred)) {
    order.push(preferred);
  }
  for (const cli of ["claude", "gemini", "codex"] as LocalCli[]) {
    if (available.includes(cli) && !order.includes(cli)) {
      order.push(cli);
    }
  }

  const errors: Array<{ cli: LocalCli; error: string }> = [];

  for (const cli of order) {
    try {
      return await runLocalCli(prompt, schema, { ...options, cli });
    } catch (err: any) {
      const errMsg = err.message || String(err);
      errors.push({ cli, error: errMsg });
      warn(`[local-cli] ${cli} failed: ${errMsg}. Trying next...`);
    }
  }

  const errorSummary = errors.map((e) => `${e.cli}: ${e.error}`).join("\n  ");
  throw new Error(`All local CLIs failed:\n  ${errorSummary}`);
}
