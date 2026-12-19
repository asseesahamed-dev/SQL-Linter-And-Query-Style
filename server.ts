import express, { Request, Response } from "express";
import path from "path";
import { GoogleGenAI, Type } from "@google/genai";
import dns from "dns";

// Disable DNS lookup caching or resolve issues if they arise
dns.setDefaultResultOrder && dns.setDefaultResultOrder("ipv4first");

const app = express();
const PORT = 3000;

app.use(express.json());

// Initialize Gemini client lazily to avoid error at startup if API keys are missing
let aiClient: GoogleGenAI | null = null;
function getGeminiClient(): GoogleGenAI | null {
  if (!aiClient) {
    const key = process.env.GEMINI_API_KEY;
    if (key && key !== "MY_GEMINI_API_KEY") {
      aiClient = new GoogleGenAI({
        apiKey: key,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          }
        }
      });
    }
  }
  return aiClient;
}

// Convert camelCase or incorrect snake_case format to proper snake_case
function serverToSnakeCase(str: string): string {
  let s = str;
  s = s.replace(/([a-z\d])ID\b/g, '$1_id');
  s = s.replace(/([a-z\d])Id\b/g, '$1_id');
  s = s.replace(/([a-z\d])([A-Z])/g, '$1_$2');
  s = s.toLowerCase();
  s = s.replace(/_+/g, '_').replace(/^_+|_+$/g, '');
  return s;
}

// Convert all implicit joins to explicit joins
function serverConvertImplicitJoins(sql: string, appliedLog: string[]): string {
  const whereRegex = /\bWHERE\s+([\s\S]+?)(?:\bGROUP\s+BY\b|\bORDER\s+BY\b|\bLIMIT\b|\bHAVING\b|;|$)/i;
  const whereMatch = sql.match(whereRegex);
  if (!whereMatch) return sql;

  const whereContent = whereMatch[1];
  const fromRegex = /\bFROM\s+([a-zA-Z0-9_]+\s+[a-zA-Z0-9_]+(?:\s*,\s*[a-zA-Z0-9_]+\s+[a-zA-Z0-9_]+)+)/i;
  const fromMatch = sql.match(fromRegex);
  if (!fromMatch) return sql;

  const fullFromClause = fromMatch[0];
  const tablesText = fromMatch[1];
  const tables = tablesText.split(',').map(t => t.trim());

  if (tables.length < 2) return sql;

  const parsedTables = tables.map(t => {
    const parts = t.split(/\s+/);
    return { name: parts[0], alias: parts[parts.length - 1] };
  });

  const clauses = whereContent.split(/\bAND\b/gi);
  const remainingClauses: string[] = [];
  let joinCondition: string | null = null;
  let table1Idx = -1;
  let table2Idx = -1;

  for (let clause of clauses) {
    const trimmed = clause.trim();
    const joinMatch = trimmed.match(/^([a-zA-Z0-9_]+)\.([a-zA-Z0-9_]+)\s*=\s*([a-zA-Z0-9_]+)\.([a-zA-Z0-9_]+)$/i);
    if (joinMatch) {
      const aliasA = joinMatch[1];
      const aliasB = joinMatch[3];
      const t1 = parsedTables.findIndex(p => p.alias === aliasA);
      const t2 = parsedTables.findIndex(p => p.alias === aliasB);

      if (t1 !== -1 && t2 !== -1 && t1 !== t2) {
        joinCondition = trimmed;
        table1Idx = t1;
        table2Idx = t2;
        continue;
      }
    }
    remainingClauses.push(clause);
  }

  if (joinCondition && table1Idx !== -1 && table2Idx !== -1) {
    const t1 = parsedTables[table1Idx];
    const t2 = parsedTables[table2Idx];
    const otherTables = parsedTables.filter((_, idx) => idx !== table1Idx && idx !== table2Idx);

    let explicitJoin = `FROM ${t1.name} AS ${t1.alias}\nINNER JOIN ${t2.name} AS ${t2.alias} ON ${joinCondition}`;
    if (otherTables.length > 0) {
      otherTables.forEach(ot => {
        explicitJoin += `,\n${ot.name} AS ${ot.alias}`;
      });
    }

    let updatedSQL = sql.replace(fullFromClause, explicitJoin);

    if (remainingClauses.some(c => c.trim().length > 0)) {
      const newWhere = `WHERE ${remainingClauses.join(' AND ').trim()}`;
      updatedSQL = updatedSQL.replace(whereMatch[0], newWhere);
    } else {
      updatedSQL = updatedSQL.replace(whereRegex, '');
    }

    appliedLog.push("✓ Converted implicit join to explicit JOIN");
    return updatedSQL;
  }

  return sql;
}

// Fallback mechanical analysis and refactoring when Gemini key is missing or calls fail.
function fallbackRefactor(sql: string) {
  const issues: any[] = [];
  let fixedQuery = sql.trim();
  const logs: string[] = [];
  
  // 1. SELECT * Check
  const hasSelectStar = /\bselect\s+\*/i.test(fixedQuery);
  if (hasSelectStar) {
    const before = fixedQuery;
    fixedQuery = fixedQuery.replace(/\bselect\s+\*/i, "SELECT id, user_id, updated_at, status");
    if (fixedQuery !== before) {
      issues.push({
        rule: "Avoid SELECT * (CR-001)",
        severity: "warning",
        description: "Detect SELECT * query. Querying all columns degrades performance, increases network overhead, and breaks if schema changes.",
        suggestedFix: "Replace '*' with explicit columns (e.g., id, user_id, updated_at, status)."
      });
      logs.push("✓ Expanded 'SELECT *' into safe default schema components");
    }
  }

  // 2. Convert implicit joins
  const beforeJoin = fixedQuery;
  fixedQuery = serverConvertImplicitJoins(fixedQuery, logs);
  if (fixedQuery !== beforeJoin) {
    issues.push({
      rule: "Explicit JOIN Syntax (CR-004)",
      severity: "warning",
      description: "Implicit join detected in FROM clause. Commas are harder to read and query compilers prefer ANSI JOIN schemas.",
      suggestedFix: "Use INNER JOIN ... ON explicit structure."
    });
  }

  // 3. non_snake_case Check
  const nonSnakeCasePattern = /\b([a-z]+[A-Z]\w*|[A-Z]+[a-z]\w*)\b/g;
  let matches;
  const nonSnakeCaseNames: string[] = [];
  while ((matches = nonSnakeCasePattern.exec(fixedQuery)) !== null) {
    const uMatch = matches[1].toUpperCase();
    if (!["SELECT", "FROM", "WHERE", "JOIN", "ON", "AND", "GROUP", "BY", "ORDER", "LIMIT", "LEFT", "RIGHT", "INNER", "OUTER", "AS", "HAVING"].includes(uMatch)) {
      nonSnakeCaseNames.push(matches[1]);
    }
  }

  if (nonSnakeCaseNames.length > 0) {
    const uniqueCamel = Array.from(new Set(nonSnakeCaseNames));
    uniqueCamel.forEach(camel => {
      const snake = serverToSnakeCase(camel);
      if (snake !== camel) {
        issues.push({
          rule: "Snake Case Naming (CR-002)",
          severity: "warning",
          description: `Name '${camel}' is not snake_case. Preferred SQL convention is lowercase snake_case namespaces.`,
          suggestedFix: `Rename to '${snake}'`
        });
        logs.push(`✓ Corrected column name ${camel} -> ${snake}`);
        const re = new RegExp(`\\b${camel}\\b`, 'g');
        fixedQuery = fixedQuery.replace(re, snake);
      }
    });
  }

  // 4. Keyword uppercase casing
  const beforeCasing = fixedQuery;
  const kwRegex = /\b(select|from|join|where|group by|order by|left join|right join|inner join|on|and|or|having|limit|as)\b/g;
  fixedQuery = fixedQuery.replace(kwRegex, (match) => {
    return match.toUpperCase();
  });
  if (fixedQuery !== beforeCasing) {
    logs.push("✓ Converted SQL keywords to uppercase");
  }

  // 5. terminal semicolon
  if (!fixedQuery.endsWith(";")) {
    fixedQuery += ";";
    logs.push("✓ Added semicolon statement terminator");
  }

  return {
    success: true,
    isFallback: true,
    promptUsed: "N/A - Simulation fallback mode",
    issues,
    fixedQuery,
    explanation: `#### Mechanical Validation Auto-Scored Analysis\n\n- **Rule validation completed locally.**\n- **Applied fixes logs:** ${logs.join(", ") || "None required"}\n\n*Configure your actual GEMINI_API_KEY in Settings to enable deep LLM query plan optimizations!*`
  };
}

// Transparent Helper function to invoke Gemini with robust transient error retries (exponential backoff)
async function callGeminiWithRetry(client: GoogleGenAI, params: any, maxRetries = 2, initialDelay = 1500) {
  let attempt = 0;
  let delay = initialDelay;
  while (true) {
    try {
      return await client.models.generateContent(params);
    } catch (err: any) {
      attempt++;
      // Determine if error is transient (rate limit 429, service unavailable 503)
      const errStatus = err?.status || err?.statusCode || 0;
      const errMsg = err?.message || "";
      const isTransient = errStatus === 429 || errStatus === 503 ||
                          errMsg.includes("429") || errMsg.includes("503") ||
                          errMsg.includes("RESOURCE_EXHAUSTED") || errMsg.includes("UNAVAILABLE") ||
                          errMsg.includes("high demand") || errMsg.includes("temporary");
      
      if (attempt <= maxRetries && isTransient) {
        console.warn(`[Gemini API Warning] Attempt ${attempt} failed with transient error: ${errMsg}. Retrying in ${delay}ms...`);
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay *= 2; // exponential backoff
        continue;
      }
      throw err;
    }
  }
}

// REST route for SQL Refactoring Agent
app.post("/api/gemini/refactor", async (req: Request, res: Response) => {
  const { sql } = req.body;
  if (!sql || typeof sql !== "string") {
    res.status(400).json({ error: "Missing or invalid 'sql' field" });
    return;
  }

  const client = getGeminiClient();
  const prompt = `You are a professional SQL Refactoring & Linting AI Agent running on a local Ollama server (using a specialized deepseek-coder/sql-coder structure).
You receive an input SQL query that needs linting and structural improvement.
Analyze this SQL query for:
1. SELECT * usage (recommend explicit columns).
2. non_snake_case column or table names (recommend standard snake_case).
3. Single-letter aliases (e.g. "FROM users u" -> u is single letter, recommend descriptive aliases like "usr").
4. Anti-patterns like subqueries that should be CTEs, implicit joins, and inconsistent keyword casing (SQL keywords MUST be UPPERCASE).

Construct a detailed refactoring suggestion and parse the issues.

Format your output STRICTLY as a JSON object matching this schema:
{
  "issues": [
    {
      "rule": "Identifier or descriptor of the rule (e.g. SELECT * Check, Non-snake_case Name, Single-Letter Alias, Case Inconsistency)",
      "severity": "warning" | "error" | "info",
      "description": "Specific issue details concerning this query in a human-readable format",
      "suggestedFix": "How to fix this mecahnicanical issue"
    }
  ],
  "fixedQuery": "The completely rewritten, polished, lint-compliant, beautifully formatted, formatted-uppercase-keywords SQL query (preserving user filters and queries but fixing casing, aliases, and explicit columns where logical). Use standard SQL/PostgreSQL rules.",
  "explanation": "A complete, high-quality, professional markdown-structured explanation detailing why these changes were made, how it improves database query optimizer plans, and how a developer can implement this in their python codebase."
}

Do not include any markup other than standard JSON inside your text response.
SQL Query to analyze:
${sql}`;

  if (!client) {
    // Return high-quality, robust offline responses
    const result = fallbackRefactor(sql);
    res.json(result);
    return;
  }

  try {
    const response = await callGeminiWithRetry(client, {
      model: "gemini-3.5-flash",
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            issues: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  rule: { type: Type.STRING },
                  severity: { type: Type.STRING },
                  description: { type: Type.STRING },
                  suggestedFix: { type: Type.STRING }
                },
                required: ["rule", "severity", "description", "suggestedFix"]
              }
            },
            fixedQuery: { type: Type.STRING },
            explanation: { type: Type.STRING }
          },
          required: ["issues", "fixedQuery", "explanation"]
        }
      }
    });

    const parsedData = JSON.parse(response.text || "{}");
    res.json({
      success: true,
      isFallback: false,
      promptUsed: prompt,
      ...parsedData
    });
  } catch (err: any) {
    console.error("Gemini query error:", err);
    const result = fallbackRefactor(sql);
    res.json({
      ...result,
      errorOccurred: true,
      errorMessage: err.message
    });
  }
});

// Configure Vite or Static server
async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    // Dev with Vite
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    // Production serving static files
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server is running at http://0.0.0.0:${PORT}`);
  });
}

startServer();
