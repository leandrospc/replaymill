# Contributing to Replaymill

Thank you for helping. You don't need to spend money on an AI agent to contribute: the tests use stand-ins.

## Pick something

- The [good first issues](https://github.com/mkumm14/replaymill/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) are small and say where to look in the code. Comment on one before you start, so that two people don't do the same work.
- For anything larger, open an issue first, so that we can agree on the approach.
- For a bug, say what you ran, what you expected and what happened. Include the output of `replaymill --version`.
- For a security problem, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

Results from trials on your own projects are useful too, including bad ones. Share only what you are allowed to make public.

## Set up

You need Node.js 20 or later and git.

```sh
git clone https://github.com/mkumm14/replaymill
cd replaymill
npm install
npm test
```

`npm test` builds the code, then runs every test. It needs no Docker, no Claude Code and no account. To run one file after a build, use `node --test test/unit.test.mjs`.

`npm run test:e2e` runs a trial and then the whole factory on a sample repository, on GitHub and on GitLab. It needs Linux, `jq` and Docker, takes less than a minute after the first time, and costs nothing. Docker, git and the generated files are real. The agent, GitHub and GitLab are stand-ins, which are in `test/e2e`, so it does not prove that the real platforms accept the files.

To try your version on another repository, run `npm run build` and `npm link`, then use `replaymill` there. **`replaymill trial run` starts a real agent, which costs money.** Use `--task` and `--max-total` to keep it small.

## Find your way around

| Path | What it does |
| --- | --- |
| `src/cli.ts` | The commands and their options |
| `src/config.ts` | `.replaymill/trial.yml`, and the guesses that `trial init` makes |
| `src/tasks.ts`, `src/git.ts` | Finding past changes and turning them into tasks |
| `src/trial.ts` | One run: agent, clean copy, hidden tests, review |
| `src/agent.ts` | Starting Claude Code or a custom agent |
| `src/sandbox.ts` | Running the project's code in Docker |
| `src/workspace.ts` | Working copies, and removing them after a crash |
| `src/results.ts` | Saving and reading the results of a trial |
| `src/report.ts` | The report and its suggestions |
| `src/setup.ts` | `replaymill setup`, which fills in `templates` |
| `templates` | The factory. `factory.sh` has the steps that all platforms share |

`.github/factory` is this repository's own copy of the factory. To change the factory for everyone, edit `templates`.

## Add a platform

GitHub and GitLab are supported. To add another, such as Azure DevOps or Bitbucket:

1. Add a folder in `templates` with a `platform.sh`. It defines how to read an issue, comment, push a branch and open the change. Compare `templates/github/platform.sh` and `templates/gitlab/platform.sh`.
2. Add the files that start the steps on that platform, and a `README.md` that explains how to turn the factory on.
3. Add an entry to `PLATFORMS` in `src/setup.ts`.
4. Add tests with a stand-in for the platform, as `test/gitlab.test.mjs` does.

Keep these rules, because the factory runs code and text that nobody has checked:

- No job has both an agent and permission to write to the repository.
- The project's code never runs where it can read a credential.
- The factory cannot change its own files.
- A person merges.

## Send a pull request

- Keep it to one change, and add a test that fails without it.
- Say what you ran, and what you could not test.
- If an AI agent wrote some of it, say so, and read every line yourself first.
- Replaymill has one dependency. Please ask before you add another.
- Write messages and documentation in short, plain sentences.

The tests run on Node.js 20 and 24 for each pull request, and so do the end-to-end tests. All must pass.

By contributing, you agree that your work is under the [Apache 2.0 license](LICENSE), and that you follow the [Code of Conduct](CODE_OF_CONDUCT.md).
