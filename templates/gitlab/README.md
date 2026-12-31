# Software factory

Add the label `factory` to an issue, and the factory turns it into a draft merge request. A person reviews and merges it.

1. **Issue.** The factory reads the issue, and checks that someone with at least the Developer role added the label.
2. **Plan.** An agent reads the code and checks the request against [policy.md](policy.md). If something is missing, it asks on the issue and stops.
3. **Build.** An agent makes the change and runs your tests.
4. **Check.** Your tests run again in a clean copy. If they fail, the factory stops.
5. **Review.** A second agent, which sees only the request and the change, gives an opinion.
6. **Publish.** The factory opens the merge request.

## Turn it on

You need the Maintainer or Owner role, GitLab 19.2 or later, and runners that allow Docker-in-Docker. The Linux runners of GitLab.com do.

1. **Merge these files** into the default branch, and make sure that branch is protected.
2. **Use the new configuration file.** In **Settings > CI/CD > General pipelines**, set **CI/CD configuration file** to `.gitlab/replaymill.yml`. It runs your `.gitlab-ci.yml` as before, and keeps the factory apart from it.
3. **Create a token.** In your profile, open **Access > Personal access tokens** and generate a **fine-grained token** for this project only, with these permissions:
   - Code: Download and Push
   - Member: Read
   - Merge Request: Create
   - Pipeline: Create and Read
   - Work Item: Create and Read
4. **Add two variables** in **Settings > CI/CD > Variables**. For both, choose **Masked and hidden**, tick **Protect variable**, clear **Expand variable reference**, and type the environment exactly:

   | Key | Environment | Value |
   | --- | --- | --- |
   | `FACTORY_GITLAB_TOKEN` | `factory/repository` | The token from step 3 |
   | `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` | `factory/agent` | A key from the Claude Console, or the output of `claude setup-token`, which uses your own Claude plan |

   The environments keep the two apart, so that no job has both. The factory stops if a job can see a variable that it should not.
5. **Create the label** `factory`.
6. **Try it by hand.** Label an issue, then in **Build > Pipelines** choose **New pipeline**, set `run` to `factory` and `issue` to its number.
7. **Start it from the label.** In **Settings > CI/CD > Pipeline trigger tokens**, add a token. Then in **Settings > Webhooks**, add a webhook for **Work item events** only, with this URL:

   ```text
   https://gitlab.com/api/v4/projects/PROJECT_ID/ref/DEFAULT_BRANCH/trigger/pipeline?token=TRIGGER_TOKEN&inputs%5Brun%5D=start
   ```

   Replace the three names in capitals, and the host if you run GitLab yourself. Mask the trigger token in the URL.

Without step 7, the factory works but you start it by hand.

## Good to know

- **Cost:** each issue uses up to three agent runs. Each stops at about ${{budget}}, so an issue costs about ${{total}} at most. You also use compute minutes. With the webhook, every change to any issue uses a short job.
- **When something fails:** the factory tries again by itself if Claude is overloaded, the setup command fails or GitLab does not answer. All tries of an agent share its one budget. If it still stops, it says so on the issue. To try again, remove the label `factory` and add it back.
- **Who can start it:** people with at least the Developer role. Read an issue before you label it, because its text goes to the agents.
- **A stopped pipeline can be normal:** when the planner has questions, the pipeline shows as failed and the questions are on the issue.
- **Your other pipelines:** the factory's push starts no branch pipeline. If your `.gitlab-ci.yml` has merge request pipelines, they do start, with code that nobody has read yet. Protect the variables that such code must not see.
- **Public projects:** anyone can write an issue and may be able to read the factory's logs.
- **The test image:** your runner must be able to download `{{imageName}}`. An image that exists only on your computer does not work.
- **Your token:** the factory acts as you, so its comments and merge requests carry your name. The token expires, after a year at most.
- **Limits:** the factory cannot change `.gitlab`, `.gitlab-ci.yml` or `.replaymill`. If your pipelines include files from other folders, add those folders to `protected` in `platform.sh`. The model, budget and Claude Code version are at the top of `factory.yml`.
- **To remove it:** set the CI/CD configuration file back to empty, then delete this folder, `.gitlab/replaymill.yml`, the webhook, the variables and the tokens. Replaymill is not needed to run the factory.
