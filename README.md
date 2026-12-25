# OpenTubeX Matrix bot

Lets people in the OpenTubeX Matrix rooms file GitHub issues without a GitHub account.

## Commands

```text
!bug Short summary
What happened, the steps to reproduce it, and so on.
```

```text
!feature Short summary
What you want and why.
```

The bot then asks the questions from [OpenTubeX's issue forms](https://github.com/OpenTubeX/OpenTubeX/tree/development/.github/ISSUE_TEMPLATE) one by one and files the issue. `!help`, or a command without a summary, explains the commands.

When a message mentions an issue or pull request like `#123`, the bot replies with its title, its status, and a link. It links each issue at most once every 30 minutes per room.

## What it does

- The first line becomes the issue title and the rest answers the form's first question that needs a description. The bot asks everything else in a thread on the command message: the required questions first, then the optional ones.
- `skip` leaves out an optional question, `done` files the report without the remaining ones, and `cancel` drops it. After a day without answers, the bot files the report if only optional questions are left and drops it otherwise.
- The issue looks like one filed with the form on GitHub, says who reported it on Matrix, and links to the message. The bot reads the forms from the default branch for each report, so it always asks the current questions.
- Once the issue is filed, replies in the thread are posted as comments, and GitHub comments, closes, and reopens are posted back into the thread, mentioning the reporter.
- The bot mirrors edits and removals on both sides, including those of answers. Removing the command message closes the issue and replaces its text.
- Each Matrix user can file 10 reports a day, and the bot files at most 20 a day in total. Each user can post 30 replies an hour.
- The bot does not copy files to GitHub. It links to files sent as an answer instead.
- The bot does not work in encrypted rooms.
