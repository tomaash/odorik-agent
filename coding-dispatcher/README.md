# Agent Erik coding dispatcher

This trusted Cloud Run Job has two explicit modes. Dispatch mode converts one
approved GitHub issue into the immutable input contract consumed by
`coding-runner`. Publish mode validates the approved base/result SHAs, result
bundle checksum, deterministic branch, and original approval digest, then
pushes that branch and opens one draft pull request idempotently.

It reads the GitHub App private key from the mounted `APP_SECRETS` bundle
(`APP_SECRETS_PATH`, key `GITHUB_APP_PRIVATE_KEY`; `GITHUB_PRIVATE_KEY_PATH`
still works for local runs), impersonates the dedicated coding URL signer, and
executes only the coding runner Job. It has no Firestore access and never
decrypts a Grok credential. Dispatch mode refetches the issue and repository, refuses an
issue version or base SHA that changed after approval, creates a Git bundle
without executing repository content, and starts the runner. Publish mode
never executes repository code and mints a short-lived GitHub token restricted
to the one approved repository and Contents/Pull requests write.

The GitHub installation token remains process-memory-only. The runner receives
only signed object URLs and never receives a GitHub credential. The
company's Grok session is written by the control plane to a per-run artifact
object; the dispatcher only signs a short-lived read URL for it into the run
spec (`grokAuth.downloadUrl`).
