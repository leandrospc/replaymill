# Replaymill

Test AI coding agents on your own past changes, then set up a software factory with limits based on the results.

Replaymill takes changes that your team already made, gives the same requests to an agent, and checks its work with the tests your team wrote. It then reports how the agent did by type and size of work.

It can then set up a software factory on GitHub or GitLab: a workflow that turns issues into draft pull requests or merge requests, with limits based on the trial.

![An issue labelled "factory" goes through plan, build, check, review and publish in 3 minutes and 3 seconds, and becomes a draft pull request that passed its tests and cost $0.26. A person reviews and merges it.](docs/factory.gif)

*A real run in this repository, sped up and redrawn from its data: [issue 3](https://github.com/mkumm14/replaymill/issues/3) became [pull request 4](https://github.com/mkumm14/replaymill/pull/4).*

## Results so far

All of these used Claude Code with Sonnet 5.6.

| Trial on past changes | Tasks | Runs that passed the original tests | Total cost |
| --- | --- | --- | --- |
| [humanize](https://github.com/python-humanize/humanize), small changes | 10 | 16 of 16 | $2.46 |
| [SeaGOAT](https://github.com/kantord/SeaGOAT), mostly medium bug fixes | 8 | 6 of 8 | $3.44 |

- **Passing tests was not enough.** On humanize, 2 of the 10 changes we read did more than was asked. On SeaGOAT, the AI reviewer turned down 1 of the 6 that passed.
- **Unclear requests caused both failures.** Each request left out a detail that the hidden tests expected.
- **The factory has built two small features here**, for $0.26 and $0.65. One needed a fix by a person before it was merged. Given a vague issue, it asked questions and wrote no code.

These are small samples from public projects, which the model may have seen in training. The humanize runs used the same method by hand, before the `trial` command existed. Your own repository will give different results, which is why the tool exists.

> **Status:** early. **The GitLab version of the factory has not run on GitLab yet.** It has only been tested with stand-ins for GitLab and the agent.

## Quick start

You need:

- Node.js 20 or later, and git
- Docker, running
- [Claude Code](https://code.claude.com/docs), signed in on the command line
- A repository with a test suite, and past commits that changed both code and tests

Then, in that repository:

```sh
npm install -g replaymill

replaymill trial init             # guesses how to run your tests
replaymill trial find --count 5   # finds 5 past changes to use as tasks
replaymill trial run --max-total 5
```

Before `run`, check `.replaymill/trial.yml` and edit the requests in `.replaymill/tasks`. The first two commands cost nothing. `run` shows its spending limit and asks before it starts. At the end you get a report by type and size of work.

When you know what the agent does well, `replaymill setup` writes the factory into your repository.

Docker and Claude Code are the defaults. You can also [use another agent](#using-another-agent) for the trial, or run the project's code [directly on your computer](#safety).

<details>
<summary>Build it from the source instead</summary>

```sh
git clone https://github.com/mkumm14/replaymill
cd replaymill
npm install
npm run build
npm link
```

</details>

## Run a trial

```sh
replaymill trial init     # writes .replaymill/trial.yml
replaymill trial find     # finds fair tasks among past changes
replaymill trial run      # runs the agent, after asking you
replaymill trial report   # prints the latest report again
```

1. **After `init`, check `setup` and `test`** in `.replaymill/trial.yml`. They are guesses. `setup` must install dependencies inside the working copy, because each run starts from a clean one.
2. **After `find`, edit each request** in `.replaymill/tasks`. Drafts come from commit messages and are often too vague, or give away the solution. State any exact output, name or timing that the tests expect, then set `reviewed: true`.
3. **Before `run`, look at the limit it prints.** Runs cost real money or use up your plan. `--max-total 10` starts no run that could take the total above about $10.

If Claude Code hits a rate limit, an overloaded or failing server or a network error during `run`, Replaymill tries again up to 2 times, after 30 seconds and then 2 minutes. This covers the agent and the reviewer. Each agent try starts from a clean copy, and the run's cost includes every try. A retry happens only if the spending limit has room for it.

If a trial stops halfway, the finished runs are kept. `replaymill trial run --resume` does the runs that are missing or had errors, and does not pay again for the others. `--max-total` then covers only these runs. Stopping with Ctrl+C also stops the agents and removes the working copies. If Replaymill was killed, the next `find` or `run` removes what it left.

`find` keeps a change only if its tests fail on the old code and pass on the new code. It mixes small, medium and large changes, because easy tasks alone show little. To choose the changes yourself, use `--commit <id>`, once for each change.

## Set up the factory

```sh
replaymill setup
```

This writes the factory for the platform that `origin` points to, and never replaces a file. To choose yourself, add `--platform github` or `--platform gitlab`.

| Platform | Files | Starts from |
| --- | --- | --- |
| GitHub | `.github/workflows/factory.yml` and `.github/factory` | A GitHub Actions workflow |
| GitLab 19.2 or later | `.gitlab/replaymill.yml` and `.gitlab/factory` | A webhook, or a pipeline that you start by hand |

Nothing runs until you follow "Turn it on" in the README of that folder.

An issue with the label `factory` then goes through five steps: plan, build, check, review and draft pull request or merge request. The planner refuses types of work that did badly in your trial, and asks on the issue when the request leaves something out. A person merges.

The factory is plain files in your repository, so it keeps working without Replaymill. It needs Claude Code and `isolation: docker`. The trial tests the build and review steps in a similar form, but not the planner.

## How a run works

1. The agent gets the code from just before the change, with no git history.
2. It can edit files in that copy and run your tests, and nothing else.
3. Its changes are copied to a clean folder, its tests are replaced with your original ones, and the tests run.
4. If they pass, a second agent with no tools judges whether the change stays within the request and is ready to merge.

## Reading the report

| Suggestion | Meaning |
| --- | --- |
| Could run alone | Every run passed and the reviewer flagged nothing |
| Needs review | At least 70% of runs passed, but not all, or something was flagged |
| Not ready: check the failures | Fewer than 70% of runs passed. The agent may be at fault, or the request may leave out something the tests expect |
| Not enough tasks | Fewer than 5 different tasks in the group |

These cut-offs are a starting point and have not been validated. Models may also have seen public repositories in training, which makes results look better than they should.

## Using another agent

```yaml
agent:
  type: custom
  command: my-agent --some-flag
```

The command starts in the working copy with the request on standard input. The path of the script that runs the tests is in `REPLAYMILL_TEST`. Replaymill does not restrict a custom agent, cannot see what it costs, and does not run the second review for it.

## Safety

- With `isolation: docker`, your project's code runs in containers without extra privileges. Tests have no network access, but `setup` does.
- With `isolation: local`, that code runs directly on your computer. Use it only for code you trust.
- Claude Code itself runs on your computer, not in a container. It is limited to editing the working copy and running the test script.
- The limit for each run is enforced by Claude Code and can be passed by a small amount.
- Replaymill sends nothing anywhere itself. Your agent sends code to its model provider.

## Contributing

Issues and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains how to run the tests and add a platform, and the [good first issues](https://github.com/mkumm14/replaymill/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) are small places to start. [ROADMAP.md](ROADMAP.md) shows where the project is going.

To report a security problem, see [SECURITY.md](SECURITY.md).

## License

[Apache 2.0](LICENSE)
