import * as vscode from "vscode";
import { SeedbaseClient } from "@seedbase/client";

export class ProjectItem extends vscode.TreeItem {
  constructor(public readonly project: Record<string, any>) {
    super(String(project.name || project.id || "Project"), vscode.TreeItemCollapsibleState.Collapsed);
    this.id = `project:${project.id}`;
    this.contextValue = "project";
    this.iconPath = new vscode.ThemeIcon("database");
    this.tooltip = String(project.description || project.name || project.id || "");
  }
}

export class GenerationItem extends vscode.TreeItem {
  constructor(
    public readonly generation: Record<string, any>,
    public readonly projectId?: string,
  ) {
    const genId = String(generation.id || "");
    const name = generation.name ? String(generation.name) : genId.slice(0, 8);
    const status = String(generation.status || "unknown");
    super(`${name} · ${status}`, vscode.TreeItemCollapsibleState.None);
    this.id = `generation:${genId}`;
    this.contextValue = "generation";
    this.iconPath = statusIcon(status);
    const created = generation.created_at || generation.created || null;
    if (created) {
      const date = new Date(String(created));
      if (!Number.isNaN(date.getTime())) {
        this.description = date.toLocaleString();
      }
    }
    this.tooltip = `Generation ${genId}\nStatus: ${status}`;
  }
}

export class EmptyGenerationsItem extends vscode.TreeItem {
  constructor() {
    super("No generations yet — click ▶ to generate", vscode.TreeItemCollapsibleState.None);
    this.iconPath = new vscode.ThemeIcon("info");
    this.tooltip = "This project has no generations. Generate data first.";
  }
}

function statusIcon(status: string): vscode.ThemeIcon {
  switch (status) {
    case "completed":
      return new vscode.ThemeIcon("pass", new vscode.ThemeColor("testing.iconPassed"));
    case "failed":
      return new vscode.ThemeIcon("error", new vscode.ThemeColor("testing.iconFailed"));
    case "cancelled":
      return new vscode.ThemeIcon("circle-slash");
    case "pending":
    case "running":
      return new vscode.ThemeIcon("sync");
    default:
      return new vscode.ThemeIcon("circle-outline");
  }
}

export class SeedbaseTreeProvider implements vscode.TreeDataProvider<vscode.TreeItem> {
  private readonly emitter = new vscode.EventEmitter<vscode.TreeItem | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(private readonly getClient: () => Promise<SeedbaseClient | null>) {}

  refresh(): void {
    this.emitter.fire(undefined);
  }

  getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: vscode.TreeItem): Promise<vscode.TreeItem[]> {
    const client = await this.getClient();
    if (!client) {
      return [];
    }
    if (!element) {
      const projects = await client.listProjects();
      return projects.map((project) => new ProjectItem(project));
    }
    if (element instanceof ProjectItem) {
      const generations = await client.listGenerations(String(element.project.id));
      if (!generations.length) {
        return [new EmptyGenerationsItem()];
      }
      return generations.map(
        (generation) => new GenerationItem(generation, String(element.project.id)),
      );
    }
    return [];
  }
}
