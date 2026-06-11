import * as vscode from "vscode";

async function readText(uri: vscode.Uri): Promise<string | null> {
  try {
    const bytes = await vscode.workspace.fs.readFile(uri);
    return Buffer.from(bytes).toString("utf-8");
  } catch {
    return null;
  }
}

function looksLikeDbUrl(value: string): boolean {
  return /^(postgres|postgresql|mysql|mariadb|sqlite|sqlite3):\/\//i.test(value.trim());
}

function stripQuotes(value: string): string {
  return value.trim().replace(/^["']|["']$/g, "").trim();
}

function findDatabaseUrlInEnv(content: string): string | null {
  const re = /^\s*(?:export\s+)?DATABASE_URL\s*=\s*(.+)\s*$/im;
  const match = re.exec(content);
  if (match) {
    const value = stripQuotes(match[1]);
    if (looksLikeDbUrl(value)) {
      return value;
    }
  }
  return null;
}

function findAnyDbUrl(content: string): string | null {
  const re = /\b(?:postgres|postgresql|mysql|mariadb|sqlite|sqlite3):\/\/[^\s"'`]+/i;
  const match = re.exec(content);
  return match ? match[0] : null;
}

function buildDbUrlFromComposeEnv(content: string): string | null {
  const user = /POSTGRES_USER\s*[:=]\s*["']?([^\s"'#]+)/i.exec(content);
  const pass = /POSTGRES_PASSWORD\s*[:=]\s*["']?([^\s"'#]+)/i.exec(content);
  const db = /POSTGRES_DB\s*[:=]\s*["']?([^\s"'#]+)/i.exec(content);
  if (user && db) {
    const u = encodeURIComponent(user[1]);
    const p = pass ? `:${encodeURIComponent(pass[1])}` : "";
    return `postgres://${u}${p}@localhost:5432/${encodeURIComponent(db[1])}`;
  }
  const muser = /MYSQL_USER\s*[:=]\s*["']?([^\s"'#]+)/i.exec(content);
  const mpass = /MYSQL_PASSWORD\s*[:=]\s*["']?([^\s"'#]+)/i.exec(content);
  const mdb = /MYSQL_DATABASE\s*[:=]\s*["']?([^\s"'#]+)/i.exec(content);
  if (muser && mdb) {
    const u = encodeURIComponent(muser[1]);
    const p = mpass ? `:${encodeURIComponent(mpass[1])}` : "";
    return `mysql://${u}${p}@localhost:3306/${encodeURIComponent(mdb[1])}`;
  }
  return null;
}

async function envFileUrls(): Promise<string | null> {
  const files = await vscode.workspace.findFiles(
    "**/{.env,.env.local}",
    "**/node_modules/**",
    10,
  );
  for (const uri of files) {
    const content = await readText(uri);
    if (content) {
      const url = findDatabaseUrlInEnv(content);
      if (url) {
        return url;
      }
    }
  }
  return null;
}

async function composeUrls(): Promise<string | null> {
  const files = await vscode.workspace.findFiles(
    "**/{docker-compose,compose}.{yml,yaml}",
    "**/node_modules/**",
    10,
  );
  for (const uri of files) {
    const content = await readText(uri);
    if (!content) {
      continue;
    }
    const direct = findDatabaseUrlInEnv(content) || findAnyDbUrl(content);
    if (direct) {
      return direct;
    }
    const built = buildDbUrlFromComposeEnv(content);
    if (built) {
      return built;
    }
  }
  return null;
}

async function prismaUrls(): Promise<string | null> {
  const files = await vscode.workspace.findFiles(
    "**/schema.prisma",
    "**/node_modules/**",
    10,
  );
  for (const uri of files) {
    const content = await readText(uri);
    if (!content) {
      continue;
    }
    const dsBlock = /datasource\s+\w+\s*\{([\s\S]*?)\}/i.exec(content);
    const block = dsBlock ? dsBlock[1] : content;
    const directUrl = /url\s*=\s*"([^"]+)"/i.exec(block);
    if (directUrl && looksLikeDbUrl(directUrl[1])) {
      return directUrl[1];
    }
    const envRef = /url\s*=\s*env\(\s*"([^"]+)"\s*\)/i.exec(block);
    if (envRef) {
      const varName = envRef[1];
      const envFiles = await vscode.workspace.findFiles(
        "**/.env",
        "**/node_modules/**",
        10,
      );
      const re = new RegExp(
        `^\\s*(?:export\\s+)?${varName}\\s*=\\s*(.+)\\s*$`,
        "im",
      );
      for (const envUri of envFiles) {
        const envContent = await readText(envUri);
        if (!envContent) {
          continue;
        }
        const m = re.exec(envContent);
        if (m) {
          const value = stripQuotes(m[1]);
          if (looksLikeDbUrl(value)) {
            return value;
          }
        }
      }
    }
  }
  return null;
}

export async function detectWorkspaceDbUrl(): Promise<string | null> {
  if (!vscode.workspace.workspaceFolders?.length) {
    return null;
  }
  return (
    (await envFileUrls()) ||
    (await composeUrls()) ||
    (await prismaUrls()) ||
    null
  );
}
