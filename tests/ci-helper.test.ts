import { access } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { ParsedMail } from "mailparser";
import { fileURLToPath } from "url";
import { CIHelper } from "../lib/ci-helper.js";
import { GitNotes } from "../lib/git-notes.js";
import { getConfig } from "../lib/gitgitgadget-config.js";
import { GitHubGlue, IGitHubUser, IPRComment, IPRCommit, IPullRequestInfo } from "../lib/github-glue.js";
import { IMailMetadata } from "../lib/mail-metadata.js";
import { IPatchSeriesMetadata } from "../lib/patch-series-metadata.js";
import { testSmtpServer } from "test-smtp-server";
import { testCreateRepo, TestRepo } from "./test-lib.js";

const sourceFileName = fileURLToPath(import.meta.url);

// Only show the `console.log()` output when a test failed
declare type AsyncFn = () => Promise<void>;
function testQ(label: string, fn: AsyncFn) {
    test(label, async () => {
        const originalConsoleLog = console.log;
        const mockLog = vi.fn();
        try {
            console.log = mockLog;
            await fn();
        } catch (e) {
            mockLog.mock.calls.forEach((call) => {
                originalConsoleLog(call[0]);
            });
            throw e;
        } finally {
            console.log = originalConsoleLog;
        }
    });
}

const config = getConfig();

const eMailOptions = {
    smtpserver: new testSmtpServer(),
    smtpOpts: "",
};

beforeAll((): void => {
    eMailOptions.smtpserver.startServer(); // start listening
    eMailOptions.smtpOpts = JSON.stringify({
        port: eMailOptions.smtpserver.getPort(),
        secure: true,
        tls: { rejectUnauthorized: false },
    });
});

afterAll((): void => {
    eMailOptions.smtpserver.stopServer(); // terminate server
});

// Mocking class to replace GithubGlue with mock of GitHubGlue

class TestCIHelper extends CIHelper {
    public ghGlue: GitHubGlue; // not readonly reference
    public addPRCommentCalls: string[][]; // reference mock.calls
    public updatePRCalls: string[][]; // reference mock.calls
    public addPRLabelsCalls: Array<[_: string, labels: string[]]>;
    public removePRLabelCalls: Array<[_: string, label: string]>;

    public constructor(workDir: string, debug = false, gggDir = ".") {
        super(workDir, config, debug, gggDir);
        this.testing = true;
        this.ghGlue = this.github;

        const commentInfo = { id: 1, url: "ok" };
        // eslint-disable-next-line @typescript-eslint/require-await
        const addPRComment = vi.fn(async (): Promise<{ id: number; url: string }> => commentInfo);
        this.ghGlue.addPRComment = addPRComment;
        this.addPRCommentCalls = addPRComment.mock.calls;

        // eslint-disable-next-line @typescript-eslint/require-await
        const updatePR = vi.fn(async (): Promise<number> => 1);
        this.ghGlue.updatePR = updatePR;
        this.updatePRCalls = updatePR.mock.calls;

        // eslint-disable-next-line @typescript-eslint/require-await
        const addPRLabels = vi.fn(async (_: string, labels: string[]): Promise<string[]> => labels);
        this.ghGlue.addPRLabels = addPRLabels;
        this.addPRLabelsCalls = addPRLabels.mock.calls;

        // eslint-disable-next-line @typescript-eslint/require-await
        const removePRLabel = vi.fn(async (_: string, _label: string): Promise<void> => undefined);
        this.ghGlue.removePRLabel = removePRLabel;
        this.removePRLabelCalls = removePRLabel.mock.calls;

        // need keys to authenticate
        // this.ghGlue.ensureAuthenticated = async (): Promise<void> => {};
    }

    public setGHGetPRInfo(o: IPullRequestInfo): void {
        // eslint-disable-next-line @typescript-eslint/require-await
        this.ghGlue.getPRInfo = vi.fn(async (): Promise<IPullRequestInfo> => o);
    }

    public setGHGetPRComment(o: IPRComment): void {
        // eslint-disable-next-line @typescript-eslint/require-await
        this.ghGlue.getPRComment = vi.fn(async (): Promise<IPRComment> => o);
    }

    public setGHGetPRCommits(o: IPRCommit[]): void {
        // eslint-disable-next-line @typescript-eslint/require-await
        this.ghGlue.getPRCommits = vi.fn(async (): Promise<IPRCommit[]> => o);
    }

    public setGHGetGitHubUserInfo(o: IGitHubUser): void {
        // Derive a stable, per-login account id so that distinct logins never
        // share an id (a renamed account would resolve to the same id, which
        // dedicated tests override with their own implementation).
        // eslint-disable-next-line @typescript-eslint/require-await
        this.ghGlue.getGitHubUserInfo = vi.fn(async (login: string): Promise<IGitHubUser> => {
            let hash = 0;
            for (const c of login.toLowerCase()) {
                hash = (hash * 31 + c.charCodeAt(0)) % 2147483647;
            }
            return { ...o, id: hash };
        });
    }

    public addMaxCommitsException(pullRequestURL: string): void {
        this.maxCommitsExceptions = [pullRequestURL];
    }

    public removeMaxCommitsException(): void {
        this.maxCommitsExceptions = [];
    }
}

// Create three repos.
// worktree is a local copy for doing updates and has the config
// info that would normally be in the gitgitgadget repo.  To ensure
// testing isolation, worktree is NOT the repo used for git clone
// tests.  That work is done in gggLocal.

// gggRemote represents the master on github.

// gggLocal represents the empty repo to be used by gitgitgadget.  It
// is empty to ensure nothing needs to be present (worktree would
// have objects present).

async function setupRepos(instance: string): Promise<{ worktree: TestRepo; gggLocal: TestRepo; gggRemote: TestRepo }> {
    const worktree = await testCreateRepo(sourceFileName, `-work-cmt${instance}`);
    const gggLocal = await testCreateRepo(sourceFileName, `-git-lcl${instance}`);
    const gggRemote = await testCreateRepo(sourceFileName, `-git-rmt${instance}`);

    // re-route the URLs
    const url = `https://github.com/gitgitgadget/git`;

    await worktree.git(["config", `url.${gggRemote.workDir}.insteadOf`, url]);
    await gggLocal.git(["config", `url.${gggRemote.workDir}.insteadOf`, url]);

    // set needed config
    await worktree.git(["config", "--add", "gitgitgadget.workDir", gggLocal.workDir]);
    // misc-helper and gitgitgadget use this and ci-helper relies on insteadOf above
    await worktree.git(["config", "--add", "gitgitgadget.publishRemote", gggRemote.workDir]);
    await worktree.git(["config", "--add", "gitgitgadget.smtpUser", "joe_user@example.com"]);
    await worktree.git(["config", "--add", "gitgitgadget.smtpHost", "localhost"]);
    await worktree.git(["config", "--add", "gitgitgadget.smtpPass", "secret"]);
    await worktree.git(["config", "--add", "gitgitgadget.smtpOpts", eMailOptions.smtpOpts]);

    const notes = new GitNotes(gggRemote.workDir);
    await notes.set("", { allowedUsers: ["ggg", "user1"] }, true);

    // Initial empty commit
    const commitA = await gggRemote.commit("A");
    expect(commitA).not.toBeUndefined();

    // Set up fake upstream branches
    await gggRemote.git(["branch", "maint"]);
    await gggRemote.git(["branch", "next"]);
    await gggRemote.git(["branch", "seen"]);

    return { worktree, gggLocal, gggRemote };
}

testQ("setup GitHub Action only fetches open PR heads when requested", async () => {
    const gitConfigParameters = process.env.GIT_CONFIG_PARAMETERS;
    const withoutOpenPRHeads = await setupRepos("setup-no-pr-heads");
    const withOpenPRHeads = await setupRepos("setup-pr-heads");
    const ciWithoutOpenPRHeads = new TestCIHelper(
        withoutOpenPRHeads.gggLocal.workDir,
        false,
        withoutOpenPRHeads.worktree.workDir,
    );
    const getOpenPRsWithoutOpenPRHeads = vi.fn((_repositoryOwner: string) => Promise.resolve<IPullRequestInfo[]>([]));
    ciWithoutOpenPRHeads.ghGlue.getOpenPRs = getOpenPRsWithoutOpenPRHeads;

    await ciWithoutOpenPRHeads.setupGitHubAction({ needsUpstreamBranches: true });

    expect(getOpenPRsWithoutOpenPRHeads).not.toHaveBeenCalled();
    expect(await withoutOpenPRHeads.gggLocal.revParse("refs/remotes/upstream/seen")).toEqual(
        await withoutOpenPRHeads.gggRemote.revParse("seen"),
    );

    const ciWithOpenPRHeads = new TestCIHelper(
        withOpenPRHeads.gggLocal.workDir,
        false,
        withOpenPRHeads.worktree.workDir,
    );
    const getOpenPRsWithOpenPRHeads = vi.fn((_repositoryOwner: string) => Promise.resolve<IPullRequestInfo[]>([]));
    ciWithOpenPRHeads.ghGlue.getOpenPRs = getOpenPRsWithOpenPRHeads;

    await ciWithOpenPRHeads.setupGitHubAction({
        needsOpenPRHeads: true,
        needsUpstreamBranches: true,
    });

    expect(getOpenPRsWithOpenPRHeads.mock.calls.map(([owner]) => owner)).toEqual(config.app.installedOn);
    if (gitConfigParameters === undefined) {
        delete process.env.GIT_CONFIG_PARAMETERS;
    } else {
        process.env.GIT_CONFIG_PARAMETERS = gitConfigParameters;
    }
});

/**
 * Check the mail server for an email.
 *
 * @param messageId string to search for
 */
async function checkMsgId(messageId: string): Promise<boolean> {
    const mails = eMailOptions.smtpserver.getEmails();

    for (const mail of mails) {
        const parsed = await mail.getParsed();
        if (parsed.messageId?.match(messageId)) {
            return true;
        }
    }

    return false;
}

/**
 * Get a parsed email from the mail server.
 *
 * @param messageId string to search for
 * @returns ParsedMail
 */
async function getMail(messageId: string): Promise<ParsedMail> {
    const mails = eMailOptions.smtpserver.getEmails();

    for (const mail of mails) {
        const parsed = await mail.getParsed();
        if (parsed.messageId?.match(messageId)) {
            return parsed;
        }
    }

    throw new Error(`Message ${messageId} not found`);
}

testQ("identify merge that integrated some commit", async () => {
    const repo = await testCreateRepo(sourceFileName);

    /*
     * Create a branch structure like this:
     *
     * a - b ----- c - d
     *   \       /   /
     *   | e ----- f
     *   \       /
     *     g - h
     */
    const commitA = await repo.commit("a");
    const commitG = await repo.commit("g");
    const commitH = await repo.commit("h");
    await repo.git(["reset", "--hard", commitA]);
    const commitE = await repo.commit("e");
    const commitF = await repo.merge("f", commitH);
    await repo.git(["reset", "--hard", commitA]);
    const commitB = await repo.commit("b");
    const commitC = await repo.merge("c", commitE);
    const commitD = await repo.merge("d", commitF);
    await repo.git(["update-ref", "refs/remotes/upstream/seen", commitD]);

    const ci = new CIHelper(repo.workDir, config, true);
    expect(commitB).not.toBeUndefined();
    expect(await ci.identifyMergeCommit("seen", commitG)).toEqual(commitD);
    expect(await ci.identifyMergeCommit("seen", commitE)).toEqual(commitC);
    expect(await ci.identifyMergeCommit("seen", commitH)).toEqual(commitD);
});

testQ("identify upstream commit", async () => {
    // initialize test worktree and gitgitgadget remote
    const worktree = await testCreateRepo(sourceFileName, "-worktree");
    const gggRemote = await testCreateRepo(sourceFileName, "-gitgitgadget");

    // re-route the URLs
    await worktree.git(["config", `url.${gggRemote.workDir}.insteadOf`, "https://github.com/gitgitgadget/git"]);

    // Set up fake upstream branches
    const commitA = await gggRemote.commit("A");
    expect(commitA).not.toBeUndefined();
    await gggRemote.git(["branch", "maint"]);
    await gggRemote.git(["branch", "next"]);
    await gggRemote.git(["branch", "seen"]);

    // Now come up with a local change
    await worktree.git(["pull", gggRemote.workDir, "master"]);
    const commitB = await worktree.commit("b");

    // "Contribute" it via a PullRequest
    const pullRequestURL = "https://example.com/pull/123";
    const messageID = "fake-1st-mail@example.com";
    const notes = new GitNotes(worktree.workDir);
    await notes.appendCommitNote(commitB, messageID);
    const bMeta = {
        messageID,
        originalCommit: commitB,
        pullRequestURL,
    } as IMailMetadata;
    await notes.set(messageID, bMeta);

    // "Apply" the patch, and merge it
    await gggRemote.newBranch("gg/via-pull-request");
    const commitBNew = await gggRemote.commit("B");
    await gggRemote.git(["checkout", "seen"]);
    await gggRemote.git(["merge", "--no-ff", "gg/via-pull-request"]);

    // Update the `mail-to-commit` notes ref, at least the part we care about
    const mail2CommitNotes = new GitNotes(gggRemote.workDir, "refs/notes/mail-to-commit");
    await mail2CommitNotes.setString(messageID, commitBNew);

    // "publish" the gitgitgadget notes
    await worktree.git(["push", gggRemote.workDir, notes.notesRef]);

    const ci = new TestCIHelper(worktree.workDir);
    expect(await ci.identifyUpstreamCommit(commitB)).toEqual(commitBNew);

    expect(await ci.updateCommitMapping(messageID)).toBeTruthy();
    const bMetaNew = await notes.get<IMailMetadata>(messageID);
    expect(bMetaNew).not.toBeUndefined();
    expect(bMetaNew?.originalCommit).toEqual(commitB);
    expect(bMetaNew?.commitInGitGit).toEqual(commitBNew);
});

testQ("handlePR comments when a branch first integrates a PR", async () => {
    const { ci, pullRequestURL } = await mockHandlePR("-mi-new");
    await ci.handlePR(pullRequestURL, { allowedUsers: [] });
    expect(ci.addPRCommentCalls.some(([, body]) => /integrated into seen/.test(body))).toBe(true);
});

testQ("handlePR does not re-comment when an integration merge commit changes", async () => {
    const { ci, pullRequestURL } = await mockHandlePR("-mi-old", { seen: "0".repeat(40) });
    await ci.handlePR(pullRequestURL, { allowedUsers: [] });
    expect(ci.addPRCommentCalls.some(([, body]) => /integrated into seen/.test(body))).toBe(false);
});

testQ("handlePR comments and removes the label when a PR drops out of a branch", async () => {
    const { ci, pullRequestURL } = await mockHandlePR("-mi-out", { seen: "0".repeat(40) });
    // eslint-disable-next-line @typescript-eslint/require-await
    ci.identifyMergeCommit = async (): Promise<string | undefined> => undefined;
    await ci.handlePR(pullRequestURL, { allowedUsers: [] });
    expect(ci.removePRLabelCalls.map(([, label]) => label)).toContain("seen");
    expect(ci.addPRCommentCalls.some(([, body]) => /no longer integrated into seen/.test(body))).toBe(true);
    // The branch entry must actually be dropped from the persisted notes,
    // not just labelled/commented; otherwise we would re-comment forever.
    expect((await ci.getPRMetadata(pullRequestURL))?.mergedIntoUpstream?.seen).toBeUndefined();
});

async function mockHandlePR(
    suffix: string,
    mergedIntoUpstream?: { [branch: string]: string },
): Promise<{ ci: TestCIHelper; pullRequestURL: string }> {
    const repo = await testCreateRepo(sourceFileName, suffix);
    const remote = await testCreateRepo(sourceFileName, `${suffix}-rmt`);
    await repo.git(["config", `url.${remote.workDir}.insteadOf`, "https://github.com/gitgitgadget/git"]);

    const pullRequestURL = "https://github.com/gitgitgadget/git/pull/1";
    const messageID = "msg@example.com";
    const commitInGitGit = "cafef00d".repeat(5);

    await new GitNotes(repo.workDir).set<IPatchSeriesMetadata>(pullRequestURL, {
        pullRequestURL,
        baseCommit: "0".repeat(40),
        baseLabel: "x:master",
        headCommit: "0".repeat(40),
        headLabel: "y:branch",
        iteration: 1,
        coverLetterMessageId: messageID,
        ...(mergedIntoUpstream ? { mergedIntoUpstream } : {}),
    });

    // skipUpdate=true skips all the git plumbing (notes fetch, branch
    // fetch); stub the lookups that handlePR depends on so we only
    // exercise the "previous integration" decision.
    const ci = new TestCIHelper(repo.workDir, true);
    /* eslint-disable @typescript-eslint/require-await */
    ci.getMessageIdForOriginalCommit = async (): Promise<string> => messageID;
    ci.getMailMetadata = async (): Promise<IMailMetadata> => ({ messageID, commitInGitGit });
    ci.identifyMergeCommit = async (b: string): Promise<string | undefined> =>
        b === "seen" ? "deadbeef".repeat(5) : undefined;
    /* eslint-enable @typescript-eslint/require-await */

    return { ci, pullRequestURL };
}

testQ("handle comment allow basic test", async () => {
    const { worktree, gggLocal } = await setupRepos("a1");

    // Ready to start testing
    const ci = new TestCIHelper(gggLocal.workDir, false, worktree.workDir);
    const prNumber = 59;

    // GitHubGlue Responses
    const comment = {
        author: "ggg", // set in setupRepos
        authorId: 1,
        body: "/allow  user2",
        prNumber,
    };
    const user = {
        email: "user2@example.com",
        login: "user2",
        name: "User Two",
        type: "basic",
        id: 0,
    };

    ci.setGHGetPRComment(comment);
    ci.setGHGetGitHubUserInfo(user);

    await ci.handleComment("gitgitgadget", 433865360);
    expect(ci.addPRCommentCalls[0][1]).toMatch(/is now allowed to use GitGitGadget/);
});

testQ("handle comment allow fail invalid user", async () => {
    const { worktree, gggLocal } = await setupRepos("a2");

    const ci = new TestCIHelper(gggLocal.workDir, false, worktree.workDir);
    const prNumber = 59;

    const comment = {
        author: "ggg",
        authorId: 1,
        body: "/allow  bad_@@@@",
        prNumber,
    };

    ci.setGHGetPRComment(comment);

    await expect(ci.handleComment("gitgitgadget", 433865360)).rejects.toThrow(/is not a valid GitHub username/);
    expect(ci.addPRCommentCalls[0][1]).toMatch(/is not a valid GitHub username/);
});

testQ("handle comment allow no public email", async () => {
    const { worktree, gggLocal } = await setupRepos("a3");

    const ci = new TestCIHelper(gggLocal.workDir, false, worktree.workDir);
    const prNumber = 59;

    const comment = {
        author: "ggg",
        authorId: 1,
        body: "/allow   bad",
        prNumber,
    };
    const user: IGitHubUser = {
        email: null,
        login: "noEmail",
        name: "no email",
        type: "basic",
        id: 0,
    };

    ci.setGHGetPRComment(comment);
    ci.setGHGetGitHubUserInfo(user);

    await ci.handleComment("gitgitgadget", 433865360);
    expect(ci.addPRCommentCalls[0][1]).toMatch(/is now allowed to use GitGitGadget/);
    expect(ci.addPRCommentCalls[0][1]).toMatch(/no public email address set/);
});

testQ("handle comment allow already allowed", async () => {
    const { worktree, gggLocal } = await setupRepos("a4");

    const ci = new TestCIHelper(gggLocal.workDir, false, worktree.workDir);
    const prNumber = 59;

    // GitHubGlue Responses
    const comment = {
        author: "ggg",
        authorId: 1,
        body: "/allow  ggg",
        prNumber,
    };
    const user = {
        email: "bad@example.com",
        login: "ggg",
        name: "not so bad",
        type: "basic",
        id: 0,
    };

    ci.setGHGetPRComment(comment);
    ci.setGHGetGitHubUserInfo(user);

    await ci.handleComment("gitgitgadget", 433865360);
    expect(ci.addPRCommentCalls[0][1]).toMatch(/already allowed to use GitGitGadget/);
});

testQ("handle comment allow no name specified (with trailing white space)", async () => {
    const { worktree, gggLocal } = await setupRepos("a5");

    const ci = new TestCIHelper(gggLocal.workDir, false, worktree.workDir);
    const prNumber = 59;

    // GitHubGlue Responses
    const comment = {
        author: "ggg",
        authorId: 1,
        body: "/allow   ",
        prNumber,
    };
    const user = {
        email: "bad@example.com",
        login: "ggg",
        name: "not so bad",
        type: "basic",
        id: 0,
    };
    const prInfo = {
        author: "ggg",
        authorId: 1,
        baseCommit: "A",
        baseLabel: "gitgitgadget:next",
        baseOwner: "gitgitgadget",
        baseRepo: "git",
        body: "Super body",
        hasComments: true,
        headCommit: "B",
        headLabel: "somebody:master",
        mergeable: true,
        number: prNumber,
        pullRequestURL: "https://github.com/gitgitgadget/git/pull/59",
        title: "Submit a fun fix",
        draft: false,
    };

    ci.setGHGetPRInfo(prInfo);
    ci.setGHGetPRComment(comment);
    ci.setGHGetGitHubUserInfo(user);

    await ci.handleComment("gitgitgadget", 433865360);
    expect(ci.addPRCommentCalls[0][1]).toMatch(/already allowed to use GitGitGadget/);
});

testQ("handle comment disallow basic test", async () => {
    const { worktree, gggLocal } = await setupRepos("d1");

    const ci = new TestCIHelper(gggLocal.workDir, false, worktree.workDir);
    const prNumber = 59;

    // GitHubGlue Responses
    const comment = {
        author: "ggg",
        authorId: 1,
        body: "/disallow  user1 ",
        prNumber,
    };
    const user = {
        email: "user1@example.com",
        login: "user1",
        name: "not so bad",
        type: "basic",
        id: 0,
    };

    ci.setGHGetPRComment(comment);
    ci.setGHGetGitHubUserInfo(user);

    await ci.handleComment("gitgitgadget", 433865360);
    expect(ci.addPRCommentCalls[0][1]).toMatch(/is no longer allowed to use GitGitGadget/);
});

testQ("handle comment disallow was not allowed", async () => {
    const { worktree, gggLocal } = await setupRepos("d2");

    const ci = new TestCIHelper(gggLocal.workDir, false, worktree.workDir);
    const prNumber = 59;

    // GitHubGlue Responses
    const comment = {
        author: "ggg",
        authorId: 1,
        body: "/disallow  unknown1 ",
        prNumber,
    };

    ci.setGHGetPRComment(comment);

    await ci.handleComment("gitgitgadget", 433865360);
    expect(ci.addPRCommentCalls[0][1]).toMatch(/already not allowed to use GitGitGadget/);
});

testQ("handle comment submit not author", async () => {
    const { worktree, gggLocal } = await setupRepos("s1");

    const ci = new TestCIHelper(gggLocal.workDir, false, worktree.workDir);
    const prNumber = 59;

    // GitHubGlue Responses
    const comment = {
        author: "ggg",
        authorId: 1,
        body: "/submit   ",
        prNumber,
    };
    const user = {
        email: "bad@example.com",
        login: "ggg",
        name: "ee cummings",
        type: "basic",
        id: 0,
    };
    const prInfo = {
        author: "ggNOTg",
        authorId: 1,
        baseCommit: "A",
        baseLabel: "gitgitgadget:next",
        baseOwner: "gitgitgadget",
        baseRepo: "git",
        body: "Super body",
        hasComments: true,
        headCommit: "B",
        headLabel: "somebody:master",
        mergeable: true,
        number: prNumber,
        pullRequestURL: "https://github.com/gitgitgadget/git/pull/59",
        title: "Submit a fun fix",
        draft: false,
    };

    ci.setGHGetPRInfo(prInfo);
    ci.setGHGetPRComment(comment);
    ci.setGHGetGitHubUserInfo(user);

    await expect(ci.handleComment("gitgitgadget", 433865360)).rejects.toThrow(/Only the owner of a PR can submit/);
    expect(ci.addPRCommentCalls[0][1]).toMatch(/Only the owner of a PR can submit/);
});

testQ("handle comment submit not mergeable", async () => {
    const { worktree, gggLocal } = await setupRepos("s2");

    const ci = new TestCIHelper(gggLocal.workDir, false, worktree.workDir);
    const prNumber = 59;

    // GitHubGlue Responses
    const comment = {
        author: "ggg",
        authorId: 1,
        body: "/submit   ",
        prNumber,
    };
    const user = {
        email: "bad@example.com",
        login: "ggg",
        name: "ee cummings",
        type: "basic",
        id: 0,
    };
    const prInfo = {
        author: "ggg",
        authorId: 1,
        baseCommit: "A",
        baseLabel: "gitgitgadget:next",
        baseOwner: "gitgitgadget",
        baseRepo: "git",
        body: "Super body",
        hasComments: true,
        headCommit: "B",
        headLabel: "somebody:master",
        mergeable: false,
        number: prNumber,
        pullRequestURL: "https://github.com/gitgitgadget/git/pull/59",
        title: "Do Not Submit a fun fix",
        draft: false,
    };

    ci.setGHGetPRInfo(prInfo);
    ci.setGHGetPRComment(comment);
    ci.setGHGetGitHubUserInfo(user);

    await expect(ci.handleComment("gitgitgadget", 433865360)).rejects.toThrow(/does not merge cleanly/);
    expect(ci.addPRCommentCalls[0][1]).toMatch(/does not merge cleanly/);
});

testQ("handle multiple submit comments with email success", async () => {
    const { worktree, gggLocal, gggRemote } = await setupRepos("s3");

    const ci = new TestCIHelper(gggLocal.workDir, false, worktree.workDir);
    const prNumber = 59;

    const template = "fine template\r\nnew line";
    // add template to master repo and establish base
    await gggRemote.commit("temple", ".github//PULL_REQUEST_TEMPLATE.md", template);
    const commitBase = await gggRemote.revParse("HEAD");
    expect(commitBase).not.toBeUndefined();

    // Now come up with a local change
    await worktree.git(["pull", gggRemote.workDir, "master"]);
    const commitV1 = await worktree.commit("version1_part1");

    // get the pr refs in place
    const pullRequestRef = `refs/pull/${prNumber}`;
    await gggRemote.git([
        "fetch",
        worktree.workDir,
        `refs/heads/master:${pullRequestRef}/head`,
        `refs/heads/master:${pullRequestRef}/merge`,
    ]); // fake merge

    // GitHubGlue Responses
    const comment = {
        author: "ggg",
        authorId: 1,
        body: "/submit   ",
        prNumber,
    };
    const user = {
        email: "ggg@example.com",
        login: "ggg",
        name: "e. e. cummings",
        type: "basic",
        id: 0,
    };
    const commits = [
        {
            author: {
                email: "ggg@example.com",
                login: "ggg",
                name: "e. e. cummings",
            },
            commit: "BA55FEEDBEEF",
            committer: {
                email: "ggg@example.com",
                login: "ggg",
                name: "e. e. cummings",
            },
            message: "Submit ok\n\nSuccinct message\n\nSigned-off-by: x",
            parentCount: 1,
        },
    ];
    const prInfo = {
        author: "ggg",
        authorId: 1,
        baseCommit: commitBase,
        baseLabel: "gitgitgadget:next",
        baseOwner: "gitgitgadget",
        baseRepo: "git",
        body: `Super body\r\n${template}\r\nCc: Copy One <copy@cat.com>\r\nCc: Copy Two <copycat@cat.com>`,
        hasComments: true,
        headCommit: commitV1,
        headLabel: "somebody:master",
        mergeable: true,
        number: prNumber,
        pullRequestURL: "https://github.com/gitgitgadget/git/pull/59",
        title: "Submit a fun fix",
        draft: false,
    };

    ci.setGHGetPRInfo(prInfo);
    ci.setGHGetPRComment(comment);
    ci.setGHGetPRCommits(commits);
    ci.setGHGetGitHubUserInfo(user);

    await ci.handleComment("gitgitgadget", 433865360);
    expect(ci.addPRCommentCalls[0][1]).toMatch(/Submitted as/);

    const msgId = ci.addPRCommentCalls[0][1].match(/\[(.*)\]/);
    expect(msgId).not.toBeUndefined();
    let firstMsgId = "";

    if (msgId && msgId[1]) {
        const msgFound = await checkMsgId(msgId[1]);
        expect(msgFound).toBeTruthy();
        firstMsgId = msgId[1];
    }

    prInfo.headCommit = await worktree.commit("version2_part1"); // add a version and part
    ci.setGHGetPRInfo(prInfo);

    await gggRemote.git([
        "fetch",
        worktree.workDir,
        `refs/heads/master:${pullRequestRef}/head`,
        `refs/heads/master:${pullRequestRef}/merge`,
    ]); // add to remote

    await ci.handleComment("gitgitgadget", 433865360);

    // Add a new version and two parts
    await worktree.commit("version3_part1");
    prInfo.headCommit = await worktree.commit("version3_part2");
    ci.setGHGetPRInfo(prInfo);

    await gggRemote.git([
        "fetch",
        worktree.workDir,
        `refs/heads/master:${pullRequestRef}/head`,
        `refs/heads/master:${pullRequestRef}/merge`,
    ]); // add to remote

    await ci.handleComment("gitgitgadget", 433865360);

    // verify the two submits are replying to the original email

    const msgId2 = ci.addPRCommentCalls[1][1].match(/\[(.*)\]/);
    expect(msgId2).not.toBeUndefined();
    const msgId3 = ci.addPRCommentCalls[2][1].match(/\[(.*)\]/);
    expect(msgId3).not.toBeUndefined();

    if (msgId2 && msgId2[1] && msgId3 && msgId3[1]) {
        expect((await getMail(msgId2[1])).inReplyTo).toMatch(firstMsgId);
        expect((await getMail(msgId3[1])).inReplyTo).toMatch(firstMsgId);
    } else {
        const mails = eMailOptions.smtpserver.getEmails();

        for (const mail of mails) {
            // print some diagnostics
            const parsed = await mail.getParsed();
            console.log("subject: ", parsed.subject);
            console.log("messageId: ", parsed.messageId);
            console.log("inReplyTo: ", parsed.inReplyTo);
            console.log("references: ", parsed.references);
            console.log("text: ", parsed.text);
        }

        throw new Error(`Messages not found`);
    }
});

testQ("handle comment preview email success", async () => {
    const { worktree, gggLocal, gggRemote } = await setupRepos("p1");

    const ci = new TestCIHelper(gggLocal.workDir, false, worktree.workDir);
    const prNumber = 59;

    const template = "fine template\nnew line";
    await gggRemote.commit("temple", ".github//PULL_REQUEST_TEMPLATE.md", template);
    const commitA = await gggRemote.revParse("HEAD");
    expect(commitA).not.toBeUndefined();

    // Now come up with a local change
    await worktree.git(["pull", gggRemote.workDir, "master"]);
    const commitB = await worktree.commit("b");

    // get the pr refs in place
    const pullRequestRef = `refs/pull/${prNumber}`;
    await gggRemote.git([
        "fetch",
        worktree.workDir,
        `refs/heads/master:${pullRequestRef}/head`,
        `refs/heads/master:${pullRequestRef}/merge`,
    ]); // fake merge

    // GitHubGlue Responses
    const comment = {
        author: "ggg",
        authorId: 1,
        body: "/submit   ",
        prNumber,
    };
    const user = {
        email: "preview@example.com",
        login: "ggg",
        name: "e. e. cummings",
        type: "basic",
        id: 0,
    };
    const commits = [
        {
            author: {
                email: "ggg@example.com",
                login: "ggg",
                name: "e. e. cummings",
            },
            commit: "BA55FEEDBEEF",
            committer: {
                email: "ggg@example.com",
                login: "ggg",
                name: "e. e. cummings",
            },
            message: "Submit ok\n\nSigned-off-by: x",
            parentCount: 1,
        },
    ];
    const prInfo = {
        author: "ggg",
        authorId: 1,
        baseCommit: commitA,
        baseLabel: "gitgitgadget:next",
        baseOwner: "gitgitgadget",
        baseRepo: "git",
        body: "There will be a submit email and a preview email.",
        hasComments: true,
        headCommit: commitB,
        headLabel: "somebody:master",
        mergeable: true,
        number: prNumber,
        pullRequestURL: "https://github.com/gitgitgadget/git/pull/59",
        title: "Preview a fun fix",
        draft: false,
    };

    ci.setGHGetPRInfo(prInfo);
    ci.setGHGetPRComment(comment);
    ci.setGHGetPRCommits(commits);
    ci.setGHGetGitHubUserInfo(user);

    await ci.handleComment("gitgitgadget", 433865360);
    expect(ci.addPRCommentCalls[0][1]).toMatch(/Submitted as/);

    const msgId1 = ci.addPRCommentCalls[0][1].match(/\[(.*)\]/);
    expect(msgId1).not.toBeUndefined();
    if (msgId1 && msgId1[1]) {
        const msgFound1 = await checkMsgId(msgId1[1]);
        expect(msgFound1).toBeTruthy();
    }

    comment.body = " /preview";
    ci.setGHGetPRComment(comment);
    await ci.handleComment("gitgitgadget", 433865360); // do it again
    expect(ci.addPRCommentCalls[1][1]).toMatch(/Preview email sent as/);

    const msgId2 = ci.addPRCommentCalls[0][1].match(/\[(.*)\]/);
    expect(msgId2).not.toBeUndefined();
    if (msgId2 && msgId2[1]) {
        const msgFound2 = await checkMsgId(msgId2[1]);
        expect(msgFound2).toBeTruthy();
    }

    await ci.handleComment("gitgitgadget", 433865360); // should still be v2

    const msgId3 = ci.addPRCommentCalls[0][1].match(/\[(.*)\]/);
    expect(msgId3).not.toBeUndefined();
    if (msgId3 && msgId3[1]) {
        const msgFound3 = await checkMsgId(msgId3[1]);
        expect(msgFound3).toBeTruthy();
    }
});

testQ("handle push/comment too many commits fails", async () => {
    const { worktree, gggLocal, gggRemote } = await setupRepos("pu1");

    const ci = new TestCIHelper(gggLocal.workDir, false, worktree.workDir);
    const prNumber = 59;

    const commitA = await gggRemote.revParse("HEAD");
    expect(commitA).not.toBeUndefined();

    // Now come up with a local change
    // this should be in a separate repo from the worktree
    await worktree.git(["pull", gggRemote.workDir, "master"]);
    const commitB = await worktree.commit("b");

    // get the pr refs in place
    const pullRequestRef = `refs/pull/${prNumber}`;
    await gggRemote.git([
        "fetch",
        worktree.workDir,
        `refs/heads/master:${pullRequestRef}/head`,
        `refs/heads/master:${pullRequestRef}/merge`,
    ]); // fake merge

    const commits: IPRCommit[] = [];
    for (let i = 0; i < 40; i++) {
        commits.push({
            author: {
                email: "ggg@example.com",
                login: "ggg",
                name: "e. e. cummings",
            },
            commit: `${i}abc123`,
            committer: {
                email: "ggg@example.com",
                login: "ggg",
                name: "e. e. cummings",
            },
            message: `commit ${i}\n\nSome text\n\nSigned-off-by: x`,
            parentCount: 1,
        });
    }
    // GitHubGlue Responses
    const comment = {
        author: "ggg",
        authorId: 1,
        body: "/submit   ",
        prNumber,
    };
    const user = {
        email: "preview@example.com",
        login: "ggg",
        name: "e. e. cummings",
        type: "basic",
        id: 0,
    };
    const prInfo = {
        author: "ggg",
        authorId: 1,
        baseCommit: commitA,
        baseLabel: "gitgitgadget:next",
        baseOwner: "gitgitgadget",
        baseRepo: "git",
        body: "Never seen - too many commits.",
        commits: commits.length,
        hasComments: false,
        headCommit: commitB,
        headLabel: "somebody:master",
        mergeable: true,
        number: prNumber,
        pullRequestURL: "https://github.com/gitgitgadget/git/pull/59",
        title: "Preview a fun fix",
        draft: false,
    };

    ci.setGHGetPRInfo(prInfo);
    ci.setGHGetPRComment(comment);
    ci.setGHGetGitHubUserInfo(user);
    ci.setGHGetPRCommits(commits);

    const failMsg = `The pull request has ${commits.length} commits.`;
    // fail for too many commits on push
    await expect(ci.handlePush("gitgitgadget", 433865360)).rejects.toThrow(/Failing check due/);

    expect(ci.addPRCommentCalls[0][1]).toMatch(failMsg);
    ci.addPRCommentCalls.length = 0;

    // fail for too many commits on submit
    await ci.handleComment("gitgitgadget", 433865360);
    expect(ci.addPRCommentCalls[0][1]).toMatch(failMsg);
    ci.addPRCommentCalls.length = 0;

    ci.addMaxCommitsException(prInfo.pullRequestURL);
    await ci.handleComment("gitgitgadget", 433865360);
    // There will still be a comment, but about upper-case after prefix
    expect(ci.addPRCommentCalls).toHaveLength(1);
    expect(ci.addPRCommentCalls[0][1]).not.toMatch(failMsg);
    ci.removeMaxCommitsException();
    ci.addPRCommentCalls.length = 0;

    // fail for too many commits on preview
    comment.body = " /preview";
    ci.setGHGetPRComment(comment);

    await ci.handleComment("gitgitgadget", 433865360);
    expect(ci.addPRCommentCalls[0][1]).toMatch(failMsg);
    ci.addPRCommentCalls.length = 0;

    // fail for too many commits push new user
    prInfo.author = "starfish";
    comment.author = "starfish";
    user.login = "starfish";
    ci.setGHGetPRInfo(prInfo);
    ci.setGHGetPRComment(comment);
    ci.setGHGetGitHubUserInfo(user);
    ci.setGHGetPRCommits(commits);

    await expect(ci.handlePush("gitgitgadget", 433865360)).rejects.toThrow(/Failing check due/);

    expect(ci.addPRCommentCalls[0][1]).toMatch(/Welcome/);
    expect(ci.addPRCommentCalls[1][1]).toMatch(failMsg);
    expect(ci.addPRLabelsCalls[0][1]).toEqual(["new user"]);
});

testQ("renamed GitHub account stays allowed via immutable account id", async () => {
    const { worktree, gggLocal, gggRemote } = await setupRepos("renamed");

    // after the one-time migration, the notes carry the account id; the
    // stored login "old-name" is stale (the account was renamed to
    // "new-name") and kept only for readability
    const accountId = 424242;
    const notes = new GitNotes(gggRemote.workDir);
    await notes.set("", { allowedUsers: ["ggg", "old-name"], allowedUserIds: [accountId] }, true);

    const ci = new TestCIHelper(gggLocal.workDir, false, worktree.workDir);
    const prNumber = 59;

    const prInfo = {
        author: "new-name",
        authorId: accountId,
        baseCommit: "abc123",
        baseLabel: "gitgitgadget:next",
        baseOwner: "gitgitgadget",
        baseRepo: "git",
        body: "Some body",
        commits: 1,
        hasComments: false,
        headCommit: "def456",
        headLabel: "new-name:master",
        mergeable: true,
        number: prNumber,
        pullRequestURL: "https://github.com/gitgitgadget/git/pull/59",
        title: "A renamed user",
        draft: false,
    };
    ci.setGHGetPRInfo(prInfo);
    ci.setGHGetPRComment({ author: "new-name", authorId: accountId, body: "/test hello", prNumber });
    ci.setGHGetPRCommits([
        {
            author: { email: "new@example.com", login: "new-name", name: "Renamed User" },
            commit: "abc123",
            committer: { email: "new@example.com", login: "new-name", name: "Renamed User" },
            message: "subject\n\nSome text\n\nSigned-off-by: Renamed User <new@example.com>",
            parentCount: 1,
        },
    ]);

    // the renamed user can still run commands
    await ci.handleComment("gitgitgadget", 433865360);
    expect(ci.addPRCommentCalls[0][1]).toMatch(/Received test 'hello'/);
    ci.addPRCommentCalls.length = 0;

    // and is not greeted as a new user on push
    await ci.handlePush("gitgitgadget", 433865360);
    expect(ci.addPRCommentCalls).toHaveLength(0);
    expect(ci.addPRLabelsCalls).toHaveLength(0);

    // a genuinely unknown account is still rejected
    ci.setGHGetPRComment({ author: "stranger", authorId: 999, body: "/test", prNumber });
    await expect(ci.handleComment("gitgitgadget", 433865360)).rejects.toThrow(/not yet permitted/);
    expect(ci.addPRCommentCalls[0][1]).toMatch(/not yet permitted/);
    ci.addPRCommentCalls.length = 0;

    // username squatting: a different account that re-registered the old
    // login must not inherit the permission once account ids are tracked
    ci.setGHGetPRComment({ author: "old-name", authorId: 999, body: "/test", prNumber });
    await expect(ci.handleComment("gitgitgadget", 433865360)).rejects.toThrow(/not yet permitted/);
    expect(ci.addPRCommentCalls[0][1]).toMatch(/not yet permitted/);
});

testQ("handle push/comment merge commits fails", async () => {
    const { worktree, gggLocal, gggRemote } = await setupRepos("pu2");

    const ci = new TestCIHelper(gggLocal.workDir, false, worktree.workDir);
    const prNumber = 59;

    const commitA = await gggRemote.revParse("HEAD");
    expect(commitA).not.toBeUndefined();

    // Now come up with a local change
    // this should be in a separate repo from the worktree
    await worktree.git(["pull", gggRemote.workDir, "master"]);
    const commitB = await worktree.commit("b");

    // get the pr refs in place
    const pullRequestRef = `refs/pull/${prNumber}`;
    await gggRemote.git([
        "fetch",
        worktree.workDir,
        `refs/heads/master:${pullRequestRef}/head`,
        `refs/heads/master:${pullRequestRef}/merge`,
    ]); // fake merge

    // GitHubGlue Responses
    const comment = {
        author: "ggg",
        authorId: 1,
        body: "/submit   ",
        prNumber,
    };
    const user = {
        email: "ggg@example.com",
        login: "ggg",
        name: "e. e. cummings",
        type: "basic",
        id: 0,
    };
    const commits = [
        {
            author: {
                email: "ggg@example.com",
                login: "ggg",
                name: "e. e. cummings",
            },
            commit: "BAD1FEEDBEEF",
            committer: {
                email: "ggg@example.com",
                login: "ggg",
                name: "e. e. cummings",
            },
            message: "Merge a commit",
            parentCount: 2,
        },
    ];

    const prInfo = {
        author: "ggg",
        authorId: 1,
        baseCommit: commitA,
        baseLabel: "gitgitgadget:next",
        baseOwner: "gitgitgadget",
        baseRepo: "git",
        body: "Never seen - merge commits.",
        commits: commits.length,
        hasComments: false,
        headCommit: commitB,
        headLabel: "somebody:master",
        mergeable: true,
        number: prNumber,
        pullRequestURL: "https://github.com/gitgitgadget/git/pull/59",
        title: "Preview a fun fix",
        draft: false,
    };

    ci.setGHGetPRInfo(prInfo);
    ci.setGHGetPRComment(comment);
    ci.setGHGetPRCommits(commits);
    ci.setGHGetGitHubUserInfo(user);

    // fail for merge commits on push
    await expect(ci.handlePush("gitgitgadget", 433865360)).rejects.toThrow(/Failing check due/);

    expect(ci.addPRCommentCalls[0][1]).toMatch(commits[0].commit);
    ci.addPRCommentCalls.length = 0;

    // fail for merge commits on submit
    await ci.handleComment("gitgitgadget", 433865360);
    expect(ci.addPRCommentCalls[0][1]).toMatch(commits[0].commit);
    ci.addPRCommentCalls.length = 0;

    // fail for merge commits on preview
    comment.body = " /preview";
    ci.setGHGetPRComment(comment);

    await ci.handleComment("gitgitgadget", 433865360);
    expect(ci.addPRCommentCalls[0][1]).toMatch(commits[0].commit);
    ci.addPRCommentCalls.length = 0;

    // fail for merge commits push new user
    prInfo.author = "starfish";
    comment.author = "starfish";
    user.login = "starfish";

    await expect(ci.handlePush("gitgitgadget", 433865360)).rejects.toThrow(/Failing check due/);

    expect(ci.addPRCommentCalls[0][1]).toMatch(/Welcome/);
    expect(ci.addPRCommentCalls[1][1]).toMatch(commits[0].commit);
    expect(ci.addPRLabelsCalls[0][1]).toEqual(["new user"]);
    ci.addPRCommentCalls.length = 0;

    // Test Multiple merges
    commits.push({
        author: {
            email: "ggg@example.com",
            login: "ggg",
            name: "e. e. cummings",
        },
        commit: "BAD2FEEDBEEF",
        committer: {
            email: "ggg@example.com",
            login: "ggg",
            name: "e. e. cummings",
        },
        message: "Merge a commit",
        parentCount: 1,
    });
    commits.push({
        author: {
            email: "ggg@example.com",
            login: "ggg",
            name: "e. e. cummings",
        },
        commit: "BAD3FEEDBEEF",
        committer: {
            email: "ggg@example.com",
            login: "ggg",
            name: "e. e. cummings",
        },
        message: "Merge a commit",
        parentCount: 2,
    });

    await expect(ci.handlePush("gitgitgadget", 433865360)).rejects.toThrow(/Failing check due/);

    expect(ci.addPRCommentCalls[0][1]).toMatch(/Welcome/);
    expect(ci.addPRCommentCalls[1][1]).toMatch(commits[0].commit);
    expect(ci.addPRCommentCalls[1][1]).not.toMatch(commits[1].commit);
    expect(ci.addPRCommentCalls[1][1]).toMatch(commits[2].commit);
    ci.addPRCommentCalls.length = 0;
});

testQ("disallow no-reply emails", async () => {
    const { worktree, gggLocal, gggRemote } = await setupRepos("pu2");

    const ci = new TestCIHelper(gggLocal.workDir, false, worktree.workDir);
    const prNumber = 59;

    const commitA = await gggRemote.revParse("HEAD");
    expect(commitA).not.toBeUndefined();

    // Now come up with a local change
    // this should be in a separate repo from the worktree
    await worktree.git(["pull", gggRemote.workDir, "master"]);
    const commitB = await worktree.commit("b");

    // get the pr refs in place
    const pullRequestRef = `refs/pull/${prNumber}`;
    await gggRemote.git([
        "fetch",
        worktree.workDir,
        `refs/heads/master:${pullRequestRef}/head`,
        `refs/heads/master:${pullRequestRef}/merge`,
    ]); // fake merge

    // GitHubGlue Responses
    const comment = {
        author: "ggg",
        authorId: 1,
        body: "/submit   ",
        prNumber,
    };
    const user = {
        email: "ggg@example.com",
        login: "ggg",
        name: "e. e. cummings",
        type: "basic",
        id: 0,
    };
    const commits = [
        {
            author: {
                email: "random@users.noreply.github.com",
                login: "random",
                name: "random",
            },
            commit: "BAD1FEEDBEEF",
            committer: {
                email: "ggg@example.com",
                login: "ggg",
                name: "e. e. cummings",
            },
            message: "Using ineligible email address",
            parentCount: 1,
        },
    ];

    const prInfo = {
        author: "ggg",
        authorId: 1,
        baseCommit: commitA,
        baseLabel: "gitgitgadget:next",
        baseOwner: "gitgitgadget",
        baseRepo: "git",
        body: "Never seen - merge commits.",
        commits: commits.length,
        hasComments: false,
        headCommit: commitB,
        headLabel: "somebody:master",
        mergeable: true,
        number: prNumber,
        pullRequestURL: "https://github.com/gitgitgadget/git/pull/59",
        title: "Preview a fun fix",
        draft: false,
    };

    ci.setGHGetPRInfo(prInfo);
    ci.setGHGetPRComment(comment);
    ci.setGHGetPRCommits(commits);
    ci.setGHGetGitHubUserInfo(user);

    // fail for commits with fake email on push
    await expect(ci.handlePush("gitgitgadget", 433865360)).rejects.toThrow(/Failing check due/);
});

// Basic tests for ci-helper - lint tests are in commit-lint.tests.ts

testQ("basic lint tests", async () => {
    const { worktree, gggLocal, gggRemote } = await setupRepos("pu4");

    const ci = new TestCIHelper(gggLocal.workDir, false, worktree.workDir);
    const prNumber = 59;

    const commitA = await gggRemote.revParse("HEAD");
    expect(commitA).not.toBeUndefined();

    // Now come up with a local change
    // this should be in a separate repo from the worktree
    await worktree.git(["pull", gggRemote.workDir, "master"]);
    const commitB = await worktree.commit("b");

    // get the pr refs in place
    const pullRequestRef = `refs/pull/${prNumber}`;
    await gggRemote.git([
        "fetch",
        worktree.workDir,
        `refs/heads/master:${pullRequestRef}/head`,
        `refs/heads/master:${pullRequestRef}/merge`,
    ]); // fake merge

    // GitHubGlue Responses
    const comment = {
        author: "ggg",
        authorId: 1,
        body: "/submit   ",
        prNumber,
    };
    const user = {
        email: "ggg@example.com",
        login: "ggg",
        name: "e. e. cummings",
        type: "basic",
        id: 0,
    };
    const commits = [
        {
            author: {
                email: "ggg@example.com",
                login: "ggg",
                name: "e. e. cummings",
            },
            commit: "BAD1FEEDBEEF",
            committer: {
                email: "ggg@example.com",
                login: "ggg",
                name: "e. e. cummings",
            },
            message: "Message has no description",
            parentCount: 1,
        },
        {
            author: {
                email: "ggg@example.com",
                login: "ggg",
                name: "e. e. cummings",
            },
            commit: "BAD2FEEDBEEF",
            committer: {
                email: "ggg@example.com",
                login: "ggg",
                name: "e. e. cummings",
            },
            message: "Missing blank line is bad\nhere\nSigned-off-by: x",
            parentCount: 1,
        },
        {
            author: {
                email: "ggg@example.com",
                login: "ggg",
                name: "e. e. cummings",
            },
            commit: "F00DFEEDBEEF",
            committer: {
                email: "ggg@example.com",
                login: "ggg",
                name: "e. e. cummings",
            },
            message: "Successful test\n\nSigned-off-by: x",
            parentCount: 1,
        },
        {
            author: {
                email: "ggg@example.com",
                login: "ggg",
                name: "e. e. cummings",
            },
            commit: "BAD5FEEDBEEF",
            committer: {
                email: "ggg@example.com",
                login: "ggg",
                name: "e. e. cummings",
            },
            message: "tests: This should be lower case\n\nSigned-off-by: x",
            parentCount: 1,
        },
    ];

    const prInfo = {
        author: "ggg",
        authorId: 1,
        baseCommit: commitA,
        baseLabel: "gitgitgadget:next",
        baseOwner: "gitgitgadget",
        baseRepo: "git",
        body: "Never seen - merge commits.",
        commits: commits.length,
        hasComments: false,
        headCommit: commitB,
        headLabel: "somebody:master",
        mergeable: true,
        number: prNumber,
        pullRequestURL: "https://github.com/gitgitgadget/git/pull/59",
        title: "Preview a fun fix",
        draft: false,
    };

    ci.setGHGetPRInfo(prInfo);
    ci.setGHGetPRComment(comment);
    ci.setGHGetPRCommits(commits);
    ci.setGHGetGitHubUserInfo(user);

    // fail for commits with lint errors
    await expect(ci.handlePush("gitgitgadget", 433865360)).rejects.toThrow(/Failing check due/);
    expect(ci.addPRCommentCalls[0][1]).toMatch(commits[0].commit);
    expect(ci.addPRCommentCalls[0][1]).toMatch(/too short/);
    expect(ci.addPRCommentCalls[1][1]).toMatch(commits[1].commit);
    expect(ci.addPRCommentCalls[1][1]).toMatch(/empty line/);
    expect(ci.addPRCommentCalls[2][1]).toMatch(commits[3].commit);
    expect(ci.addPRCommentCalls[2][1]).toMatch(/lower case/);
});

testQ("Handle comment cc", async () => {
    const { worktree, gggLocal } = await setupRepos("cc");

    const ci = new TestCIHelper(gggLocal.workDir, false, worktree.workDir);
    const prNumber = 59;

    // GitHubGlue Responses
    const comment = {
        author: "ggg",
        authorId: 1,
        body: '/cc "Some Body" <sbody@example.com>',
        prNumber,
    };
    const user = {
        email: "ggg@example.com",
        login: "ggg",
        name: "e. e. cummings",
        type: "basic",
        id: 0,
    };

    const prInfo = {
        author: "ggg",
        authorId: 1,
        baseCommit: "foo",
        baseLabel: "gitgitgadget:next",
        baseOwner: "gitgitgadget",
        baseRepo: "git",
        body: "Never seen - no cc.",
        commits: 1,
        hasComments: false,
        headCommit: "bar",
        headLabel: "somebody:master",
        mergeable: true,
        number: prNumber,
        pullRequestURL: "https://github.com/gitgitgadget/git/pull/59",
        title: "Preview a fun fix",
        draft: false,
    };

    ci.setGHGetPRInfo(prInfo);
    ci.setGHGetPRComment(comment);
    ci.setGHGetGitHubUserInfo(user);

    await ci.handleComment("gitgitgadget", prNumber);

    expect(ci.updatePRCalls[0][ci.updatePRCalls[0].length - 1]).toMatch(/Some Body/);
    ci.updatePRCalls.length = 0;

    comment.body = '/cc "A Body" <abody@example.com>, "S Body" <sbody@example.com>';

    await ci.handleComment("gitgitgadget", prNumber);

    expect(ci.updatePRCalls[0][ci.updatePRCalls[0].length - 1]).toMatch(/A Body/);
    expect(ci.updatePRCalls[1][ci.updatePRCalls[0].length - 1]).toMatch(/S Body/);
    ci.updatePRCalls.length = 0;

    // email will not be re-added to list
    prInfo.body = "changes\r\n\r\ncc: <abody@example.com>";

    await ci.handleComment("gitgitgadget", prNumber);

    expect(ci.updatePRCalls[0][ci.updatePRCalls[0].length - 1]).toMatch(/S Body/);
    expect(ci.updatePRCalls).toHaveLength(1);
});

testQ("Test run the ncc compiled file", async () => {
    const dirName = path.dirname(fileURLToPath(import.meta.url)); // set path to ncc generated index.js
    const index = path.join(dirName, "..", "dist", "index.js");

    let found = true;
    try {
        await access(index);
    } catch {
        console.log(`NCC build not found at ${index}`);
        found = false;
    }

    if (found) {
        process.env.LOCAL_GIT_DIRECTORY = "./node_modules/dugite/git";
        const { worktree, gggLocal } = await setupRepos("action1");

        /* eslint-disable-next-line @typescript-eslint/naming-convention,
            @typescript-eslint/no-unsafe-assignment,
            no-shadow
        */
        const { CIHelper } = await import(index);

        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call
        const ci = new CIHelper(gggLocal.workDir, config, false, worktree.workDir);

        const gitConfigParameters = process.env.GIT_CONFIG_PARAMETERS;

        // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
        await ci.setupGitHubAction();

        if (gitConfigParameters === undefined) {
            delete process.env.GIT_CONFIG_PARAMETERS;
        } else {
            process.env.GIT_CONFIG_PARAMETERS = gitConfigParameters;
        }
    }
});
