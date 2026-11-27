# Media bundles

[刷B站](dsh-bili-scroll/README.md) is bundled from the locally installed MIT-licensed `dsh-bili-scroll` 2.5.3. The profile uses the local `dsh-social-hub-bili` package at `dsh-bili-scroll/` and keeps the `bili-scroll` Cordis entry and its settings. Leave the original installation and duty data in place for rollback.

[Modlens pins](modlens-lock.json) record the installed versions and their resolved dependencies for `desktop` and `web`. The profiles keep their existing `@liustack/modlens` installation. The observed provider is `claude-cli`, with Claude Code 2.1.304. Its configuration and authentication stay outside this repository; verification does not start the CLI or modify provider selection.

Run the offline regression from the Social Hub directory: `node scripts/test-social-hub-media.mjs`. The test uses temporary state, synthetic files, and fake host services; it does not need Bilibili or an image provider.
