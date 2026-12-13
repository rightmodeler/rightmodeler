import githubExtension from "@github-tools/eve-extension";

// An exact list rather than a preset, so a preset that grows in a later
// release cannot hand the agent a new write tool.
export default githubExtension({
  include: [
    "compareCommits",
    "createBranch",
    "createPullRequest",
    "getCommit",
    "getFileContent",
    "getPullRequest",
    "getRepository",
    "listBranches",
    "listPullRequestFiles",
    "updatePullRequest",
  ],
});
