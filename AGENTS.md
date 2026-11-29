# Development rules

## Commit identity

Use the following identity for both the Author and the Committer of every commit:

- Name: `upaengineering`
- Email: `86935929+upaengineering@users.noreply.github.com`

At the start of each development session, check the repository's local Git configuration. Set or correct the local values as needed:

```sh
git config --local user.name "upaengineering"
git config --local user.email "86935929+upaengineering@users.noreply.github.com"
```

Before every commit, verify the effective identity:

```sh
git var GIT_AUTHOR_IDENT
git var GIT_COMMITTER_IDENT
```

Both results must begin with `upaengineering <86935929+upaengineering@users.noreply.github.com>` before the timestamp and time zone. If either differs, stop before committing and report the mismatch without repeating any private identity.

Before pushing, compare the local tip with the current destination branch and inspect the recorded Author and Committer of every commit newly sent to that destination. Verify that both names and both email addresses exactly match the required values. If a commit differs or verification is incomplete, do not push and report the issue without repeating any private identity.

## Privacy and publication

- Keep real names and personal email addresses out of commit messages, `Co-authored-by` trailers, source code, documentation, test data, and screenshots.
- Before making the repository public, review it for privacy leaks, including the existing commit history.
- Obtain the user's explicit authorization before changing repository visibility, rewriting existing history, or force-pushing.
