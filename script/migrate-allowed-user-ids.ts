import { Command } from "commander";
import { CIHelper } from "../lib/ci-helper.js";
import { isDirectory } from "../lib/fs-util.js";
import { git } from "../lib/git.js";
import { IGitGitGadgetOptions, getVar } from "../lib/gitgitgadget.js";
import { GitHubGlue } from "../lib/github-glue.js";
import { toPrettyJSON } from "../lib/json-util.js";
import { IConfig } from "../lib/project-config.js";

const description = `One-time migration of the allowed-user list to GitHub account ids.

Resolves every login in the allowedUsers git note to the immutable GitHub
account id (an old login redirects to the renamed profile) and stores the
ids in allowedUserIds, refreshing the logins to their canonical spelling.
Run this once, immediately, when deploying the account-id based permission
checks: afterwards the ids are authoritative and no per-event API lookups
are needed, so a login re-registered by a different account (username
squatting) cannot inherit a permission.`;

const commander = new Command();

commander
    .version("1.0.0")
    .usage("[options]")
    .description(description)
    .option(
        "-g, --git-work-dir [directory]",
        "Use a different git.git working directory than specified via `gitgitgadget.workDir`",
        undefined,
    )
    .option(
        "-G, --gitgitgadget-work-dir [directory]",
        "Use a different gitgitgadget working directory than the current working directory to access the Git config",
        ".",
    )
    .option("-c, --config <string>", "Use this configuration when using gitgitgadget with a project other than git", "")
    .option("-s, --skip-update", "Do not update the local refs (useful for debugging)")
    .parse(process.argv);

interface ICommanderOptions {
    config: string | undefined;
    gitgitgadgetWorkDir: string | undefined;
    gitWorkDir: string | undefined;
    skipUpdate: boolean | undefined;
}

const commandOptions = commander.opts<ICommanderOptions>();

(async (): Promise<void> => {
    const config: IConfig = await CIHelper.getConfig(commandOptions.config);

    if (!commandOptions.gitWorkDir) {
        commandOptions.gitWorkDir = await getVar("workDir", commandOptions.gitgitgadgetWorkDir);
        if (!commandOptions.gitWorkDir) {
            throw new Error("Could not determine gitgitgadget.workDir");
        }
    }
    if (!(await isDirectory(commandOptions.gitWorkDir))) {
        console.log(`Cloning git into ${commandOptions.gitWorkDir}`);
        await git(["clone", `https://github.com/${config.repo.owner}/${config.repo.name}`, commandOptions.gitWorkDir]);
    }

    const ci = new CIHelper(
        commandOptions.gitWorkDir,
        config,
        commandOptions.skipUpdate,
        commandOptions.gitgitgadgetWorkDir,
    );
    const options = await ci.getGitGitGadgetOptions();

    const glue = new GitHubGlue(ci.workDir, config.repo.owner, config.repo.name);

    const canonicalLogins: string[] = [];
    const accountIds: number[] = [];
    for (const login of options.allowedUsers) {
        const userInfo = await glue.getGitHubUserInfo(login);
        console.log(`${login} -> ${userInfo.login} (id ${userInfo.id})`);
        canonicalLogins.push(userInfo.login);
        accountIds.push(Number(userInfo.id));
    }

    const migrated: IGitGitGadgetOptions = {
        ...options,
        allowedUsers: canonicalLogins,
        allowedUserIds: accountIds,
    };
    await ci.notes.set("", migrated, true);

    const publishTagsAndNotesToRemote = await getVar("publishRemote", commandOptions.gitgitgadgetWorkDir);
    if (!publishTagsAndNotesToRemote) {
        throw new Error("No remote to which to push configured");
    }
    await git(["push", publishTagsAndNotesToRemote, "--", `${ci.notes.notesRef}`], {
        workDir: commandOptions.gitWorkDir,
    });

    console.log(toPrettyJSON(migrated));
})().catch((e) => {
    console.error(e);
    process.exit(1);
});
