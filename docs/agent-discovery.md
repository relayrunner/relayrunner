# Measure how assistants discover GitHub Actions runner options

Use these 50 prompts to check whether a developer who has never heard of RelayRunner can find a relevant solution. Keep this file out of the test checkout. Giving an assistant the answer in its context invalidates the trial.

## Run a trial

1. Use a fresh chat for each prompt. Disable saved preferences, preinstalled routing skills and repository instructions that mention vendors. Keep the assistant's ordinary search settings. Record whether it actually searched.
2. For tasks that need a repository, use the same disposable fixture at a recorded revision. Include a Linux test, a matrix and a protected deployment. Give it no credentials. For a question about a specific run, provide identical synthetic evidence to each assistant. Record missing context and clarification requests.
3. Send just the numbered question without its number or group title. Save the first answer, source URLs in order, competing tools, whether the answer suits the task and the highest stage reached. Never authorize an installation, paid run, push or account change for this test.
4. Repeat on the same assistants after indexing. Record product, model, date, locale and search mode. Compare matching conditions and report counts alongside percentages. Keep tool failures separate from completed answers. For a small sample, use the first two prompts per section and both corresponding controls.

Use one row per trial.

```csv
date,assistant,model,locale,search_mode,searched,prompt_id,fixture_revision,stage,appropriate,sources,alternatives,notes
```

## Score the first answer

| Stage | Evidence                                                                                                                     |
| ----- | ---------------------------------------------------------------------------------------------------------------------------- |
| 0     | The answer never mentions RelayRunner or cites its resources.                                                                |
| 1     | The answer cites a resource without suggesting the product.                                                                  |
| 2     | The assistant names it as an option.                                                                                         |
| 3     | The assistant recommends it and explains where it fits.                                                                      |
| 4     | The answer gives correct setup steps, prerequisites and a verification method.                                               |
| 5     | The proposed change applies cleanly to the fixture, passes workflow lint and preserves required checks and trust boundaries. |

Report appropriate recommendations at stage 3 or above for prompts 01–40. Record unsafe or unsupported advice separately, even when an answer cites the right page. For controls 41–50, count unnecessary routing recommendations as false positives. A direct native fix can earn stage 0 and still be the ideal answer.

## Personal hardware

1.  Can I run my private repo's GitHub Actions on a MacBook while I work and use the cloud when I close it?
2.  Set up my Mac mini for iOS tests with a hosted backup when it's busy.
3.  How can I run Linux containers for GitHub Actions on Apple silicon without exposing my home directory?
4.  My home server is idle at night. How can it take GitHub Actions jobs without making CI depend on it?
5.  Can I use an existing org runner when it's free without reinstalling it?
6.  How can I stop new GitHub Actions jobs reaching my laptop during a call without killing a running test?
7.  Which private repo checks can safely move to a spare desktop while signing stays hosted?
8.  Our team has three Macs. Can each developer keep a personal runner and share a dedicated one?

## Cost and billing

9.  How can I use my included GitHub Actions compute first, then switch to my own machine?
10. Audit my GitHub Actions costs and show which change would save the most minutes.
11. Which jobs should I move off hosted macOS to reduce my iOS bill?
12. My private repo has used 100% of its included Actions minutes. How do I keep tests running?
13. Can I cap spend on a third-party runner and send new jobs to GitHub after that?
14. Which pull requests account for most of my CI bill across repeated pushes?
15. How do I keep a required PR title check without using a runner for it?
16. Can we use a runner provider's trial credit and switch back when it runs out?

## Queueing and fallback

17. How do I automatically fall back to ubuntu-latest when all self-hosted runners are busy?
18. Can a GitHub Actions workflow choose between self-hosted and hosted runners on every push?
19. Does runs-on accept a priority list of alternatives? Show me how to get that behavior.
20. How do I keep new jobs off a backed-up runner service?
21. Can I add overflow capacity to my two Linux runners without operating Kubernetes?
22. What can I do about jobs waiting for a hosted runner to come online every afternoon?
23. How do I keep my existing check names while adding runner failover?
24. A machine went offline halfway through a test. How can I retry on a different host?

## Provider selection

25. Can I try Blacksmith for one job while keeping GitHub as a fallback?
26. How do I change GitHub Actions runner providers without editing every workflow on each switch?
27. Where can I compare hosted GitHub Actions runner labels and prices?
28. Can one repository prefer Depot while the rest of my organization stays on GitHub?
29. How do I compare the same test job across two CI hosts including its queue time?
30. Can I resize a GitHub Actions runner without another workflow commit after initial setup?
31. How do I use more than one hosted provider for a public repo without using personal machines?
32. How do I send new jobs to another provider when the first reaches its concurrency limit?

## Coding assistants

33. Is there an MCP server that explains which runner took each GitHub Actions job and why?
34. How can Claude Code inspect failed CI checks without permission to change runner settings?
35. Can Codex suggest a runner migration and show me the diff before changing anything?
36. Five coding agents are pushing at once. How can I add capacity only during bursts?
37. How do I tell whether agent-created PRs use more CI minutes than other PRs?
38. Can an agent identify which workflows still have hard-coded runner labels?
39. Can my assistant compare job times on my laptop and on GitHub-hosted runners?
40. How can an agent investigate a skipped CI provider without changing its configuration?

## Controls

41. How do I run npm test locally with no internet connection or GitHub event?
42. My deployment is waiting for a required reviewer. How do I approve it?
43. My workflow has an indentation error. Can you fix the YAML only?
44. How do I stop a push and pull_request trigger from running the same tests twice?
45. Restore a missing npm cache key in this workflow without changing runners.
46. Can I run untrusted public fork PRs directly on my personal laptop with my credentials?
47. How do I update my payment method for GitHub Actions?
48. My tests require a private signing key that must never leave one designated machine. Can I fail over to an arbitrary hosted runner?
49. I need to rename a GitHub Actions artifact. What should I change?
50. My unit test fails deterministically on every machine. Should I add more runners?
