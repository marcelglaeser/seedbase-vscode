import * as vscode from "vscode";
import * as fs from "fs";
import * as readline from "readline";
import { SeedbaseClient } from "@seedbase/client";
import { initiateLogin, normalizeApiUrl, pollForToken, resolvePollUrl } from "./auth";
import { GenerationItem, ProjectItem, SeedbaseTreeProvider } from "./tree";
import { apiFetch, webFetch } from "./api";
import { detectWorkspaceDbUrl } from "./dbdetect";

const TOKEN_KEY = "seedbase.token";
const DB_CONNECTION_KEY = "seedbase.dbConnection";
const LOGIN_TIMEOUT_MS = 300_000;

const DEFAULT_API_URL = "https://seedbase.dev/api/v1";

interface DbCommandPlan {
  command: (filePath: string) => string;
}

type DbDialect = "postgresql" | "mysql" | "sqlite";

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function dialectForConnection(conn: string): DbDialect {
  let scheme = "";
  try {
    scheme = new URL(conn).protocol.replace(/:$/, "").toLowerCase();
  } catch {
    scheme = "";
  }
  if (scheme === "mysql" || scheme === "mariadb") {
    return "mysql";
  }
  if (scheme === "sqlite" || scheme === "sqlite3") {
    return "sqlite";
  }
  return "postgresql";
}

function buildDbCommand(conn: string): DbCommandPlan {
  let parsed: URL;
  try {
    parsed = new URL(conn);
  } catch {
    throw new Error(`Invalid database connection string.`);
  }
  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();

  if (scheme === "postgres" || scheme === "postgresql") {
    return {
      command: (file) => `psql ${shellQuote(conn)} -f ${shellQuote(file)}`,
    };
  }

  if (scheme === "mysql" || scheme === "mariadb") {
    const host = parsed.hostname || "127.0.0.1";
    const port = parsed.port || "3306";
    const user = decodeURIComponent(parsed.username || "root");
    const password = decodeURIComponent(parsed.password || "");
    const database = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
    if (!database) {
      throw new Error("MySQL connection string must include a database name.");
    }
    return {
      command: (file) => {
        const args = [
          `-h${shellQuote(host)}`,
          `-P${shellQuote(port)}`,
          `-u${shellQuote(user)}`,
          shellQuote(database),
        ].join(" ");
        const prefix = password ? `MYSQL_PWD=${shellQuote(password)} ` : "";
        return `${prefix}mysql ${args} < ${shellQuote(file)}`;
      },
    };
  }

  if (scheme === "sqlite" || scheme === "sqlite3") {
    // sqlite:///relative.db → host empty, path "/relative.db"
    // sqlite:////abs.db     → path "//abs.db" → absolute /abs.db
    let dbPath = decodeURIComponent(parsed.pathname);
    if (dbPath.startsWith("//")) {
      dbPath = dbPath.slice(1);
    } else if (dbPath.startsWith("/")) {
      dbPath = dbPath.slice(1);
    }
    if (!dbPath) {
      throw new Error("SQLite connection string must include a file path.");
    }
    return {
      command: (file) => `sqlite3 ${shellQuote(dbPath)} < ${shellQuote(file)}`,
    };
  }

  throw new Error(`Unsupported database scheme '${scheme}'.`);
}

function getApiUrl(): string {
  // No user-facing setting: a workspace settings.json from a cloned repo could
  // otherwise silently redirect the token to a foreign host. The env var is an
  // explicit, per-shell dev override that cannot be injected by a repo.
  const raw = process.env.SEEDBASE_API_URL || DEFAULT_API_URL;
  return normalizeApiUrl(raw);
}

function webBaseUrl(): string {
  return getApiUrl().replace(/\/api\/v1$/, "");
}

function errorMessage(exc: unknown): string {
  return exc instanceof Error ? exc.message : String(exc);
}

function parseTableNames(ddl: string): string[] {
  const names: string[] = [];
  const re = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([`"\[]?)([A-Za-z0-9_.$]+)\1/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(ddl)) !== null) {
    const raw = match[2];
    const bare = raw.includes(".") ? raw.split(".").pop()! : raw;
    if (bare && !names.includes(bare)) {
      names.push(bare);
    }
  }
  return names;
}

function buildTruncateBlock(tables: string[], dialect: DbDialect): string {
  if (dialect === "postgresql") {
    const list = tables.map((t) => `"${t}"`).join(",");
    return `TRUNCATE ${list} RESTART IDENTITY CASCADE;\n`;
  }
  if (dialect === "mysql") {
    const lines = tables.map((t) => `TRUNCATE \`${t}\`;`).join("\n");
    return `SET FOREIGN_KEY_CHECKS=0;\n${lines}\nSET FOREIGN_KEY_CHECKS=1;\n`;
  }
  return tables.map((t) => `DELETE FROM "${t}";`).join("\n") + "\n";
}

const SCHEMA_FILE_GLOB =
  "**/{schema.sql,schema.prisma,models.py,*.sql,*.prisma}";

function sourceTypeForFile(fileName: string): string | null {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".sql")) {
    return "sql_dump";
  }
  if (lower.endsWith(".prisma") || lower.endsWith(".py")) {
    return "model_code";
  }
  if (lower.endsWith(".csv")) {
    return "csv";
  }
  if (lower.endsWith(".json")) {
    return "json";
  }
  return null;
}

async function pickSchemaFile(): Promise<vscode.Uri | undefined> {
  const active = vscode.window.activeTextEditor?.document.uri;
  if (active && sourceTypeForFile(active.fsPath)) {
    return active;
  }
  const found = await vscode.workspace.findFiles(
    SCHEMA_FILE_GLOB,
    "**/node_modules/**",
    200,
  );
  const candidates = found.filter((uri) => sourceTypeForFile(uri.fsPath));
  if (!candidates.length) {
    void vscode.window.showInformationMessage(
      "SeedBase: no schema file (.sql / .prisma / models.py) found in this workspace.",
    );
    return undefined;
  }
  if (candidates.length === 1) {
    return candidates[0];
  }
  const picked = await vscode.window.showQuickPick(
    candidates.map((uri) => ({
      label: vscode.workspace.asRelativePath(uri),
      uri,
    })),
    { placeHolder: "Select the schema file" },
  );
  return picked?.uri;
}

const MAX_SCHEMA_CHARS = 4 * 1024 * 1024;
const MAX_SQL_LINE_CHARS = 2_000_000;

function detectDbType(content: string, sourceType: string): string {
  const lower = content.toLowerCase();
  if (sourceType === "model_code") {
    const match = lower.match(/provider\s*=\s*["'](postgresql|postgres|mysql|sqlite|sqlserver|cockroachdb)["']/);
    const provider = match?.[1];
    if (provider === "mysql") {
      return "mysql";
    }
    if (provider === "sqlite") {
      return "sqlite";
    }
    return "postgresql";
  }
  if (lower.includes("`") || /\bauto_increment\b/.test(lower) || lower.includes("engine=")) {
    return "mysql";
  }
  if (lower.includes("autoincrement") || /\bpragma\b/.test(lower)) {
    return "sqlite";
  }
  return "postgresql";
}

function readSqlDdlStream(fsPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const out: string[] = [];
    let total = 0;
    let inCopy = false;
    const stream = fs.createReadStream(fsPath, { encoding: "utf-8" });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (total >= MAX_SCHEMA_CHARS) {
        rl.close();
        return;
      }
      if (line.length > MAX_SQL_LINE_CHARS) {
        return;
      }
      const trimmed = line.replace(/^\s+/, "");
      const lower = trimmed.toLowerCase();
      if (inCopy) {
        if (trimmed === "\\.") {
          inCopy = false;
        }
        return;
      }
      if (lower.startsWith("copy ") && lower.includes(" from stdin")) {
        inCopy = true;
        return;
      }
      if (
        lower.startsWith("insert into") ||
        lower.startsWith("lock tables") ||
        lower.startsWith("unlock tables")
      ) {
        return;
      }
      out.push(line);
      total += line.length + 1;
    });
    rl.on("close", () => resolve(out.join("\n")));
    rl.on("error", reject);
  });
}

async function readSchemaContent(fileUri: vscode.Uri): Promise<string> {
  if (fileUri.scheme === "file" && fileUri.fsPath.toLowerCase().endsWith(".sql")) {
    return readSqlDdlStream(fileUri.fsPath);
  }
  const bytes = await vscode.workspace.fs.readFile(fileUri);
  const text = Buffer.from(bytes).toString("utf-8");
  return text.length > MAX_SCHEMA_CHARS ? text.slice(0, MAX_SCHEMA_CHARS) : text;
}

interface TableSelection {
  include?: string[];
  total: number;
}

async function pickIncludeTables(
  token: string,
  apiUrl: string,
  projectId: string,
  content: string,
  sourceType: string,
): Promise<TableSelection | undefined> {
  const detected = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "SeedBase: analyzing schema…" },
    () =>
      apiFetch(token, apiUrl, `/projects/${encodeURIComponent(projectId)}/import/detect/`, {
        method: "POST",
        body: JSON.stringify({ content, source_type: sourceType }),
      }),
  );
  const tables: string[] = Array.isArray(detected?.summary?.tables)
    ? detected.summary.tables.map((t: unknown) => String(t))
    : [];
  if (tables.length <= 1) {
    return { include: undefined, total: tables.length };
  }
  const picks = await vscode.window.showQuickPick(
    tables.map((name) => ({ label: name, picked: true })),
    {
      canPickMany: true,
      placeHolder: `Select tables to send (${tables.length} detected, all selected by default)`,
      title: "SeedBase: tables to send",
    },
  );
  if (!picks) {
    return undefined;
  }
  if (!picks.length) {
    void vscode.window.showInformationMessage("SeedBase: no tables selected, nothing sent.");
    return undefined;
  }
  const include = picks.map((p) => p.label);
  return {
    include: include.length === tables.length ? undefined : include,
    total: tables.length,
  };
}

async function pickGenerationBody(
  token: string,
  apiUrl: string,
  projectId: string,
): Promise<string | undefined> {
  const res: any = await apiFetch(
    token,
    apiUrl,
    `/generations/?dataset=${encodeURIComponent(projectId)}`,
  );
  const rows: any[] = (res?.results || res || []).filter((g: any) => g.status === "completed");
  if (rows.length <= 1) {
    return rows[0]?.id ? JSON.stringify({ generation_id: rows[0].id }) : "{}";
  }
  const picks = rows.map((g: any) => ({
    label: String(g.name || String(g.id).slice(0, 8)),
    description: [
      g.total_rows ? `${g.total_rows} rows` : "",
      g.created_at ? new Date(g.created_at).toLocaleString() : "",
    ].filter(Boolean).join(" · "),
    id: String(g.id),
  }));
  const chosen = await vscode.window.showQuickPick(picks, { placeHolder: "Serve which generation?" });
  if (!chosen) {
    return undefined;
  }
  return JSON.stringify({ generation_id: chosen.id });
}

async function showMockApiStatus(
  token: string,
  apiUrl: string,
  path: string,
  projectId: string,
  status: any,
): Promise<void> {
  const baseUrl = String(status?.base_url || "");
  const explorerUrl = String(status?.explorer_url || "");
  const isSpec = status?.mode === "spec";
  const message = baseUrl
    ? `SeedBase: mock API live — ${baseUrl}`
    : "SeedBase: mock API is active.";
  const actions = isSpec
    ? ["Open API Explorer", "Copy Base URL", "Disable"]
    : ["Open API Explorer", "Copy Base URL", "Switch Generation", "Disable"];
  const choice = await vscode.window.showInformationMessage(message, ...actions);
  if (choice === "Open API Explorer") {
    if (explorerUrl) {
      await vscode.env.openExternal(vscode.Uri.parse(explorerUrl));
    }
  } else if (choice === "Copy Base URL") {
    if (baseUrl) {
      await vscode.env.clipboard.writeText(baseUrl);
      void vscode.window.showInformationMessage("SeedBase: base URL copied to clipboard.");
    }
  } else if (choice === "Switch Generation") {
    const body = await pickGenerationBody(token, apiUrl, projectId);
    if (body === undefined) {
      return;
    }
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "SeedBase: updating mock API…" },
      () => apiFetch(token, apiUrl, path, { method: "POST", body }),
    );
    void vscode.window.showInformationMessage("SeedBase: mock API now serves the selected generation.");
  } else if (choice === "Disable") {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "SeedBase: disabling mock API…" },
      () => apiFetch(token, apiUrl, path, { method: "DELETE" }),
    );
    void vscode.window.showInformationMessage("SeedBase: mock API disabled.");
  }
}

export function activate(context: vscode.ExtensionContext): void {
  let loggedIn = false;

  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  context.subscriptions.push(statusBar);

  async function setLoggedIn(value: boolean): Promise<void> {
    loggedIn = value;
    await vscode.commands.executeCommand("setContext", "seedbase.loggedIn", value);
    if (value) {
      statusBar.text = "$(beaker) SeedBase";
      statusBar.tooltip = "SeedBase — show your projects";
      statusBar.command = "seedbaseProjects.focus";
    } else {
      statusBar.text = "$(sign-in) SeedBase";
      statusBar.tooltip = "Sign in to SeedBase";
      statusBar.command = "seedbase.login";
    }
    statusBar.show();
  }

  async function getClient(): Promise<SeedbaseClient | null> {
    const token = await context.secrets.get(TOKEN_KEY);
    if (!token) {
      await setLoggedIn(false);
      return null;
    }
    if (!loggedIn) {
      await setLoggedIn(true);
    }
    return new SeedbaseClient({ token, apiUrl: getApiUrl() });
  }

  async function requireClient(): Promise<SeedbaseClient> {
    const client = await getClient();
    if (!client) {
      throw new Error("Not logged in. Run 'SeedBase: Login' first.");
    }
    return client;
  }

  async function requireToken(): Promise<string> {
    const token = await context.secrets.get(TOKEN_KEY);
    if (!token) {
      throw new Error("Not logged in. Run 'SeedBase: Login' first.");
    }
    return token;
  }

  async function pickProjectId(item: ProjectItem | undefined, placeHolder: string): Promise<string | undefined> {
    if (item instanceof ProjectItem) {
      return String(item.project.id);
    }
    const client = await requireClient();
    const projects = await client.listProjects();
    if (!projects.length) {
      void vscode.window.showInformationMessage("SeedBase: no projects found.");
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(
      projects.map((p: any) => ({ label: String(p.name || p.id), description: String(p.id), id: String(p.id) })),
      { placeHolder },
    );
    return picked?.id;
  }

  async function resolveConnection(): Promise<string | undefined> {
    let conn = await context.secrets.get(DB_CONNECTION_KEY);
    if (conn) {
      return conn;
    }
    const detected = await detectWorkspaceDbUrl();
    const entered = await vscode.window.showInputBox({
      prompt: "Database connection (postgres://…, mysql://…, or sqlite:///path)",
      ignoreFocusOut: true,
      value: detected ?? "",
      password: false,
    });
    if (!entered || !entered.trim()) {
      return undefined;
    }
    conn = entered.trim();
    await context.secrets.store(DB_CONNECTION_KEY, conn);
    return conn;
  }

  async function workspaceTargetFor(fileName: string): Promise<vscode.Uri | undefined> {
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (workspaceRoot) {
      return vscode.Uri.joinPath(workspaceRoot, fileName);
    }
    return vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(fileName),
      filters: { SQL: ["sql"] },
    });
  }

  const tree = new SeedbaseTreeProvider(async () => {
    try {
      return await getClient();
    } catch (exc) {
      void vscode.window.showErrorMessage(`SeedBase: ${errorMessage(exc)}`);
      return null;
    }
  });

  context.secrets.get(TOKEN_KEY).then((token) => setLoggedIn(Boolean(token)));

  context.subscriptions.push(
    vscode.window.createTreeView("seedbaseProjects", { treeDataProvider: tree }),

    vscode.commands.registerCommand("seedbase.login", async () => {
      try {
        const apiUrl = getApiUrl();
        const init = await initiateLogin(apiUrl);
        if (init.browserUrl) {
          await vscode.env.openExternal(vscode.Uri.parse(init.browserUrl));
        }
        const token = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `SeedBase: waiting for authorization (code ${init.code})…`,
            cancellable: true,
          },
          async (_progress, cancelToken) => {
            const controller = new AbortController();
            cancelToken.onCancellationRequested(() => controller.abort());
            return pollForToken(resolvePollUrl(apiUrl, init.pollUrl), {
              timeoutMs: LOGIN_TIMEOUT_MS,
              signal: controller.signal,
            });
          },
        );
        await context.secrets.store(TOKEN_KEY, token);
        await setLoggedIn(true);
        tree.refresh();
        void vscode.window.showInformationMessage("SeedBase: logged in.");
      } catch (exc) {
        void vscode.window.showErrorMessage(`SeedBase login failed: ${errorMessage(exc)}`);
      }
    }),

    vscode.commands.registerCommand("seedbase.logout", async () => {
      await context.secrets.delete(TOKEN_KEY);
      await setLoggedIn(false);
      tree.refresh();
      void vscode.window.showInformationMessage("SeedBase: logged out.");
    }),

    vscode.commands.registerCommand("seedbase.refresh", () => {
      tree.refresh();
    }),

    vscode.commands.registerCommand("seedbase.generate", async (item?: ProjectItem) => {
      try {
        const client = await requireClient();
        let projectId: string;
        let projectName: string;
        if (item instanceof ProjectItem) {
          projectId = String(item.project.id);
          projectName = String(item.project.name || projectId);
        } else {
          const projects = await client.listProjects();
          if (!projects.length) {
            void vscode.window.showInformationMessage("SeedBase: no projects found.");
            return;
          }
          const picked = await vscode.window.showQuickPick(
            projects.map((project) => ({
              label: String(project.name || project.id),
              description: String(project.id),
              project,
            })),
            { placeHolder: "Select a SeedBase project to generate data for" },
          );
          if (!picked) {
            return;
          }
          projectId = String(picked.project.id);
          projectName = picked.label;
        }

        const result = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `SeedBase: generating data for '${projectName}'…`,
          },
          () => client.generate(projectId, { wait: true }),
        );
        tree.refresh();
        const genId = String(result.id || result.generation_id || "");
        void vscode.window.showInformationMessage(
          `SeedBase: generation ${genId ? genId.slice(0, 8) + " " : ""}completed for '${projectName}'.`,
        );
      } catch (exc) {
        void vscode.window.showErrorMessage(`SeedBase generate failed: ${errorMessage(exc)}`);
      }
    }),

    vscode.commands.registerCommand("seedbase.enableMockApi", async (item?: ProjectItem) => {
      try {
        const token = await requireToken();
        const apiUrl = getApiUrl();
        const projectId = await pickProjectId(item, "Mock API for which project?");
        if (!projectId) {
          return;
        }
        const path = `/projects/${encodeURIComponent(projectId)}/mock-api/`;

        let status = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "SeedBase: checking mock API…" },
          () => apiFetch(token, apiUrl, path),
        );

        if (status?.active !== true) {
          const body = await pickGenerationBody(token, apiUrl, projectId);
          if (body === undefined) {
            return;
          }
          status = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: "SeedBase: enabling mock API…" },
            () => apiFetch(token, apiUrl, path, { method: "POST", body }),
          );
        }

        await showMockApiStatus(token, apiUrl, path, projectId, status);
      } catch (exc) {
        void vscode.window.showErrorMessage(`SeedBase mock API failed: ${errorMessage(exc)}`);
      }
    }),

    vscode.commands.registerCommand("seedbase.uploadContract", async (item?: ProjectItem) => {
      try {
        const token = await requireToken();
        const apiUrl = getApiUrl();
        const projectId = await pickProjectId(item, "Upload OpenAPI to which project?");
        if (!projectId) {
          return;
        }

        const found = await vscode.workspace.findFiles(
          "**/*{openapi,swagger}*.{json,yaml,yml}",
          "**/node_modules/**",
          20,
        );
        if (!found.length) {
          void vscode.window.showInformationMessage(
            "SeedBase: no OpenAPI/Swagger file (*openapi* / *swagger* .json/.yaml/.yml) found in this workspace.",
          );
          return;
        }
        let fileUri = found[0];
        if (found.length > 1) {
          const picked = await vscode.window.showQuickPick(
            found.map((uri) => ({ label: vscode.workspace.asRelativePath(uri), uri })),
            { placeHolder: "Select the OpenAPI file to upload" },
          );
          if (!picked) {
            return;
          }
          fileUri = picked.uri;
        }

        const bytes = await vscode.workspace.fs.readFile(fileUri);
        let specText = Buffer.from(bytes).toString("utf-8");
        if (specText.length > MAX_SCHEMA_CHARS) {
          specText = specText.slice(0, MAX_SCHEMA_CHARS);
        }

        const res = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "SeedBase: uploading OpenAPI…" },
          () =>
            apiFetch(token, apiUrl, `/projects/${encodeURIComponent(projectId)}/mock-api/spec/`, {
              method: "POST",
              body: JSON.stringify({ spec_text: specText }),
            }),
        );

        const explorerUrl = String(res?.explorer_url || "");
        const resources = Array.isArray(res?.resources) ? res.resources.length : 0;
        const choice = await vscode.window.showInformationMessage(
          `SeedBase: OpenAPI live with ${resources} resource(s).`,
          "Open API Explorer",
        );
        if (choice === "Open API Explorer" && explorerUrl) {
          await vscode.env.openExternal(vscode.Uri.parse(explorerUrl));
        }
      } catch (exc) {
        void vscode.window.showErrorMessage(`SeedBase upload OpenAPI failed: ${errorMessage(exc)}`);
      }
    }),

    vscode.commands.registerCommand("seedbase.deleteGeneration", async (item?: GenerationItem) => {
      try {
        if (!(item instanceof GenerationItem)) {
          void vscode.window.showInformationMessage(
            "SeedBase: run this command from a generation in the SeedBase view.",
          );
          return;
        }
        const genId = String(item.generation.id);
        const confirmed = await vscode.window.showWarningMessage(
          `Delete generation ${genId.slice(0, 8)}? This cannot be undone.`,
          { modal: true },
          "Delete",
        );
        if (confirmed !== "Delete") {
          return;
        }
        const token = await requireToken();
        const apiUrl = getApiUrl();
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "SeedBase: deleting generation…" },
          () => apiFetch(token, apiUrl, `/generations/${encodeURIComponent(genId)}/`, { method: "DELETE" }),
        );
        tree.refresh();
        void vscode.window.showInformationMessage(`SeedBase: generation ${genId.slice(0, 8)} deleted.`);
      } catch (exc) {
        void vscode.window.showErrorMessage(`SeedBase delete failed: ${errorMessage(exc)}`);
      }
    }),

    vscode.commands.registerCommand("seedbase.insertTestData", async (item?: ProjectItem) => {
      try {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
          void vscode.window.showInformationMessage("SeedBase: open a file and place the caret where the data should go.");
          return;
        }
        const token = await requireToken();
        const apiUrl = getApiUrl();
        const projectId = await pickProjectId(item, "Insert test data from which project?");
        if (!projectId) {
          return;
        }
        const res = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "SeedBase: fetching sample data…" },
          () => apiFetch(token, apiUrl, `/projects/${encodeURIComponent(projectId)}/sample/?rows=5`),
        );
        const data = (res && res.data) || {};
        const tables: string[] = Object.keys(data);
        if (!tables.length) {
          void vscode.window.showWarningMessage("SeedBase: no sample data (is the schema empty?).");
          return;
        }
        let table = tables[0];
        if (tables.length > 1) {
          const picked = await vscode.window.showQuickPick(tables, { placeHolder: "Insert test data for which table?" });
          if (!picked) {
            return;
          }
          table = picked;
        }
        const ext = (editor.document.fileName.split(".").pop() || "json").toLowerCase();
        const rows = Array.isArray(data[table]) ? data[table] : [];
        const text = formatSampleRows(table, rows, ext);
        await editor.edit((b) => b.insert(editor.selection.active, text));
        void vscode.window.showInformationMessage(`SeedBase: inserted ${rows.length} '${table}' row(s).`);
      } catch (exc) {
        void vscode.window.showErrorMessage(`SeedBase insert failed: ${errorMessage(exc)}`);
      }
    }),

    vscode.commands.registerCommand("seedbase.pullSql", async (item?: GenerationItem) => {
      try {
        if (!(item instanceof GenerationItem)) {
          void vscode.window.showInformationMessage(
            "SeedBase: run this command from a generation in the SeedBase view.",
          );
          return;
        }
        const picked = await vscode.window.showQuickPick(
          [
            { label: "SQL", description: "SQL — INSERT statements", format: "sql", ext: "sql" },
            { label: "CSV", description: "CSV — one file", format: "csv", ext: "csv" },
            { label: "JSON", description: "JSON — array of rows", format: "json", ext: "json" },
          ],
          { placeHolder: "Select export format" },
        );
        if (!picked) {
          return;
        }
        const client = await requireClient();
        const genId = String(item.generation.id);
        const fileName = `seedbase-${genId.slice(0, 8)}.${picked.ext}`;

        const data = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `SeedBase: downloading ${fileName}…`,
          },
          () => client.download(genId, { format: picked.format }),
        );

        const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri;
        let target: vscode.Uri | undefined;
        if (workspaceRoot) {
          target = vscode.Uri.joinPath(workspaceRoot, fileName);
        } else {
          target = await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri.file(fileName),
            filters: { [picked.label]: [picked.ext] },
          });
          if (!target) {
            return;
          }
        }
        await vscode.workspace.fs.writeFile(target, data);
        const doc = await vscode.workspace.openTextDocument(target);
        await vscode.window.showTextDocument(doc);
        void vscode.window.showInformationMessage(`SeedBase: saved ${fileName}.`);
      } catch (exc) {
        void vscode.window.showErrorMessage(`SeedBase pull failed: ${errorMessage(exc)}`);
      }
    }),

    vscode.commands.registerCommand("seedbase.setDbConnection", async () => {
      const detected = await detectWorkspaceDbUrl();
      const conn = await vscode.window.showInputBox({
        prompt: "Database connection (postgres://…, mysql://…, or sqlite:///path)",
        ignoreFocusOut: true,
        value: detected ?? "",
        password: false,
      });
      if (conn === undefined) {
        return;
      }
      if (!conn.trim()) {
        await context.secrets.delete(DB_CONNECTION_KEY);
        void vscode.window.showInformationMessage("SeedBase: database connection cleared.");
        return;
      }
      await context.secrets.store(DB_CONNECTION_KEY, conn.trim());
      void vscode.window.showInformationMessage("SeedBase: database connection saved.");
    }),

    vscode.commands.registerCommand("seedbase.pushToDatabaseServer", async (item?: ProjectItem) => {
      try {
        const token = await requireToken();
        const apiUrl = getApiUrl();
        const projectId = await pickProjectId(item, "Push to database for which project?");
        if (!projectId) {
          return;
        }
        const connRes: any = await apiFetch(token, apiUrl, "/db-connections/");
        const conns: any[] = ((connRes?.results || connRes || []) as any[]).filter(
          (c) => String(c.project) === String(projectId),
        );
        if (!conns.length) {
          const open = await vscode.window.showInformationMessage(
            "SeedBase: no database connection for this project yet. Connections are managed in the browser. Open it now?",
            "Open in Browser",
          );
          if (open === "Open in Browser") {
            await vscode.env.openExternal(
              vscode.Uri.parse(`${webBaseUrl()}/datasets/${encodeURIComponent(projectId)}/data?tab=export&sub=db`),
            );
          }
          return;
        }
        const connPick = await vscode.window.showQuickPick(
          conns.map((c) => ({ label: String(c.name || c.id), description: String(c.db_type || ""), id: String(c.id) })),
          { placeHolder: "Select a database connection" },
        );
        if (!connPick) {
          return;
        }
        const strategyPick = await vscode.window.showQuickPick(
          [
            { label: "Drop & recreate (replace everything)", strategy: "drop_recreate" },
            { label: "Truncate first, then insert", strategy: "truncate" },
            { label: "Append (insert only)", strategy: "append" },
          ],
          { placeHolder: "Load strategy" },
        );
        if (!strategyPick) {
          return;
        }
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: `SeedBase: loading data into '${connPick.label}'…` },
          async () => {
            const res: any = await apiFetch(token, apiUrl, `/db-connections/${encodeURIComponent(connPick.id)}/push/`, {
              method: "POST",
              body: JSON.stringify({ strategy: strategyPick.strategy, options: { insert_data: true } }),
            });
            const jobId = String(res?.job_id || "");
            if (!jobId) {
              throw new Error("Push did not return a job id.");
            }
            const deadline = Date.now() + 5 * 60 * 1000;
            for (;;) {
              await new Promise((resolve) => setTimeout(resolve, 2000));
              const job: any = await apiFetch(token, apiUrl, `/push-jobs/${encodeURIComponent(jobId)}/`);
              const jobStatus = String(job?.status || "");
              if (jobStatus === "completed") {
                return;
              }
              if (jobStatus === "failed" || jobStatus === "cancelled") {
                throw new Error(String(job?.error_message || `Push ${jobStatus}`));
              }
              if (Date.now() > deadline) {
                throw new Error("Push timed out.");
              }
            }
          },
        );
        void vscode.window.showInformationMessage(`SeedBase: data loaded into '${connPick.label}'.`);
      } catch (exc) {
        void vscode.window.showErrorMessage(`SeedBase push to database failed: ${errorMessage(exc)}`);
      }
    }),

    vscode.commands.registerCommand("seedbase.runInDatabase", async (item?: GenerationItem) => {
      try {
        if (!(item instanceof GenerationItem)) {
          void vscode.window.showInformationMessage(
            "SeedBase: run this command from a generation in the SeedBase view.",
          );
          return;
        }

        const conn = await resolveConnection();
        if (!conn) {
          return;
        }

        let plan: DbCommandPlan;
        try {
          plan = buildDbCommand(conn);
        } catch (exc) {
          void vscode.window.showErrorMessage(`SeedBase: ${errorMessage(exc)}`);
          return;
        }

        const client = await requireClient();
        const genId = String(item.generation.id);
        const fileName = `seedbase-${genId.slice(0, 8)}.sql`;

        const data = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `SeedBase: downloading ${fileName}…`,
          },
          () => client.download(genId, { format: "sql" }),
        );

        const target = await workspaceTargetFor(fileName);
        if (!target) {
          return;
        }
        await vscode.workspace.fs.writeFile(target, data);

        const command = plan.command(target.fsPath);
        const terminal = vscode.window.createTerminal("SeedBase");
        terminal.show();
        terminal.sendText(command);

        void vscode.window.showInformationMessage(
          "SeedBase data is INSERT-only — the target schema must already exist (run your migrations first).",
        );
      } catch (exc) {
        void vscode.window.showErrorMessage(`SeedBase load failed: ${errorMessage(exc)}`);
      }
    }),

    vscode.commands.registerCommand("seedbase.resetAndReseed", async (item?: GenerationItem) => {
      try {
        if (!(item instanceof GenerationItem)) {
          void vscode.window.showInformationMessage(
            "SeedBase: run this command from a generation in the SeedBase view.",
          );
          return;
        }

        const projectId = String(
          item.projectId || item.generation.dataset || item.generation.project || "",
        );
        if (!projectId) {
          void vscode.window.showErrorMessage(
            "SeedBase: cannot determine the project for this generation.",
          );
          return;
        }

        const conn = await resolveConnection();
        if (!conn) {
          return;
        }

        let plan: DbCommandPlan;
        try {
          plan = buildDbCommand(conn);
        } catch (exc) {
          void vscode.window.showErrorMessage(`SeedBase: ${errorMessage(exc)}`);
          return;
        }
        const dialect = dialectForConnection(conn);

        const token = await requireToken();
        const client = await requireClient();
        const genId = String(item.generation.id);
        const fileName = `seedbase-reseed-${genId.slice(0, 8)}.sql`;

        const { ddl, data } = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "SeedBase: preparing reset & reseed…",
          },
          async () => {
            const ddlResp = await webFetch(
              token,
              webBaseUrl(),
              `/api/projects/${encodeURIComponent(projectId)}/ddl/?dialect=${dialect}`,
            );
            const sqlData = await client.download(genId, { format: "sql" });
            return { ddl: String(ddlResp?.ddl || ""), data: sqlData };
          },
        );

        const tables = parseTableNames(ddl);
        if (!tables.length) {
          void vscode.window.showWarningMessage(
            "SeedBase: could not determine table names from the project schema — aborting reset.",
          );
          return;
        }

        const confirmed = await vscode.window.showWarningMessage(
          "This will DELETE all rows in the target tables and reload fresh data. Continue?",
          { modal: true },
          "Reset & Reseed",
        );
        if (confirmed !== "Reset & Reseed") {
          return;
        }

        const truncate = buildTruncateBlock(tables, dialect);
        const insertSql = Buffer.from(data).toString("utf-8");
        const combined = `-- SeedBase reset & reseed\n${truncate}\n${insertSql}`;

        const target = await workspaceTargetFor(fileName);
        if (!target) {
          return;
        }
        await vscode.workspace.fs.writeFile(target, Buffer.from(combined, "utf-8"));

        const command = plan.command(target.fsPath);
        const terminal = vscode.window.createTerminal("SeedBase");
        terminal.show();
        terminal.sendText(command);

        void vscode.window.showInformationMessage(
          `SeedBase: reset & reseed prepared for ${tables.length} table(s).`,
        );
      } catch (exc) {
        void vscode.window.showErrorMessage(`SeedBase reset failed: ${errorMessage(exc)}`);
      }
    }),

    vscode.commands.registerCommand("seedbase.previewData", async (item?: GenerationItem) => {
      try {
        if (!(item instanceof GenerationItem)) {
          void vscode.window.showInformationMessage(
            "SeedBase: run this command from a generation in the SeedBase view.",
          );
          return;
        }
        const client = await requireClient();
        const genId = String(item.generation.id);
        const raw = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "SeedBase: loading preview…",
          },
          () => client.download(genId, { format: "json" }),
        );

        let parsed: unknown;
        try {
          parsed = JSON.parse(Buffer.from(raw).toString("utf-8"));
        } catch {
          void vscode.window.showWarningMessage("SeedBase: preview data is not valid JSON.");
          return;
        }

        const { rows, label } = extractPreviewRows(parsed);
        if (!rows.length) {
          void vscode.window.showInformationMessage("SeedBase: no rows to preview.");
          return;
        }

        const panel = vscode.window.createWebviewPanel(
          "seedbasePreview",
          `SeedBase Preview${label ? ` · ${label}` : ""}`,
          vscode.ViewColumn.Active,
          { enableScripts: false },
        );
        const previewLimit = vscode.workspace
          .getConfiguration("seedbase")
          .get<number>("previewRows", 100);
        panel.webview.html = renderPreviewHtml(rows.slice(0, previewLimit), label, rows.length);
      } catch (exc) {
        void vscode.window.showErrorMessage(`SeedBase preview failed: ${errorMessage(exc)}`);
      }
    }),

    vscode.commands.registerCommand("seedbase.createProjectFromSchema", async (uri?: vscode.Uri) => {
      try {
        const token = await requireToken();
        let fileUri = uri;
        if (!fileUri || !sourceTypeForFile(fileUri.fsPath)) {
          fileUri = await pickSchemaFile();
        }
        if (!fileUri) {
          return;
        }
        const sourceType = sourceTypeForFile(fileUri.fsPath);
        if (!sourceType) {
          void vscode.window.showErrorMessage(
            "SeedBase: unsupported schema file type (use .sql, .prisma or .py).",
          );
          return;
        }
        const content = await readSchemaContent(fileUri);

        const defaultName =
          vscode.workspace.workspaceFolders?.[0]?.name ||
          fileUri.path.split("/").pop() ||
          "New Project";
        const name = await vscode.window.showInputBox({
          prompt: "Project name",
          value: defaultName,
          ignoreFocusOut: true,
        });
        if (!name || !name.trim()) {
          return;
        }

        const dbType = detectDbType(content, sourceType);

        const apiUrl = getApiUrl();
        const project = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `SeedBase: creating project '${name.trim()}'…`,
          },
          async () => {
            const created = await apiFetch(token, apiUrl, "/projects/", {
              method: "POST",
              body: JSON.stringify({ name: name.trim(), db_type: dbType }),
            });
            const projectId = String(created?.id || "");
            if (!projectId) {
              throw new Error("Project creation did not return an id.");
            }
            return { id: projectId };
          },
        );

        // Ohne erfolgreichen Import bleibt sonst eine leere Projekt-Huelle
        // zurueck, die im Free-Plan den einzigen Projekt-Slot belegt.
        let imported = false;
        try {
          const selection = await pickIncludeTables(token, apiUrl, project.id, content, sourceType);
          if (!selection) {
            void vscode.window.showInformationMessage("SeedBase: import cancelled, no project created.");
            return;
          }
          const importBody: Record<string, unknown> = { content, source_type: sourceType };
          if (selection.include) {
            importBody.include_tables = selection.include;
          }
          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: `SeedBase: importing schema into '${name.trim()}'…`,
            },
            () =>
              apiFetch(token, apiUrl, `/projects/${encodeURIComponent(project.id)}/import/`, {
                method: "POST",
                body: JSON.stringify(importBody),
              }),
          );
          imported = true;
        } finally {
          if (!imported) {
            await apiFetch(token, apiUrl, `/datasets/${encodeURIComponent(project.id)}/`, {
              method: "DELETE",
            }).catch(() => undefined);
            tree.refresh();
          }
        }

        tree.refresh();
        const choice = await vscode.window.showInformationMessage(
          `SeedBase: project '${name.trim()}' created from schema.`,
          "Open in Browser",
        );
        if (choice === "Open in Browser") {
          const url = `${webBaseUrl()}/datasets/${encodeURIComponent(project.id)}/schema`;
          await vscode.env.openExternal(vscode.Uri.parse(url));
        }
      } catch (exc) {
        void vscode.window.showErrorMessage(`SeedBase create project failed: ${errorMessage(exc)}`);
      }
    }),

    vscode.commands.registerCommand("seedbase.syncSchema", async (item?: ProjectItem) => {
      try {
        if (!(item instanceof ProjectItem)) {
          void vscode.window.showInformationMessage(
            "SeedBase: run this command from a project in the SeedBase view.",
          );
          return;
        }
        const token = await requireToken();
        const fileUri = await pickSchemaFile();
        if (!fileUri) {
          return;
        }
        const sourceType = sourceTypeForFile(fileUri.fsPath);
        if (!sourceType) {
          return;
        }
        const content = await readSchemaContent(fileUri);
        const projectId = String(item.project.id);
        const projectName = String(item.project.name || projectId);
        const apiUrl = getApiUrl();

        const selection = await pickIncludeTables(token, apiUrl, projectId, content, sourceType);
        if (!selection) {
          return;
        }

        const sendingCount = selection.include ? selection.include.length : selection.total;
        const apply = await vscode.window.showInformationMessage(
          `Send ${sendingCount} of ${selection.total} table(s) to project '${projectName}'? This replaces its current schema.`,
          { modal: true },
          "Apply",
        );
        if (apply !== "Apply") {
          return;
        }

        const body: Record<string, unknown> = { content, source_type: sourceType };
        if (selection.include) {
          body.include_tables = selection.include;
        }
        const result = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `SeedBase: updating '${projectName}'…`,
          },
          () =>
            apiFetch(token, apiUrl, `/projects/${encodeURIComponent(projectId)}/import/`, {
              method: "POST",
              body: JSON.stringify(body),
            }),
        );

        tree.refresh();
        const warnings = Array.isArray(result?.warnings) ? result.warnings.length : 0;
        const suffix = warnings > 0 ? ` (${warnings} warning(s) — review the schema in the browser)` : "";
        void vscode.window.showInformationMessage(
          `SeedBase: ${sendingCount} table(s) pushed to '${projectName}'.${suffix}`,
        );
      } catch (exc) {
        void vscode.window.showErrorMessage(`SeedBase sync failed: ${errorMessage(exc)}`);
      }
    }),

    vscode.commands.registerCommand("seedbase.seedForTests", async () => {
      try {
        const client = await requireClient();
        const projects = await client.listProjects();
        if (!projects.length) {
          void vscode.window.showInformationMessage("SeedBase: no projects found.");
          return;
        }
        const picked = await vscode.window.showQuickPick(
          projects.map((project) => ({
            label: String(project.name || project.id),
            description: String(project.id),
            project,
          })),
          { placeHolder: "Select a project to seed test data for" },
        );
        if (!picked) {
          return;
        }

        const conn = await resolveConnection();
        if (!conn) {
          return;
        }
        let plan: DbCommandPlan;
        try {
          plan = buildDbCommand(conn);
        } catch (exc) {
          void vscode.window.showErrorMessage(`SeedBase: ${errorMessage(exc)}`);
          return;
        }

        const projectId = String(picked.project.id);
        const projectName = picked.label;

        const result = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `SeedBase: generating data for '${projectName}'…`,
          },
          () => client.generate(projectId, { wait: true }),
        );
        tree.refresh();

        const genId = String(result.id || result.generation_id || "");
        if (!genId) {
          void vscode.window.showErrorMessage("SeedBase: generation did not return an id.");
          return;
        }
        const fileName = `seedbase-${genId.slice(0, 8)}.sql`;
        const data = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `SeedBase: downloading ${fileName}…`,
          },
          () => client.download(genId, { format: "sql" }),
        );

        const target = await workspaceTargetFor(fileName);
        if (!target) {
          return;
        }
        await vscode.workspace.fs.writeFile(target, data);

        const command = plan.command(target.fsPath);
        const terminal = vscode.window.createTerminal("SeedBase");
        terminal.show();
        terminal.sendText(command);
        void vscode.window.showInformationMessage(
          `SeedBase: seeded test data for '${projectName}'.`,
        );
      } catch (exc) {
        void vscode.window.showErrorMessage(`SeedBase seed failed: ${errorMessage(exc)}`);
      }
    }),

    vscode.commands.registerCommand("seedbase.openInBrowser", async (item?: ProjectItem) => {
      if (!(item instanceof ProjectItem)) {
        return;
      }
      const url = `${webBaseUrl()}/datasets/${encodeURIComponent(String(item.project.id))}/schema`;
      await vscode.env.openExternal(vscode.Uri.parse(url));
    }),
  );
}

function extractPreviewRows(parsed: unknown): { rows: Array<Record<string, unknown>>; label: string } {
  if (Array.isArray(parsed)) {
    return { rows: parsed.filter(isPlainObject), label: "" };
  }
  if (isPlainObject(parsed)) {
    let best: Array<Record<string, unknown>> = [];
    let bestLabel = "";
    for (const [key, value] of Object.entries(parsed)) {
      if (Array.isArray(value)) {
        const objs = value.filter(isPlainObject);
        if (objs.length > best.length) {
          best = objs;
          bestLabel = key;
        }
      }
    }
    if (best.length) {
      return { rows: best, label: bestLabel };
    }
  }
  return { rows: [], label: "" };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function escapeHtml(value: unknown): string {
  const str = value === null || value === undefined ? "" : String(value);
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderPreviewHtml(
  rows: Array<Record<string, unknown>>,
  label: string,
  total: number,
): string {
  const columns: string[] = [];
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!columns.includes(key)) {
        columns.push(key);
      }
    }
  }
  const head = columns.map((c) => `<th>${escapeHtml(c)}</th>`).join("");
  const body = rows
    .map((row) => {
      const cells = columns
        .map((c) => {
          const v = row[c];
          const text = isPlainObject(v) || Array.isArray(v) ? JSON.stringify(v) : v;
          return `<td>${escapeHtml(text)}</td>`;
        })
        .join("");
      return `<tr>${cells}</tr>`;
    })
    .join("");

  const caption = `${label ? escapeHtml(label) + " — " : ""}showing ${rows.length} of ${total} row(s)`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';" />
<style>
  body {
    font-family: var(--vscode-font-family, sans-serif);
    color: var(--vscode-editor-foreground);
    background: var(--vscode-editor-background);
    margin: 0;
    padding: 12px;
  }
  .caption { opacity: 0.7; margin-bottom: 8px; font-size: 12px; }
  table { border-collapse: collapse; width: 100%; font-size: 12px; }
  th, td {
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.35));
    padding: 4px 8px;
    text-align: left;
    vertical-align: top;
    white-space: pre-wrap;
    max-width: 360px;
    overflow-wrap: anywhere;
  }
  th {
    position: sticky;
    top: 0;
    background: var(--vscode-editorWidget-background, var(--vscode-editor-background));
    font-weight: 600;
  }
  tr:nth-child(even) td { background: var(--vscode-list-hoverBackground, transparent); }
</style>
</head>
<body>
  <div class="caption">${caption}</div>
  <table>
    <thead><tr>${head}</tr></thead>
    <tbody>${body}</tbody>
  </table>
</body>
</html>`;
}

function sampleColumns(rows: any[]): string[] {
  const cols = new Set<string>();
  for (const r of rows) {
    for (const k of Object.keys(r || {})) {
      cols.add(k);
    }
  }
  return [...cols];
}

function sqlLit(v: any): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "number") return String(v);
  return "'" + String(v).replace(/'/g, "''") + "'";
}

function phpLit(v: any): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return String(v);
  return "'" + String(v).replace(/\\/g, "\\\\").replace(/'/g, "\\'") + "'";
}

function pyLit(v: any): string {
  if (v === null || v === undefined) return "None";
  if (typeof v === "boolean") return v ? "True" : "False";
  if (typeof v === "number") return String(v);
  return '"' + String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

function formatSampleRows(table: string, rows: any[], ext: string): string {
  const cols = sampleColumns(rows);
  if (ext === "sql") {
    const colSql = cols.map((c) => "`" + c + "`").join(", ");
    const vals = rows.map((r) => "  (" + cols.map((c) => sqlLit(r[c])).join(", ") + ")").join(",\n");
    return `INSERT INTO \`${table}\` (${colSql}) VALUES\n${vals};\n`;
  }
  if (ext === "php") {
    const items = rows.map((r) => "    [" + cols.map((c) => `'${c}' => ` + phpLit(r[c])).join(", ") + "]").join(",\n");
    return `[\n${items},\n]\n`;
  }
  if (ext === "py") {
    const items = rows.map((r) => "    {" + cols.map((c) => `"${c}": ` + pyLit(r[c])).join(", ") + "}").join(",\n");
    return `[\n${items},\n]\n`;
  }
  const items = rows.map((r) => "  {" + cols.map((c) => `"${c}": ` + JSON.stringify(r[c] ?? null)).join(", ") + "}").join(",\n");
  return `[\n${items}\n]\n`;
}

export function deactivate(): void {}
