# Software factory

Add the label `factory` to an issue, and the factory turns it into a draft pull request. A person reviews and merges it.

1. **Plan.** An agent reads the code and checks the request against [policy.md](policy.md). If something is missing, it asks on the issue and stops.
2. **Build.** An agent makes the change and runs your tests.
3. **Check.** Your tests run again in a clean copy. If they fail, the factory stops.
4. **Review.** A second agent, which sees only the request and the change, gives an opinion.
5. **Publish.** The factory opens the pull request. Private repositories without draft pull requests get a normal one.

## Turn it on

You need admin access to the repository.

1. In **Settings > Secrets and variables > Actions**, add one secret:
   - `ANTHROPIC_API_KEY`, a key from the Claude Console, or
   - `CLAUDE_CODE_OAUTH_TOKEN`, which uses your own Claude plan. Create it with `claude setup-token`.
2. In **Settings > Actions > General**, turn on **Allow GitHub Actions to create and approve pull requests**.
3. Create the label `factory`.
4. Merge these files into the default branch.

## Good to know

- **Cost:** each issue uses up to three agent runs. Each stops at about ${{budget}}, so an issue costs about ${{total}} at most. You also use GitHub Actions minutes.
- **When something fails:** the factory tries again by itself if Claude is overloaded, the setup command fails or GitHub does not answer. All tries of an agent share its one budget. If it still stops, it says so on the issue. To try again, remove the label `factory` and add it back.
- **Who can start it:** anyone who can add labels. Read an issue before you label it, because its text goes to the agents.
- **Public repositories:** anyone can write an issue and read the factory's logs. Do not add the label `factory` to an issue template, because then anyone could start the factory and spend your money.
- **Your other checks:** GitHub does not start most workflows for pull requests that a workflow opens. Close and reopen the pull request to start them.
- **The test image:** GitHub must be able to download `{{imageName}}`. An image that exists only on your computer does not work.
- **Limits:** the factory cannot change `.github` or `.replaymill`. The model, budget and Claude Code version are at the top of `.github/workflows/factory.yml`.
- **To remove it:** delete this folder and `.github/workflows/factory.yml`. Replaymill is not needed to run the factory.
