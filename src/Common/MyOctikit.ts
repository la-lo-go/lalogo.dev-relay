import dotenv = require("dotenv");
import crypto = require("crypto");
import { Octokit } from "@octokit/rest";

dotenv.config();

const OWNER = process.env.OWNER!;

const USERINFO = {
  name: OWNER,
  email: process.env.AUTHOR_EMAIL!,
};

const octokit = new Octokit({
  auth: process.env.GITHUB_TOKEN!,
});

export class MyOctokit {
  static async GetGitFile(
    owner: string,
    repo: string,
    path: string
  ): Promise<any> {
    return await octokit.request(
      `GET /repos/${owner}/${repo}/contents/${path}`,
      {
        owner: owner,
        repo: repo,
        path: path,
      }
    );
  }

  static async PushFile(
    owner: string,
    repo: string,
    path: string,
    fileContent: string
  ): Promise<void> {
    const base64Content = Buffer.from(fileContent).toString("base64");

    try {
      await octokit.repos.createOrUpdateFileContents({
        owner: owner,
        repo: repo,
        path: path,
        message: `[BOT] Commit updated ${path}`,
        content: base64Content,
        committer: { ...USERINFO },
        author: { ...USERINFO },
        sha: await this.GetGitFileSha(owner, repo, path),
      });
    } catch (error) {
      console.log(`Error pushing file ${path}: ${error}`);
    }
  }

  static async GetGitFileSha(
    owner: string,
    repo: string,
    path: string
  ): Promise<string | undefined> {
    try {
      const response = await this.GetGitFile(owner, repo, path);
      return response.data.sha;
    } catch (error) {
      // if the file doesn't exist
      return undefined;
    }
  }

  // Writes the full desired state under ownedPrefixes as ONE atomic commit
  // (adds + edits + deletes via the Git Data API), so a sync triggers at
  // most one Cloudflare Pages build. Paths outside ownedPrefixes are never
  // touched. Returns committed: false when there is nothing to change.
  static async PushTree(
    owner: string,
    repo: string,
    branch: string,
    desired: Map<string, Buffer>,
    ownedPrefixes: string[],
    message: string
  ): Promise<PushTreeResult> {
    for (let attempt = 0; ; attempt++) {
      const ref = await octokit.git.getRef({
        owner,
        repo,
        ref: `heads/${branch}`,
      });
      const headSha = ref.data.object.sha;

      const headCommit = await octokit.git.getCommit({
        owner,
        repo,
        commit_sha: headSha,
      });
      const baseTreeSha = headCommit.data.tree.sha;

      const baseTree = await octokit.git.getTree({
        owner,
        repo,
        tree_sha: baseTreeSha,
        recursive: "true",
      });
      if (baseTree.data.truncated) {
        // Never compute deletions from a partial listing
        throw new Error(
          "Recursive tree listing was truncated; aborting sync to avoid blind deletions"
        );
      }

      const current = new Map<string, string>();
      for (const item of baseTree.data.tree) {
        if (
          item.type === "blob" &&
          item.path &&
          item.sha &&
          ownedPrefixes.some((prefix) => item.path!.startsWith(prefix))
        ) {
          current.set(item.path, item.sha);
        }
      }

      const entries: any[] = [];
      const updated: string[] = [];
      for (const [path, content] of desired) {
        if (current.get(path) === GitBlobSha(content)) continue;

        const blob = await octokit.git.createBlob({
          owner,
          repo,
          content: content.toString("base64"),
          encoding: "base64",
        });
        entries.push({
          path,
          mode: "100644",
          type: "blob",
          sha: blob.data.sha,
        });
        updated.push(path);
      }

      const deleted: string[] = [];
      for (const path of current.keys()) {
        if (!desired.has(path)) {
          entries.push({ path, mode: "100644", type: "blob", sha: null });
          deleted.push(path);
        }
      }

      if (entries.length === 0) {
        return { committed: false, updated: [], deleted: [] };
      }

      const newTree = await octokit.git.createTree({
        owner,
        repo,
        base_tree: baseTreeSha,
        tree: entries,
      });

      const newCommit = await octokit.git.createCommit({
        owner,
        repo,
        message: `${message} (${updated.length} updated, ${deleted.length} deleted)`,
        tree: newTree.data.sha,
        parents: [headSha],
        author: { ...USERINFO },
        committer: { ...USERINFO },
      });

      try {
        await octokit.git.updateRef({
          owner,
          repo,
          ref: `heads/${branch}`,
          sha: newCommit.data.sha,
        });
      } catch (error) {
        // Non-fast-forward: someone pushed while we built the tree
        if (attempt === 0) continue;
        throw error;
      }

      return {
        committed: true,
        commitSha: newCommit.data.sha,
        updated,
        deleted,
      };
    }
  }
}

export interface PushTreeResult {
  committed: boolean;
  commitSha?: string;
  updated: string[];
  deleted: string[];
}

function GitBlobSha(content: Buffer): string {
  return crypto
    .createHash("sha1")
    .update(`blob ${content.length}\0`)
    .update(content)
    .digest("hex");
}
